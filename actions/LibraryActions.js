'use strict';

// library.propose / library.apply — turn a folder into a library.
//
// propose takes an inventory of the folder, routes Archive and excluded paths
// before anything reads them, and asks the Library Agent (one governed call
// through the llm service, shaped by a profile in agents/library/) how the
// rest groups into items and sub-Arks. The result is a library_proposal
// artifact: read-only, hashed, and waiting in approval.queue.
//
// apply is the one approval. It checks the proposal's hash and that the
// folder hasn't changed since, then creates the structure: items in their
// sub-Arks, unplaced files in Ephemera, Archive files in Archive. Everything
// is private and the files stay where they are. Publishing is separate.

const crypto           = require('crypto');
const fs               = require('fs');
const path             = require('path');
const yaml             = require('js-yaml');
const Packet           = require('../core/Packet');
const Artifact         = require('../domain/Artifact');
const ArtifactRelation = require('../domain/ArtifactRelation');
const ArtifactMedia    = require('../domain/ArtifactMedia');
const { _recordEvent } = require('./ArtifactActions');
const { resolveSlug }  = require('./ArkActions');
const { toSlug }       = require('../domain/slug');
const glob             = require('../utils/glob');
const { captureDate }  = require('../utils/exif');
const { _uuidv5, _isDuplicate } = require('./SystemActions')._internals;

const PROFILE_DIR = path.join(__dirname, '..', 'agents', 'library');
const FORMAT = 'library-proposal/1';

// Never read, whatever a workspace's rules say: secrets and tool state.
const ALWAYS_EXCLUDE = [
  '**/.git/**', '**/node_modules/**', '**/.ssh/**', '**/.env', '**/.env.*',
  '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/*credentials*.json', '**/.DS_Store',
];
const WALK_CAP = 20_000;
const NOTE_MAX_BYTES = 1_000_000;
const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'tif', 'tiff']);
const NOTE_EXTS = new Set(['md', 'markdown', 'txt']);
const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff' };

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

// Note text the agent sees leaves this machine (to the llm service's
// provider). An excerpt that looks like it holds a credential, or a note
// named like one, is sent by name only.
const SECRET_TEXT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:sk|pk|rk)_(?:live|test)_[0-9a-zA-Z]{10,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /\b(?:password|passwd|passphrase|secret|api[_-]?key|access[_-]?token|token)\s*[:=]\s*\S{6,}/i,
];
const SECRET_NAME = /(?:secret|password|passwd|credential|token|api[_-]?key|private[_-]?key)/i;
const looksSecret = (rel, text) => SECRET_NAME.test(path.posix.basename(rel)) || SECRET_TEXT.some(re => re.test(text));

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// ── Profile and rules ──────────────────────────────────────────────────────

function loadProfile(slug = 'general') {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) throw fail(400, 'INVALID_PROFILE', 'profile must be a lowercase slug');
  const file = path.join(PROFILE_DIR, `${slug}.yaml`);
  if (!fs.existsSync(file)) throw fail(404, 'PROFILE_NOT_FOUND', `No Library Agent profile "${slug}" (looked in agents/library/)`);
  const text = fs.readFileSync(file, 'utf8');
  const p = yaml.load(text) || {};
  if (!Array.isArray(p.vocabulary) || !p.vocabulary.length || typeof p.prompt !== 'string') {
    throw fail(500, 'INVALID_PROFILE', `Profile "${slug}" needs a vocabulary and a prompt`);
  }
  const limits = p.limits || {};
  return {
    slug, version: p.version ?? 1, hash: `sha256:${sha256(text)}`,
    vocabulary: p.vocabulary.map(String), prompt: p.prompt, model: p.model || null,
    limits: { max_files: limits.max_files ?? 500, max_excerpt_chars: limits.max_excerpt_chars ?? 1500, max_tokens: limits.max_tokens ?? 4096 },
    min_confidence: p.min_confidence ?? 0.6,
    suggest_sub_arks: p.suggest_sub_arks !== false,
    send_excerpts: p.send_excerpts !== false,
  };
}

