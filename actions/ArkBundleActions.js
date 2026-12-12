'use strict';

// ark.export / ark.import — one Ark, with its members, their history and a
// ledger summary, carried between instances as an `ark-bundle/1` JSON file.
// The copy gets new ids, stays private, and keeps where it came from as
// provenance: the source has no authority over the copy, and the copy none
// over the source.

const crypto           = require('crypto');
const Artifact         = require('../domain/Artifact');
const ArtifactRelation = require('../domain/ArtifactRelation');
const ArtifactMedia    = require('../domain/ArtifactMedia');
const TemplateResolver = require('../core/TemplateResolver');
const { toSlug }       = require('../domain/slug');
const { assertOwnerOrAdmin } = require('./_authz');
const { _recordEvent } = require('./ArtifactActions');
const { resolveSlug }  = require('./ArkActions');
// An embedded copy (Seravanna's backend/ark) has no package.json of its own.
const ARK_VERSION = require('../utils/arkHome').ownPackage()?.version || 'embedded';

const FORMAT = 'ark-bundle/1';

// Types that carry identity or authority on the instance they live on.
const EXCLUDED_TYPES = new Set([
  'workspace', 'vessel_mode', 'role', 'store', 'user', 'template',
  // Operational records: their meaning (and authority) lives in context, and
  // a planted 'proposed' task would land in approval.queue. Bundles carry
  // content, not operations.
  'task', 'workflow', 'workflow_run', 'event', 'review', 'library_proposal', 'pipeline', 'repository',
]);
// Relations that grant something (caretaker, steward) or point at the
// instance's own templates.
const DROPPED_RELATIONS = new Set(['caretaker', 'steward', 'uses_template']);

// What an import keeps. A bundle's hashes only show it wasn't damaged, not
// where it came from: anyone can recompute them. So everything a page might
// render or act on is allowlisted, and the rest is dropped and counted.
const IMPORT_RELATIONS = new Set([
  'contains', 'derived_from', 'supersedes', 'moved_from', 'published_to', 'related_to',
  'representations_of_same_capture', 'produced', 'evidence', 'composes', 'follows',
]);
// Metadata keys ARK (or a host on it) reads as authority or acts on: who
// someone is, what they may do, what something costs, and records ARK keeps
// itself. A bundle's values for them are kept under provenance.source, where
// nothing reads them; every other key is the item's own content.
const AUTHORITY_METADATA = [
  'provenance', 'template_provenance', 'source_hash', 'rank', 'seravanna_user_id', 'capabilities',
  'in_catalog', 'price', 'availability', 'fulfillment',
];
// Media metadata is read for file paths (sync.push uploads what
// archived_path names), so only the display role is kept.
// Both roles media.persist_pairing writes.
const MEDIA_ROLES = new Set(['archival_master', 'working_representation']);
// Limits on what an import stores as history. Hashes don't bound size.
const LIMITS = { events: 20_000, event_bytes: 256 * 1024, history_bytes: 20 * 1024 * 1024, ledger: 50_000, media: 50_000, data_url_chars: 1_400_000, artifacts: 10_000, relations: 50_000, data_url_total_chars: 100_000_000 };
const ACTOR_LABEL = /^actor-\d{1,6}$/;
const sizeOf = v => Buffer.byteLength(JSON.stringify(v ?? null));
const RASTER_DATA_URL = /^data:image\/(png|jpeg|gif|webp|avif|heic|heif);base64,[A-Za-z0-9+/]+=*$/;
const MIME = /^[a-z]+\/[a-z0-9.+-]+$/i;

const httpsOrNull = v => {
  if (typeof v !== 'string') return null;
  try { return new URL(v).protocol === 'https:' ? v : null; } catch { return null; }
};

// One media row as an import stores it, plus what was dropped from it.
const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'file']);
const count = v => (Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : null);
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);

function importedMedia(m, dropped) {
  // Every field typed: what a page shows (title, caption, alt), how it lays
  // it out (sizes, order), and what kind of media it is.
  const row = {
    media_type: MEDIA_TYPES.has(m.media_type) ? m.media_type : 'file',
    provider: typeof m.provider === 'string' && /^[a-z_]{1,40}$/.test(m.provider) ? m.provider : null,
    url: m.url ?? null, thumbnail_url: m.thumbnail_url ?? null, mime_type: m.mime_type ?? null,
    title: text(m.title, 500), caption: text(m.caption, 2000), alt: text(m.alt, 1000),
    file_size: count(m.file_size), width: count(m.width), height: count(m.height),
    duration_seconds: count(m.duration_seconds), sort_order: count(m.sort_order) ?? 0,
  };
  for (const f of ['url', 'thumbnail_url']) {
    if (row[f] != null && !httpsOrNull(row[f])) { row[f] = null; dropped.media_urls++; }
  }
  if (row.mime_type != null && !MIME.test(String(row.mime_type))) row.mime_type = null;
  if (typeof m.data_url === 'string') {
    // Export inlines up to 1 MB of bytes (about 1.37 MB of base64); larger is dropped.
    if (m.data_url.length > LIMITS.data_url_chars) dropped.data_urls++;
    else if (RASTER_DATA_URL.test(m.data_url)) row.data_url = m.data_url;
    else if (/^data:image\/svg\+xml[;,]/i.test(m.data_url)) {
      try { row.data_url = require('../domain/svgMedia').sanitizeSvgDataUrl(m.data_url).data_url; } catch { dropped.data_urls++; }
    } else dropped.data_urls++;
  }
  // The bytes' hash only when the bytes are here; duplicate resolution looks
  // media up by it, so a claimed hash is evidence, not a value.
  row.content_hash = row.data_url ? crypto.createHash('sha256').update(Buffer.from(row.data_url.split(',')[1] || '', 'base64')).digest('hex') : null;
  const source = { ...(m.metadata && typeof m.metadata === 'object' && !Array.isArray(m.metadata) ? m.metadata : {}) };
  if (m.content_hash != null) source.content_hash = m.content_hash;
  row.metadata = {
    ...(MEDIA_ROLES.has(source.representation_role) ? { representation_role: source.representation_role } : {}),
    ...(Object.keys(source).length ? { source } : {}),
  };
  return row;
}
// Other people's activity, not the Ark's history.
const OTHERS_EVENTS = new Set(['artifact.liked', 'artifact.unliked']);
// Ledger entries that changed the Ark. Reads would make the bundle differ
// every time someone looked at it.
const WRITE_VERBS = new Set([
  'create', 'update', 'archive', 'add_media', 'remove_media', 'relate', 'unrelate',
  'add_artifact', 'remove_artifact', 'move_artifact', 'reorder_artifacts', 'set_member_visibility', 'import',
]);
const WRITE_ACTIONS = ['ark', 'artifact'].flatMap(d => [...WRITE_VERBS].map(v => `${d}.${v}`));
const DATA_URL_CAP = 1_000_000;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const MEDIA_FIELDS = ['media_type', 'provider', 'url', 'thumbnail_url', 'title', 'caption', 'alt', 'mime_type',
  'file_size', 'width', 'height', 'duration_seconds', 'sort_order', 'metadata', 'content_hash'];

const fail = (message, status = 422, code = 'BUNDLE_INVALID') => Object.assign(new Error(message), { status, code });

// ── Hashing ────────────────────────────────────────────────────────────────

// JSON with object keys sorted at every level, so a value hashes the same
// whichever database or file it came through.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
const sha256 = s => `sha256:${crypto.createHash('sha256').update(s, 'utf8').digest('hex')}`;

// The same fields Artifact's own fingerprint covers, canonically encoded.
function contentHash(a) {
  return sha256(canonical({
    artifact_type: a.artifact_type || null,
    domain_id:     a.domain_id     || null,
    template_id:   a.template_id   || null,
    title:         a.title         || null,
    body:          a.body          || null,
    summary:       a.summary       || null,
    tag_keys:      [...(a.tag_keys || [])].sort(),
    metadata:      a.metadata      || {},
  }));
}