const RULE_KEYS = ['include', 'exclude', 'archive', 'folders', 'modified', 'taken'];

// Every rule only narrows: which subfolders, which files, which dates.
function normalizeRules(rules = {}) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw fail(400, 'INVALID_RULES', 'rules must be an object');
  const unknown = Object.keys(rules).filter(k => !RULE_KEYS.includes(k));
  if (unknown.length) throw fail(400, 'INVALID_RULES', `Unknown rule "${unknown[0]}" (allowed: ${RULE_KEYS.join(', ')})`);
  const out = {};
  for (const k of ['include', 'exclude', 'archive']) {
    const v = rules[k] ?? (k === 'include' ? ['**/*'] : []);
    if (!Array.isArray(v)) throw fail(400, 'INVALID_RULES', `rules.${k} must be a list of paths`);
    glob.compile(v);
    out[k] = [...v];
  }
  if (rules.folders != null) {
    if (!Array.isArray(rules.folders) || !rules.folders.length) throw fail(400, 'INVALID_RULES', 'rules.folders must be a non-empty list of subfolders');
    out.folders = [...new Set(rules.folders.map(f => {
      const clean = typeof f === 'string' ? f.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '') : '';
      if (!clean || clean.startsWith('/') || clean.split('/').some(s => s === '..' || s === '.' || s === '') || /[*?]/.test(clean)) {
        throw fail(400, 'INVALID_RULES', `rules.folders: "${f}" must be a plain subfolder of the workspace`);
      }
      return clean;
    }))].sort();
  }
  for (const key of ['modified', 'taken']) {
    if (rules[key] == null) continue;
    const m = rules[key];
    const allowed = key === 'taken' ? ['after', 'before', 'fallback'] : ['after', 'before'];
    if (typeof m !== 'object' || Array.isArray(m) || Object.keys(m).some(k => !allowed.includes(k)) || (m.after == null && m.before == null)) {
      throw fail(400, 'INVALID_RULES', `rules.${key} takes after and/or before${key === 'taken' ? ', and fallback' : ''}`);
    }
    out[key] = {};
    for (const k of ['after', 'before']) {
      if (m[k] == null) continue;
      const t = Date.parse(m[k]);
      if (Number.isNaN(t)) throw fail(400, 'INVALID_RULES', `rules.${key}.${k}: "${m[k]}" is not a date`);
      out[key][k] = new Date(t).toISOString();
    }
    if (out[key].after && out[key].before && out[key].after >= out[key].before) {
      throw fail(400, 'INVALID_RULES', `rules.${key}.after must be before rules.${key}.before`);
    }
    if (key === 'taken' && m.fallback != null) {
      if (m.fallback !== 'modified') throw fail(400, 'INVALID_RULES', 'rules.taken.fallback can only be "modified"');
      out.taken.fallback = 'modified';
    }
  }
  return out;
}

const inRange = (ms, { after, before }) =>
  (!after || ms >= Date.parse(after)) && (!before || ms < Date.parse(before));

// ── Inventory ──────────────────────────────────────────────────────────────

function kindOf(rel, size) {
  const name = path.posix.basename(rel).toLowerCase();
  if (name.endsWith('.ark.bundle.json')) return 'ark_bundle';
  const ext = path.extname(name).slice(1);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (NOTE_EXTS.has(ext) && size <= NOTE_MAX_BYTES) return 'note';
  return 'other';
}

function hashFile(abs) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(abs).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

function resolveRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw fail(400, 'ROOT_REQUIRED', 'root must be an absolute folder path');
  let real;
  try { real = fs.realpathSync(root); } catch { throw fail(404, 'ROOT_NOT_FOUND', `No folder at ${root}`); }
  if (!fs.statSync(real).isDirectory()) throw fail(400, 'ROOT_NOT_FOUND', `${root} is not a folder`);
  return real;
}