// exported_at and the ARK version stay outside the hash: the same Ark in the
// same state hashes the same whenever, and by whichever ARK, it's exported.
function bundleHash(b) {
  return sha256(canonical({
    format: b.format, ark_id: b.source?.ark_id, scope: b.scope, entry_relations: b.entry_relations,
    artifacts: b.artifacts, relations: b.relations, history: b.history,
    ledger: b.ledger, media: b.media, omitted: b.omitted,
  }));
}

// Replaces every id in `value` that isn't in `allowed`, so nothing outside
// the bundle is named in it. Counts what it replaced.
// A media row's metadata is the uploader's bookkeeping: where the file came
// from on their disk or camera card, the original's archive path. A public
// export keeps only how the file is shown (representation_role); an owner
// export keeps it all, minus outside ids.
function mediaMetadata(metadata, publicOnly, allowed, refs) {
  const m = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  if (!publicOnly) return scrub(m, allowed, refs);
  return MEDIA_ROLES.has(m.representation_role) ? { representation_role: m.representation_role } : {};
}

function scrub(value, allowed, counter) {
  if (typeof value === 'string') {
    return value.replace(UUID_RE, m => {
      if (allowed.has(m.toLowerCase())) return m;
      counter.n++;
      return '[outside]';
    });
  }
  if (Array.isArray(value)) return value.map(v => scrub(v, allowed, counter));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, allowed, counter)]));
  }
  return value;
}

const byKey = (...keys) => (a, b) => {
  for (const k of keys) {
    const x = String(a[k] ?? ''), y = String(b[k] ?? '');
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};

// ── ark.export ─────────────────────────────────────────────────────────────

// What a visitor could see. public_only exports through this lens, so the
// bundle holds what's already public and nothing else.
const GUEST_VIEW = { rank: 0 };

async function exportArk(ctx, payload, packet) {
  const { ark_id, public_only = false } = payload;
  if (!ark_id) throw new Error('ark_id is required');
  await assertOwnerOrAdmin(ctx, ark_id, { label: 'Ark' });
  const ark = await Artifact.findById(ark_id, ctx);
  if (!ark || ark.get('artifact_type') !== 'ark') throw Object.assign(new Error('Ark not found'), { status: 404 });
  if (public_only && !Artifact.canSee(ark.data, GUEST_VIEW)) {
    throw Object.assign(new Error('This Ark is private; export it without public_only'), { status: 409, code: 'ARK_NOT_PUBLIC' });
  }

  const templateId = ark.get('template_id') || ark.get('context')?.template_id;
  const contract = templateId ? await TemplateResolver.resolve(templateId) : null;
  const entryRelation = contract?.entry_relation || 'contains';

  // The Ark, its members and their children: what ark.get shows and
  // ark.set_member_visibility reaches.
  const { data: memberRels } = await Artifact.db.from('artifact_relations').select('target_artifact_id')
    .eq('source_artifact_id', ark_id).eq('relation_type', entryRelation);
  const memberIds = [...new Set((memberRels || []).map(r => r.target_artifact_id))];
  let childRels = [];
  if (memberIds.length) {
    const { data } = await Artifact.db.from('artifact_relations').select('source_artifact_id, target_artifact_id')
      .in('source_artifact_id', memberIds).eq('relation_type', 'contains');
    childRels = data || [];
  }
  const childIds = childRels.map(r => r.target_artifact_id);
  const candidateIds = [...new Set([...memberIds, ...childIds])].filter(id => id !== ark_id);

  const omitted = { artifacts: 0, relations: 0, references: 0, data_urls: 0 };
  let rows = [ark.data];
  if (candidateIds.length) {
    const { data } = await Artifact.db.from('artifacts').select('*').in('id', candidateIds);
    const ok = row => Artifact._isVisibleArtifact(row) && Artifact.canSee(row, ctx)
      && (!public_only || Artifact.canSee(row, GUEST_VIEW))
      && !(ctx.store_id && row.store_id !== ctx.store_id) && !EXCLUDED_TYPES.has(row.artifact_type);
    const found = data || [];
    const keptMembers = new Set(found.filter(r => memberIds.includes(r.id) && ok(r)).map(r => r.id));
    // A visitor only reaches a child through a member they can see.
    const reachable = new Set([...keptMembers, ...childRels
      .filter(r => !public_only || keptMembers.has(r.source_artifact_id)).map(r => r.target_artifact_id)]);
    for (const row of found) {
      if (ok(row) && reachable.has(row.id)) rows.push(row); else omitted.artifacts++;
    }
    omitted.artifacts += candidateIds.length - found.length;
  }
  const ids = rows.map(r => r.id);
  const inBundle = new Set(ids);
  // Templates are named by id in template_id and template_provenance; they
  // describe the Ark's shape, not anyone's content.
  const allowed = new Set([...ids, ...rows.map(r => r.template_id).filter(Boolean)].map(s => String(s).toLowerCase()));
  const refs = { n: 0 };

  const artifacts = rows.map(r => {
    const a = {
      id: r.id, artifact_type: r.artifact_type, title: r.title ?? null, slug: r.slug ?? null,
      summary: r.summary ?? null, body: r.body ?? null, status: r.status ?? null,
      metadata: scrub(r.metadata || {}, allowed, refs), context: scrub(r.context || {}, allowed, refs),
      tag_keys: r.tag_keys || [], template_id: r.template_id ?? null, domain_id: r.domain_id ?? null,
      created_at: r.created_at ?? null, updated_at: r.updated_at ?? null, published_at: r.published_at ?? null,
    };
    a.content_hash = contentHash(a);
    return a;
  }).sort(byKey('id'));

  const { data: relRows } = await Artifact.db.from('artifact_relations').select('*').in('source_artifact_id', ids);
  const relations = [];
  for (const r of relRows || []) {
    if (!inBundle.has(r.target_artifact_id) || DROPPED_RELATIONS.has(r.relation_type)) { omitted.relations++; continue; }
    relations.push({
      source: r.source_artifact_id, target: r.target_artifact_id, relation_type: r.relation_type,
      order_index: r.order_index ?? null, metadata: scrub(r.metadata || {}, allowed, refs),
    });
  }
  relations.sort(byKey('source', 'relation_type', 'order_index', 'target'));

  const { data: eventRows } = await Artifact.db.from('artifact_events').select('*').in('artifact_id', ids);
  const actors = new Map();
  const actorLabel = id => {
    if (id == null) return null;
    if (!actors.has(String(id))) actors.set(String(id), `actor-${actors.size + 1}`);
    return actors.get(String(id));
  };
  const history = (eventRows || [])
    .filter(e => !OTHERS_EVENTS.has(e.event_type))
    .sort(byKey('created_at', 'id'))
    .map(e => {
      let related = e.related_artifact_id || null;
      if (related && !inBundle.has(related)) { related = null; refs.n++; }
      return {
        artifact_id: e.artifact_id, event_type: e.event_type, event_name: e.event_name ?? null,
        // A public export carries when things happened, not what they said:
        // an item edited while private and made public later would otherwise
        // ship its private drafts.
        payload: public_only ? {} : scrub(e.payload || {}, allowed, refs), related_artifact_id: related,
        actor: actorLabel(e.actor_id), created_at: e.created_at ?? null,
      };
    });

  // The ledger is the owner's record of operations, not the Ark's content, so
  // a public export carries none of it (and never reads the table, which on
  // a live instance holds every request ever made).
  const ledgerRows = new Map();
  // Filtered on action first: a live ledger is mostly reads, and action is
  // indexed where the payload isn't. The keys ark and artifact actions name
  // their subject by.
  for (const key of public_only ? [] : ['ark_id', 'artifact_id', 'source_id']) {
    let q = Artifact.db.from('artifact_ledger').select('id, action, status, opened_at, closed_at')
      .in('action', WRITE_ACTIONS)
      .in(`canonical_payload->>${key}`, ids);
    if (ctx.store_id) q = q.eq('store_id', ctx.store_id);
    const { data, error } = await q;
    if (error) throw Object.assign(new Error(`Ledger summary failed: ${error.message}`), { code: 'LEDGER_READ_FAILED' });
    for (const l of data || []) ledgerRows.set(l.id, l);
  }
  const ledger = [...ledgerRows.values()]
    .map(l => ({ id: l.id, action: l.action, status: l.status ?? null, opened_at: l.opened_at ?? null, closed_at: l.closed_at ?? null }))
    .sort(byKey('opened_at', 'id'));

  const { data: mediaRows } = await Artifact.db.from('artifact_media').select('*').in('artifact_id', ids);
  const media = (mediaRows || [])
    .filter(m => (m.status || 'active') === 'active')
    .map(m => {
      const out = { artifact_id: m.artifact_id };
      for (const f of MEDIA_FIELDS) out[f] = f === 'metadata' ? mediaMetadata(m.metadata, public_only, allowed, refs) : (m[f] ?? null);
      if (m.data_url && m.data_url.length <= DATA_URL_CAP) out.data_url = m.data_url;
      else if (m.data_url) { out.data_url_omitted = true; omitted.data_urls++; }
      return out;
    })
    .sort(byKey('artifact_id', 'sort_order', 'content_hash', 'url'));

  omitted.references = refs.n;
  // How each Ark in the bundle links its members (its template's entry
  // relation), so an import keeps them members even where that template, and
  // so that relation, isn't available.
  const entry_relations = {};
  for (const a of artifacts) {
    if (a.artifact_type !== 'ark') continue;
    const c = a.id === ark_id ? contract : (a.template_id ? await TemplateResolver.resolve(a.template_id) : null);
    entry_relations[a.id] = c?.entry_relation || 'contains';
  }
  const bundle = {
    format: FORMAT,
    scope: public_only ? 'public' : 'owner',
    entry_relations,
    source: { ark_id, ark_version: ARK_VERSION, exported_at: new Date().toISOString() },
    artifacts, relations, history, ledger, media, omitted,
  };
  bundle.bundle_hash = bundleHash(bundle);

  packet.log.push(`ark.export → ${ark_id}: ${artifacts.length} artifacts, ${relations.length} relations, ${history.length} events (${bundle.bundle_hash.slice(0, 19)})`);
  return { data: { bundle } };
}

// ── ark.import ─────────────────────────────────────────────────────────────

// Every check runs before anything is written.
function validate(bundle) {
  if (!bundle || typeof bundle !== 'object') throw fail('bundle is required', 400, 'BUNDLE_REQUIRED');
  if (bundle.format !== FORMAT) throw fail(`Not an ${FORMAT} bundle`);
  for (const k of ['artifacts', 'relations', 'history', 'ledger', 'media']) {
    if (!Array.isArray(bundle[k])) throw fail(`bundle.${k} must be an array`);
  }
  // Every entry an object, so a null or a string is a 422 here, not a crash later.
  for (const k of ['artifacts', 'relations', 'history', 'ledger', 'media']) {
    if (bundle[k].some(x => !x || typeof x !== 'object' || Array.isArray(x))) throw fail(`bundle.${k} holds an entry that isn't an object`);
  }
  // Counts first: nothing is hashed or walked for a bundle too big to take.
  if (bundle.media.length > LIMITS.media) throw fail(`More than ${LIMITS.media} media rows`);
  if (bundle.artifacts.length > LIMITS.artifacts) throw fail(`More than ${LIMITS.artifacts} artifacts`);
  if (bundle.relations.length > LIMITS.relations) throw fail(`More than ${LIMITS.relations} relations`);
  if (bundle.history.length > LIMITS.events) throw fail(`More than ${LIMITS.events} history events`);
  if (bundle.ledger.length > LIMITS.ledger) throw fail(`More than ${LIMITS.ledger} ledger entries`);
  const inline = bundle.media.reduce((n, m) => n + (typeof m.data_url === 'string' ? m.data_url.length : 0), 0);
  if (inline > LIMITS.data_url_total_chars) throw fail(`Inline media over ${Math.round(LIMITS.data_url_total_chars / 1e6)} MB in all`);
  if (bundleHash(bundle) !== bundle.bundle_hash) throw fail('The bundle hash does not match its content');

  const ids = new Set();
  for (const a of bundle.artifacts) {
    if (!a || typeof a.id !== 'string' || ids.has(a.id)) throw fail('Every artifact needs a unique id');
    ids.add(a.id);
    if (contentHash(a) !== a.content_hash) throw fail(`Artifact ${a.id}: content hash does not match`);
    if (EXCLUDED_TYPES.has(a.artifact_type)) throw fail(`Artifact ${a.id}: type "${a.artifact_type}" can't be imported`);
  }
  const root = bundle.artifacts.find(a => a.id === bundle.source?.ark_id);
  if (!root || root.artifact_type !== 'ark') throw fail("The bundle's Ark is missing");
  for (const r of bundle.relations) {
    if (!ids.has(r.source) || !ids.has(r.target)) throw fail('A relation points outside the bundle');
    if (DROPPED_RELATIONS.has(r.relation_type)) throw fail(`Relation "${r.relation_type}" can't be imported`);
  }
  if (bundle.entry_relations != null) {
    const er = bundle.entry_relations;
    if (typeof er !== 'object' || Array.isArray(er)) throw fail('entry_relations must be an object');
    const arks = new Set(bundle.artifacts.filter(a => a.artifact_type === 'ark').map(a => a.id));
    for (const [id, type] of Object.entries(er)) {
      if (!arks.has(id)) throw fail('entry_relations names something that is not an Ark in the bundle');
      if (typeof type !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(type) || DROPPED_RELATIONS.has(type)) throw fail(`"${type}" is not a usable entry relation`);
    }
  }
  for (const e of bundle.history) if (!e || !ids.has(e.artifact_id)) throw fail('An event belongs to no artifact in the bundle');
  checkHistory(bundle, ids);
  for (const m of bundle.media) if (!ids.has(m.artifact_id)) throw fail('Media belongs to no artifact in the bundle');
  return root;
}

// Private, and only the keys that describe content. State, schedules,
// display, and the singleton roles (Ephemera, Archive) stay behind.
function importedContext(context, artifactType, dropped) {
  const out = { visibility: 'private' };
  for (const [k, v] of Object.entries(context && typeof context === 'object' ? context : {})) {
    if (k === 'is_arc' && artifactType === 'ark' && typeof v === 'boolean') out.is_arc = v;
    else if (k !== 'visibility') dropped.context_keys++;
  }
  return out;
}

// provenance and template_provenance are ARK's own records (a library
// item's key, the contract an Ark was made under). A bundle's versions are
// kept as evidence under provenance.source, where nothing keys on them.
function importedMetadata(metadata, source) {
  const rest = { ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}) };
  const carried = {};
  for (const k of AUTHORITY_METADATA) {
    if (k in rest) { carried[k] = rest[k]; delete rest[k]; }
  }
  return { ...rest, provenance: { import: source, ...(Object.keys(carried).length ? { source: carried } : {}) } };
}