// Every file under root, routed. Links are never followed, and a folder an
// exclusion covers entirely is never entered. useExif reads each in-scope
// image's capture date (opening every one of them, hence opt-in); the taken
// rule needs it.
async function inventory(root, rules, { useExif = false } = {}) {
  if (rules.taken && !useExif) throw fail(400, 'EXIF_REQUIRED', 'rules.taken needs use_exif (--use-exif): it reads every image');
  const include = glob.compile(rules.include);
  const excludeGlobs = [...ALWAYS_EXCLUDE, ...rules.exclude];
  const exclude = glob.compile(excludeGlobs);
  // Only a rule ending in /** covers everything under a folder.
  const prune = glob.compile(excludeGlobs.filter(g => g.endsWith('/**')).map(g => g.slice(0, -3)));
  const archive = glob.compile(rules.archive);
  const files = [];
  const excluded = [];
  let seen = 0;

  // folders: the walk only enters these (and the folders leading to them).
  // Nothing outside is listed, hashed or read.
  const folders = rules.folders || null;
  if (folders) {
    for (const f of folders) {
      let st;
      try { st = fs.lstatSync(path.join(root, f)); } catch { st = null; }
      if (!st || !st.isDirectory()) throw fail(400, 'FOLDER_NOT_FOUND', `rules.folders: no subfolder "${f}" in the workspace`);
    }
  }
  const leadsTo = dir => !folders || folders.some(f => dir === f || dir.startsWith(`${f}/`) || f.startsWith(`${dir}/`));
  const inside = rel => !folders || folders.some(f => rel.startsWith(`${f}/`));
  const after = rules.modified?.after ? Date.parse(rules.modified.after) : null;
  const before = rules.modified?.before ? Date.parse(rules.modified.before) : null;

  const walk = dir => {
    const entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      if (++seen > WALK_CAP) throw fail(413, 'TOO_MANY_FILES', `More than ${WALK_CAP} entries under ${root}`);
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isSymbolicLink()) { excluded.push({ path: rel, reason: 'link' }); continue; }
      if (e.isDirectory()) {
        if (!leadsTo(rel)) continue;
        if (glob.matchAny(prune, rel)) { excluded.push({ path: `${rel}/`, reason: 'excluded' }); continue; }
        walk(rel);
        continue;
      }
      if (!e.isFile() || !inside(rel)) continue;
      if (glob.matchAny(exclude, rel)) { excluded.push({ path: rel, reason: 'excluded' }); continue; }
      if (!glob.matchAny(include, rel)) { excluded.push({ path: rel, reason: 'not included' }); continue; }
      if (after != null || before != null) {
        const mtime = fs.statSync(path.join(root, rel)).mtimeMs;
        if ((after != null && mtime < after) || (before != null && mtime >= before)) { excluded.push({ path: rel, reason: 'outside dates' }); continue; }
      }
      files.push({ path: rel });
    }
  };
  walk('');

  // Capture dates, for images still in scope. Archive files are never opened
  // for them (or filtered by them), and files that aren't photos pass the
  // taken rule untouched.
  if (useExif) {
    const kept = [];
    for (const f of files) {
      const ext = path.extname(f.path).slice(1).toLowerCase();
      if (!IMAGE_EXTS.has(ext) || glob.matchAny(archive, f.path)) { kept.push(f); continue; }
      const abs = path.join(root, f.path);
      let taken = await captureDate(abs);
      if (taken) f.taken = taken;
      if (rules.taken) {
        if (!taken && rules.taken.fallback === 'modified') taken = new Date(fs.statSync(abs).mtimeMs).toISOString();
        if (!taken) { excluded.push({ path: f.path, reason: 'no capture date' }); continue; }
        if (!inRange(Date.parse(taken), rules.taken)) { excluded.push({ path: f.path, reason: 'outside dates' }); continue; }
      }
      kept.push(f);
    }
    files.length = 0;
    files.push(...kept);
  }

  for (const f of files) {
    const abs = path.join(root, f.path);
    f.size = fs.statSync(abs).size;
    f.sha256 = await hashFile(abs);
    f.kind = kindOf(f.path, f.size);
    f.route = glob.matchAny(archive, f.path) ? 'archive'
      : f.kind === 'ark_bundle' ? 'bundle'
      : f.kind === 'other' ? 'unsupported'
      : 'candidate';
  }
  // What apply rechecks. Excluded paths aren't part of it: a new .DS_Store
  // doesn't change the library.
  const fingerprint = `sha256:${sha256(canonical({ root, rules, files: files.map(f => [f.path, f.sha256, f.route]) }))}`;
  return { files, excluded, fingerprint };
}

// What an earlier apply already made from this folder, by file content.
async function knownFiles(ctx, root) {
  let q = Artifact.db.from('artifacts').select('id, metadata')
    .eq('inactive', false).eq('metadata->provenance->library->>root', root);
  if (ctx.store_id) q = q.eq('store_id', ctx.store_id);
  const { data } = await q;
  const bySha = new Map();
  for (const row of data || []) {
    const lib = row.metadata?.provenance?.library;
    if (lib?.kind !== 'item') continue;
    for (const f of lib.files || []) bySha.set(f.sha256, row.id);
  }
  return bySha;
}

// ── The Library Agent ──────────────────────────────────────────────────────

const REPLY_SCHEMA = {
  name: 'library.propose',
  type: 'object',
  required: ['groups'],
  properties: {
    sub_arks: { type: 'array', items: { type: 'object', required: ['title'], properties: {
      title: { type: 'string', minLength: 1, maxLength: 120 }, summary: { type: 'string', maxLength: 500 },
    } } },
    groups: { type: 'array', items: { type: 'object', required: ['title', 'category', 'files', 'confidence'], properties: {
      title: { type: 'string', minLength: 1, maxLength: 200 },
      summary: { type: 'string', maxLength: 1000 },
      category: { type: 'string', minLength: 1 },
      sub_ark: { type: ['string', 'null'] },
      files: { type: 'array', items: { type: 'string' } },
      confidence: { type: 'number', minimum: 0, maximum: 1 },
      reason: { type: 'string', maxLength: 500 },
    } } },
    unplaced: { type: 'array', items: { type: 'object', required: ['file'], properties: {
      file: { type: 'string' }, reason: { type: 'string', maxLength: 500 },
    } } },
  },
};

function agentMessages(profile, root, items) {
  const contract = [
    'Reply with JSON only, in this shape:',
    '{"sub_arks":[{"title":"","summary":""}],',
    ' "groups":[{"title":"","summary":"","category":"","sub_ark":"<a sub_arks title or null>","files":["f1"],"confidence":0.0,"reason":""}],',
    ' "unplaced":[{"file":"f9","reason":""}]}',
    `Categories: ${profile.vocabulary.join(', ')}.`,
    profile.suggest_sub_arks ? '' : 'Do not suggest sub_arks; use null for every sub_ark.',
  ].filter(Boolean).join('\n');
  return [
    { role: 'system', content: `${profile.prompt.trim()}\n\n${contract}` },
    { role: 'user', content: `Folder: ${path.basename(root)}\nFiles:\n${JSON.stringify(items)}` },
  ];
}