// History and ledger rows as an import stores them: these fields, these
// shapes, within LIMITS. Anything else refuses the bundle.
function checkHistory(bundle, ids) {
  if (bundle.history.length > LIMITS.events) throw fail(`More than ${LIMITS.events} history events`);
  if (bundle.ledger.length > LIMITS.ledger) throw fail(`More than ${LIMITS.ledger} ledger entries`);
  let total = 0;
  for (const e of bundle.history) {
    const ok = e && typeof e.event_type === 'string' && e.event_type.length <= 100
      && (e.event_name == null || (typeof e.event_name === 'string' && e.event_name.length <= 200))
      && e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload)
      && (e.related_artifact_id == null || ids.has(e.related_artifact_id))
      && (e.actor == null || ACTOR_LABEL.test(e.actor))
      && (e.created_at == null || !Number.isNaN(Date.parse(e.created_at)));
    if (!ok) throw fail('A history event has an unexpected shape');
    const n = sizeOf(e.payload);
    if (n > LIMITS.event_bytes) throw fail(`A history event's payload is over ${LIMITS.event_bytes} bytes`);
    total += n;
  }
  if (total > LIMITS.history_bytes) throw fail(`History is over ${LIMITS.history_bytes} bytes`);
  for (const l of bundle.ledger) {
    const ok = l && typeof l.id === 'string' && l.id.length <= 64 && typeof l.action === 'string' && /^[a-z_][a-z0-9_]*(\.[a-z0-9_]+){1,3}$/.test(l.action)
      && (l.status == null || (typeof l.status === 'string' && l.status.length <= 32))
      && [l.opened_at, l.closed_at].every(t => t == null || !Number.isNaN(Date.parse(t)));
    if (!ok) throw fail('A ledger entry has an unexpected shape');
  }
}
const storedEvent = e => ({
  event_type: e.event_type, event_name: e.event_name ?? null, payload: e.payload,
  related_artifact_id: e.related_artifact_id ?? null, actor: e.actor ?? null, created_at: e.created_at ?? null,
});
// The export's own counters, and nothing else a bundle puts there.
const storedOmitted = o => Object.fromEntries(['artifacts', 'relations', 'references', 'data_urls']
  .map(k => [k, Number.isInteger(o?.[k]) && o[k] >= 0 ? o[k] : 0]));