// The reply, checked against what was actually sent. The model only ever
// names refs; paths and fingerprints come from the inventory.
function shapeProposal(reply, refs, profile) {
  const notes = [];
  const placed = new Set();
  const subArks = [];
  const subKey = new Map();
  if (profile.suggest_sub_arks) {
    for (const s of reply.sub_arks || []) {
      const title = s.title.trim();
      if (!title || subKey.has(title.toLowerCase())) continue;
      subKey.set(title.toLowerCase(), `s${subArks.length + 1}`);
      subArks.push({ key: `s${subArks.length + 1}`, title, ...(s.summary ? { summary: s.summary } : {}) });
    }
  }
  const items = [];
  const ephemera = [];
  for (const g of reply.groups || []) {
    const files = [];
    for (const ref of g.files) {
      if (!refs.has(ref)) { notes.push(`the agent named an unknown file "${ref}"`); continue; }
      if (placed.has(ref)) { notes.push(`${ref} was placed twice; kept in its first item`); continue; }
      placed.add(ref);
      files.push(ref);
    }
    if (!files.length) continue;
    if (!profile.vocabulary.includes(g.category)) {
      for (const ref of files) ephemera.push({ ref, reason: `category "${g.category}" isn't in the profile` });
      continue;
    }
    let sub = null;
    if (profile.suggest_sub_arks && g.sub_ark) {
      const title = String(g.sub_ark).trim();
      if (!subKey.has(title.toLowerCase())) {
        subKey.set(title.toLowerCase(), `s${subArks.length + 1}`);
        subArks.push({ key: `s${subArks.length + 1}`, title });
      }
      sub = subKey.get(title.toLowerCase());
    }
    items.push({
      key: `i${items.length + 1}`, title: g.title.trim(), ...(g.summary ? { summary: g.summary } : {}),
      category: g.category, sub_ark: sub, files, confidence: g.confidence,
      review: g.confidence < profile.min_confidence, ...(g.reason ? { reason: g.reason } : {}),
    });
  }
  for (const u of reply.unplaced || []) {
    if (refs.has(u.file) && !placed.has(u.file)) { placed.add(u.file); ephemera.push({ ref: u.file, reason: u.reason || 'unplaced' }); }
  }
  for (const ref of refs) if (!placed.has(ref)) ephemera.push({ ref, reason: 'not placed by the agent' });
  // A sub-Ark nothing went into isn't part of the library.
  const used = new Set(items.map(i => i.sub_ark).filter(Boolean));
  return { sub_arks: subArks.filter(s => used.has(s.key)), items, ephemera, notes };
}

// ── library.propose ────────────────────────────────────────────────────────

// payload: { root, profile?, rules?: { include, exclude, archive } }
async function propose(ctx, payload, packet) {
  const root = resolveRoot(payload.root);
  const profile = loadProfile(payload.profile);
  const rules = normalizeRules(payload.rules);
  const use_exif = payload.use_exif === true;
  const inv = await inventory(root, rules, { useExif: use_exif });

  const known = await knownFiles(ctx, root);
  const files = inv.files.map((f, i) => ({ ref: `f${i + 1}`, ...f }));
  const existing = new Map();
  const candidates = [];
  for (const f of files) {
    if (f.route !== 'candidate') continue;
    if (known.has(f.sha256)) {
      const id = known.get(f.sha256);
      if (!existing.has(id)) existing.set(id, []);
      existing.get(id).push(f.ref);
    } else candidates.push(f);
  }
  if (candidates.length > profile.limits.max_files) {
    throw fail(413, 'TOO_MANY_FILES', `${candidates.length} new files; profile "${profile.slug}" takes at most ${profile.limits.max_files}`);
  }

  let shaped = { sub_arks: [], items: [], ephemera: [], notes: [] };
  let model_used = null;
  const withheld = [];
  if (candidates.length) {
    const items = candidates.map(f => {
      const item = { ref: f.ref, path: f.path, kind: f.kind };
      if (f.kind === 'note' && profile.send_excerpts) {
        const excerpt = fs.readFileSync(path.join(root, f.path), 'utf8').slice(0, profile.limits.max_excerpt_chars);
        if (looksSecret(f.path, excerpt)) withheld.push(f.path);
        else item.excerpt = excerpt;
      }
      return item;
    });
    const result = await Packet.service('llm').completeJSON({
      schema: REPLY_SCHEMA,
      ...(profile.model ? { model: profile.model } : {}),
      messages: agentMessages(profile, root, items),
      max_tokens: profile.limits.max_tokens,
      temperature: 0,
    });
    model_used = result.model_used || null;
    shaped = shapeProposal(result.parsed, new Set(candidates.map(f => f.ref)), profile);
  }

  const byRoute = r => files.filter(f => f.route === r).map(f => f.ref);
  const proposal = {
    format: FORMAT, root,
    profile: { slug: profile.slug, version: profile.version, hash: profile.hash },
    rules, use_exif, workspace_fingerprint: inv.fingerprint, model_used,
    files: files.map(({ ref, path: p, kind, size, sha256: s, route, taken }) => ({ ref, path: p, kind, size, sha256: s, route, ...(taken ? { taken } : {}) })),
    excluded: inv.excluded,
    sub_arks: shaped.sub_arks, items: shaped.items, ephemera: shaped.ephemera,
    existing: [...existing].map(([artifact_id, refs]) => ({ artifact_id, files: refs })),
    archive: byRoute('archive'), bundles: byRoute('bundle'), unsupported: byRoute('unsupported'),
    notes: [...shaped.notes, ...withheld.map(p => `${p} looked like it holds a credential; the agent saw its name only`)],
    withheld_excerpts: withheld,
  };
  const proposal_hash = `sha256:${sha256(canonical(proposal))}`;
  const review = proposal.items.filter(i => i.review).length;
  const summary = [
    `${proposal.items.length} new item${proposal.items.length === 1 ? '' : 's'} in ${proposal.sub_arks.length} sub-Ark${proposal.sub_arks.length === 1 ? '' : 's'}`,
    review ? `${review} to review` : null,
    proposal.existing.length ? `${proposal.existing.length} already in the library` : null,
    `${proposal.ephemera.length} to Ephemera`, `${proposal.archive.length} archived`,
    proposal.unsupported.length ? `${proposal.unsupported.length} unsupported` : null,
  ].filter(Boolean).join(', ');

  const art = new Artifact({
    artifact_type: 'library_proposal',
    title: `Library: ${path.basename(root)}`,
    summary,
    status: 'draft',
    context: { visibility: 'private', state: 'proposed' },
    metadata: { proposal, proposal_hash },
  }, { context: ctx });
  await art.save();

  packet._objects['library_proposal'] = { id: art.id };
  packet.log.push(`library.propose → ${art.id}: ${summary}`);
  return { data: { proposal_id: art.id, proposal_hash, summary, proposal } };
}

// ── library.apply ──────────────────────────────────────────────────────────

// One apply at a time per proposal. The claim is a raw insert whose id is
// fixed by the proposal, the same way system.cycle claims an occurrence: the
// first insert wins and a concurrent apply gets a duplicate key. It stays
// after success, so the proposal can't be applied twice; a failed apply
// removes it so the same approval can be retried. One left 'claimed' by a
// process that died is taken over after CLAIM_STALE_MS.
const CLAIM_NS = '0b8f6a52-6f1e-4c0a-9d6b-2f4f3c1a7e90';
const CLAIM_STALE_MS = 15 * 60 * 1000;
const claimId = proposalId => _uuidv5(`library.apply|${proposalId}`, CLAIM_NS);

async function _insertClaim(ctx, id, proposalId) {
  let error;
  try {
    ({ error } = await Artifact.db.from('artifact_chains').insert({
      id, store_id: ctx.store_id ?? null, principal_id: ctx.user_id ?? null,
      action: 'library.apply', status: 'claimed', context: { proposal_id: proposalId }, started_at: new Date().toISOString(),
    }));
  } catch (err) { error = err; }
  if (!error) return true;
  if (_isDuplicate(error)) return false;
  throw new Error(`library.apply claim failed: ${error.message}`);
}

async function claim(ctx, proposalId) {
  const id = claimId(proposalId);
  if (await _insertClaim(ctx, id, proposalId)) return id;
  const { data } = await Artifact.db.from('artifact_chains').select('status, started_at').eq('id', id).maybeSingle();
  if (data?.status === 'claimed' && Date.now() - Date.parse(data.started_at) > CLAIM_STALE_MS) {
    await Artifact.db.from('artifact_chains').delete().eq('id', id).eq('started_at', data.started_at);
    if (await _insertClaim(ctx, id, proposalId)) return id;
  }
  throw data?.status === 'applied'
    ? fail(409, 'NOT_PROPOSED', 'This proposal is applied')
    : fail(409, 'APPLY_IN_PROGRESS', 'This proposal is being applied');
}

const itemKey = (root, shas) => `item:${sha256(`${root}\n${[...shas].sort().join('\n')}`)}`;