const storedLedger = l => ({ id: l.id, action: l.action, status: l.status ?? null, opened_at: l.opened_at ?? null, closed_at: l.closed_at ?? null });

async function _deleteImported(newIds) {
  if (!newIds.length) return;
  const db = Artifact.db;
  await db.from('artifact_events').delete().in('artifact_id', newIds);
  await db.from('artifact_media').delete().in('artifact_id', newIds);
  await db.from('artifact_relations').delete().in('source_artifact_id', newIds);
  await db.from('artifacts').delete().in('id', newIds);
}

async function importArk(ctx, payload, packet) {
  const { bundle } = payload;
  const root = validate(bundle);
  const hash = bundle.bundle_hash;

  // The same bundle twice is one import.
  let q = Artifact.db.from('artifacts').select('id, context, owner_id, created_by')
    .eq('artifact_type', 'ark').eq('inactive', false)
    .eq('metadata->provenance->import->>bundle_hash', hash);
  if (ctx.store_id) q = q.eq('store_id', ctx.store_id);
  const { data: existing } = await q;
  const prior = (existing || []).find(r => Artifact.canSee(r, ctx));
  if (prior) {
    packet.log.push(`ark.import → ${hash.slice(0, 19)} already imported as ${prior.id}`);
    return { data: { ark_id: prior.id, already_imported: true } };
  }

  const notes = [];
  const templates = new Map();
  for (const tid of new Set(bundle.artifacts.map(a => a.template_id).filter(Boolean))) {
    templates.set(tid, !!(await TemplateResolver.resolve(tid)));
    if (!templates.get(tid)) notes.push(`template ${tid} isn't on this instance; its artifacts were imported without it`);
  }

  const importedAt = new Date().toISOString();
  const dropped = { media_urls: 0, data_urls: 0, context_keys: 0, relations: 0 };
  let relationsMade = 0;
  const idMap = new Map();
  const ordered = [root, ...bundle.artifacts.filter(a => a !== root)];
  const historyOf = new Map();
  for (const e of bundle.history) {
    if (!historyOf.has(e.artifact_id)) historyOf.set(e.artifact_id, []);
    historyOf.get(e.artifact_id).push(e);
  }

  try {
    for (const a of ordered) {
      const template_id = a.template_id && templates.get(a.template_id) ? a.template_id : null;
      const source = { bundle_hash: hash, source_ark_id: root.id, source_artifact_id: a.id, source_content_hash: a.content_hash, imported_at: importedAt };
      const metadata = importedMetadata(a.metadata, source);
      const slug = a.artifact_type === 'ark' ? await resolveSlug(ctx.store_id, toSlug(a.title || 'ark') || 'ark') : a.slug;
      const art = new Artifact({
        artifact_type: a.artifact_type, title: a.title, slug, summary: a.summary, body: a.body,
        status: a.status || 'draft', tag_keys: a.tag_keys || [], domain_id: a.domain_id, template_id,
        published_at: a.published_at, metadata, context: importedContext(a.context, a.artifact_type, dropped),
      }, { context: ctx });
      await art.save();
      idMap.set(a.id, art.id);
    }

    // Each Ark's members join it through the entry relation it has here: its
    // template's, when the template is on this instance, else contains. A
    // bundle without entry_relations (older) used contains for every Ark.
    const targetEntry = new Map();
    for (const a of ordered.filter(x => x.artifact_type === 'ark')) {
      const t = a.template_id && templates.get(a.template_id) ? await TemplateResolver.resolve(a.template_id) : null;
      targetEntry.set(a.id, t?.entry_relation || 'contains');
    }
    const sourceEntry = id => bundle.entry_relations?.[id] || 'contains';
    for (const r of bundle.relations) {
      const isEntry = targetEntry.has(r.source) && r.relation_type === sourceEntry(r.source);
      const type = isEntry ? targetEntry.get(r.source) : r.relation_type;
      if (!isEntry && !IMPORT_RELATIONS.has(type)) { dropped.relations++; continue; }
      await new ArtifactRelation({
        source_artifact_id: idMap.get(r.source), target_artifact_id: idMap.get(r.target),
        relation_type: type, order_index: Number.isInteger(r.order_index) ? r.order_index : null,
        // Relation metadata is read for grants (a steward's capabilities); keep
        // only where a published copy went, as text.
        metadata: typeof r.metadata?.destination === 'string' ? { destination: r.metadata.destination.slice(0, 200) } : {},
      }, { context: ctx }).save();
      relationsMade++;
    }

    for (const m of bundle.media) {
      await new ArtifactMedia({ ...importedMedia(m, dropped), artifact_id: idMap.get(m.artifact_id) }, { context: ctx }).save();
    }

    // History is kept, never replayed: one record per artifact of what
    // happened to it before it came here.
    for (const a of ordered) {
      await _recordEvent(ctx, {
        artifact_id: idMap.get(a.id),
        event_type: 'artifact.imported',
        event_name: 'Artifact imported',
        payload: {
          bundle_hash: hash, source_ark_id: root.id, source_artifact_id: a.id, source_content_hash: a.content_hash,
          history: (historyOf.get(a.id) || []).map(storedEvent),
          ...(a === root ? { ledger: bundle.ledger.map(storedLedger), omitted: storedOmitted(bundle.omitted), dropped } : {}),
        },
      });
    }
  } catch (err) {
    await _deleteImported([...idMap.values()]).catch(() => {});
    throw err;
  }

  const ark_id = idMap.get(root.id);
  for (const [what, n] of Object.entries(dropped)) {
    if (n) notes.push(`${n} ${what.replace('_', ' ')} weren't safe to keep and were dropped`);
  }
  packet._objects['ark'] = { id: ark_id };
  packet.log.push(`ark.import → ${ark_id}: ${idMap.size} artifacts from ${hash.slice(0, 19)}`);
  return {
    data: {
      ark_id,
      imported: { artifacts: idMap.size, relations: relationsMade, media: bundle.media.length, events: bundle.history.length },
      notes,
    },
  };
}

module.exports = { export: exportArk, import: importArk };
module.exports._internals = { canonical, contentHash, bundleHash, FORMAT, LIMITS };