async function findByKey(ctx, key) {
  let q = Artifact.db.from('artifacts').select('id').eq('inactive', false).eq('metadata->provenance->library->>key', key);
  if (ctx.store_id) q = q.eq('store_id', ctx.store_id);
  const { data } = await q.limit(1);
  return data?.[0]?.id || null;
}

// payload: { proposal_id, proposal_hash } — the hash of the proposal the
// owner looked at.
async function apply(ctx, payload, packet) {
  const { proposal_id, proposal_hash } = payload;
  if (!proposal_id || !proposal_hash) throw fail(400, 'PROPOSAL_REQUIRED', 'proposal_id and proposal_hash are required');
  const row = await Artifact.findById(proposal_id, ctx);
  if (!row || row.get('artifact_type') !== 'library_proposal') throw fail(404, 'NOT_FOUND', 'Library proposal not found');
  const c = row.get('context') || {};
  if (c.state !== 'proposed') throw fail(409, 'NOT_PROPOSED', `This proposal is ${c.state || 'not open'}`);
  const { proposal, proposal_hash: stored } = row.get('metadata') || {};
  const actual = `sha256:${sha256(canonical(proposal))}`;
  if (actual !== stored || stored !== proposal_hash) throw fail(409, 'PROPOSAL_CHANGED', 'The proposal is not the one that was reviewed');

  const claimed = await claim(ctx, proposal_id);
  const release = async () => { try { await Artifact.db.from('artifact_chains').delete().eq('id', claimed); } catch { /* the original error matters more */ } };

  let root;
  try {
    root = resolveRoot(proposal.root);
    const inv = await inventory(root, proposal.rules, { useExif: proposal.use_exif === true });
    if (inv.fingerprint !== proposal.workspace_fingerprint) {
      throw fail(409, 'WORKSPACE_CHANGED', 'Files in the folder changed since this proposal; propose again');
    }
  } catch (err) { await release(); throw err; }

  const byRef = new Map(proposal.files.map(f => [f.ref, f]));
  const created = [];
  const relations = [];
  let reused = 0;

  const ensureMember = async (arkId, artifactId) => {
    const { data } = await Artifact.db.from('artifact_relations').select('id')
      .eq('source_artifact_id', arkId).eq('target_artifact_id', artifactId).eq('relation_type', 'contains').limit(1);
    if (data?.length) return;
    const order_index = (await ArtifactRelation.maxOrderIndex(arkId, 'contains')) + 1;
    const rel = new ArtifactRelation({ source_artifact_id: arkId, target_artifact_id: artifactId, relation_type: 'contains', order_index }, { context: ctx });
    await rel.save();
    relations.push(rel.id);
  };
  const make = async (key, data, extra = {}) => {
    const prior = await findByKey(ctx, key);
    if (prior) { reused++; return prior; }
    const art = new Artifact({
      ...data,
      status: 'draft',
      context: { visibility: 'private' },
      metadata: { ...(data.metadata || {}), provenance: { library: { key, root, proposal_id, ...extra } } },
    }, { context: ctx });
    await art.save();
    created.push(art.id);
    await _recordEvent(ctx, { artifact_id: art.id, event_type: 'artifact.created', event_name: 'Artifact created', payload: { via: 'library.apply', proposal_id } });
    return art.id;
  };
  const makeArk = async (key, title, summary) => make(key, {
    artifact_type: 'ark', title, summary: summary || null, slug: await resolveSlug(ctx.store_id, toSlug(title) || 'library'),
  }, { kind: 'ark' });
  const addMedia = async (artifactId, f) => {
    const ext = path.extname(f.path).slice(1).toLowerCase();
    await new ArtifactMedia({
      artifact_id: artifactId, media_type: f.kind === 'image' ? 'image' : 'file', provider: 'local_source',
      url: path.join(root, f.path), mime_type: MIME[ext] || null, file_size: f.size, content_hash: f.sha256,
      metadata: { source_path: f.path },
    }, { context: ctx }).save();
  };
  // One file or an approved group of them, as one artifact.
  const makeItem = async (refs, { title, summary, category } = {}) => {
    const fs_ = refs.map(r => byRef.get(r));
    const key = itemKey(root, fs_.map(f => f.sha256));
    const prior = await findByKey(ctx, key);
    if (prior) { reused++; return prior; }
    const notes = fs_.filter(f => f.kind === 'note');
    const body = notes.length ? notes.map(f => fs.readFileSync(path.join(root, f.path), 'utf8')).join('\n\n') : null;
    const type = notes.length ? 'note' : fs_.every(f => f.kind === 'image') ? 'photo' : 'file';
    const taken = fs_.map(f => f.taken).filter(Boolean).sort()[0] || null;
    const id = await make(key, {
      artifact_type: type, title: title || path.posix.basename(fs_[0].path), summary: summary || null, body,
      metadata: { ...(category ? { library_category: category } : {}), ...(taken ? { captured_at: taken } : {}) },
    }, { kind: 'item', files: fs_.map(f => ({ path: f.path, sha256: f.sha256, ...(f.taken ? { taken: f.taken } : {}) })), ...(category ? { category } : {}) });
    if (created.includes(id)) for (const f of fs_.filter(x => x.kind !== 'note')) await addMedia(id, f);
    return id;
  };

  let libraryArk;
  try {
    libraryArk = await makeArk(`ark:${sha256(root)}`, path.basename(root), 'Imported folder');
    const subIds = new Map();
    for (const s of proposal.sub_arks) {
      const id = await makeArk(`ark:${sha256(`${root}\n${s.title.toLowerCase()}`)}`, s.title, s.summary);
      await ensureMember(libraryArk, id);
      subIds.set(s.key, id);
    }
    for (const item of proposal.items) {
      const id = await makeItem(item.files, item);
      await ensureMember(item.sub_ark ? subIds.get(item.sub_ark) : libraryArk, id);
    }

    if (proposal.ephemera.length) {
      const eph = await Artifact.getOrCreateEphemera(ctx);
      if (!eph) throw fail(400, 'STORE_REQUIRED', 'Ephemera needs a store');
      for (const e of proposal.ephemera) await ensureMember(eph, await makeItem([e.ref]));
    }
    if (proposal.archive.length) {
      const arc = await Artifact.getOrCreateArchive(ctx);
      if (!arc) throw fail(400, 'STORE_REQUIRED', 'Archive needs a store');
      for (const ref of proposal.archive) await ensureMember(arc, await makeItem([ref]));
    }
  } catch (err) {
    // Best effort: the original error is what the caller needs to see.
    const db = Artifact.db;
    const quietly = async q => { try { await q; } catch { /* keep going */ } };
    if (relations.length) await quietly(db.from('artifact_relations').delete().in('id', relations));
    if (created.length) {
      await quietly(db.from('artifact_events').delete().in('artifact_id', created));
      await quietly(db.from('artifact_media').delete().in('artifact_id', created));
      await quietly(db.from('artifact_relations').delete().in('source_artifact_id', created));
      await quietly(db.from('artifacts').delete().in('id', created));
    }
    await release();
    throw err;
  }

  const applied = { at: new Date().toISOString(), ark_id: libraryArk, created: created.length, reused };
  const done = new Artifact({ id: proposal_id }, { context: ctx });
  done.assign({ context: { ...c, state: 'applied', applied } });
  await done.save();
  await Artifact.db.from('artifact_chains').update({ status: 'applied', completed_at: applied.at }).eq('id', claimed);

  packet._objects['ark'] = { id: libraryArk };
  packet.log.push(`library.apply → ${proposal_id}: ${created.length} created, ${reused} reused, into ${libraryArk}`);
  return { data: { ark_id: libraryArk, created: created.length, reused, bundles: proposal.bundles.length, unsupported: proposal.unsupported.length } };
}

module.exports = { propose, apply };
module.exports._internals = { inventory, normalizeRules, loadProfile, shapeProposal, ALWAYS_EXCLUDE };
