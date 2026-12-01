'use strict';

// github.open_pr { review_id, title?, body? } — #38 phase D.
//
// Turns an implementation review (harness.run in a workspace) into a draft
// pull request, foreground owner only. What ships is exactly what was
// reviewed: the review recorded the worktree's content tree (untracked files
// included), and this refuses unless the worktree still has that tree. ARK
// commits that tree on top of the approved base without touching the
// worktree, pushes it to the workspace's own ark/task-* branch on the
// repository's github.com remote, and opens a draft PR against its default
// branch. Nothing merges, and nothing is force-pushed.
//
// Idempotent across failures (#39): the workspace records the publication
// (committed → pushed → opened) before each network step, so a retry after
// an outage resumes where it stopped, and an existing open PR for the branch
// is found and recorded rather than opened twice. A push that fails for good
// (not an outage) undoes the claim, since nothing left the host. A workspace publishes one
// review; after that it is 'published' and takes no more agent runs or
// sandbox commands.
//
// Credentials: the push uses gh's credential helper and the PR is opened
// through gh, so ARK never holds a token.

const { execFileSync } = require('child_process');
const Artifact = require('../domain/Artifact');
const Packet = require('../core/Packet');
const vesselMode = require('../utils/vesselMode');
const worktree = require('../utils/worktree');
const GitHubAdapter = require('../adapters/github');

const fail = (code, message, status = 409, extra = {}) => Object.assign(new Error(message), { code, status, ...extra });
const TITLE_MAX = 256;
const BODY_MAX = 20000;
const REPORT_MAX = 12000;
const now = () => new Date().toISOString();

const W = () => require('./WorkspaceActions')._internals;

// The commit identity: config github.author, else the host's global git user.
function _identity(gh) {
  if (gh.author?.name && gh.author?.email) return gh.author;
  const read = k => {
    try { return execFileSync('git', ['config', '--global', '--get', k], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return ''; }
  };
  const id = { name: read('user.name'), email: read('user.email') };
  if (!id.name || !id.email) throw fail('GIT_IDENTITY_MISSING', 'Set github.author { name, email } or a global git user.name and user.email', 422);
  return id;
}

function _pushError(err) {
  const s = String(err.stderr || err.message || '');
  const first = (s.split('\n').find(l => /fatal|error|rejected|!/.test(l)) || s.split('\n')[0] || '').trim().slice(0, 300);
  if (err.timed_out) return fail('TIMEOUT', 'git push did not finish in time', 504);
  if (/could not resolve host|failed to connect|couldn't connect|connection (timed out|refused|reset)|network is unreachable|operation timed out/i.test(s)) {
    return fail('NETWORK_UNAVAILABLE', `GitHub is unreachable from this host: ${first}`, 503, { category: 'network' });
  }
  if (/returned error: 5\d\d/i.test(s)) return fail('PROVIDER_UNAVAILABLE', `GitHub answered with an outage: ${first}`, 503, { category: 'provider' });
  if (/returned error: 40[13]|authentication failed|could not read username|permission to .* denied/i.test(s)) {
    return fail('AUTH_FAILED', `GitHub refused the push — check \`gh auth status\`: ${first}`, 502);
  }
  if (/\[rejected\]|non-fast-forward|fetch first/i.test(s)) {
    return fail('PR_BRANCH_CONFLICT', 'The remote branch already holds other commits; it was not overwritten', 409);
  }
  return fail('PUSH_FAILED', `git push failed: ${first}`, 502);
}

function _push(gh, repo, target, commit, branch) {
  const url = `${gh.pushBase}${target}.git`;
  const scheme = (/^([a-z][a-z0-9+.-]*):\/\//i.exec(url)?.[1] || '').toLowerCase();
  if (!['https', 'file'].includes(scheme)) throw fail('BAD_PUSH_BASE', 'github.push_base must be an https:// (or, for tests, file://) URL', 422);
  const helper = `!'${String(gh.bin).replace(/'/g, `'\\''`)}' auth git-credential`;
  try {
    worktree.git(repo, ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`,
      '-c', 'protocol.allow=never', '-c', `protocol.${scheme}.allow=always`,
      'push', '--porcelain', '--no-verify', url, `${commit}:refs/heads/${branch}`], { timeout: gh.timeoutMs * 3 });
  } catch (err) {
    throw _pushError(err);
  }
}

function _body(payload, task, review, ws) {
  if (payload.body != null) return payload.body;
  const m = review.get('metadata') || {};
  const report = String(review.get('body') || '').trim();
  return [
    `Opened by ARK from implementation review \`${review.id}\` (task \`${task.id}\`, workspace \`${ws.id}\`).`,
    `Draft: review it before marking it ready. ${m.workspace?.changed_paths?.length ?? 0} changed path(s).`,
    ...(report ? ['', '## Agent report', '', report.length > REPORT_MAX ? `${report.slice(0, REPORT_MAX)}\n\n…[truncated]` : report] : []),
  ].join('\n');
}

// The commit exists, holds exactly this tree, and sits on the approved base.
function _commitFits(cur, commit, tree) {
  try {
    const [self, ...parents] = worktree.git(cur.repo, ['rev-list', '--parents', '-n', '1', commit]).trim().split(' ');
    return self === commit && parents.length === 1 && parents[0] === cur.base_sha
      && worktree.git(cur.repo, ['rev-parse', `${commit}^{tree}`]).trim() === tree;
  } catch { return false; }
}

// Push failures that a retry can get past; the publication is kept for it.
const RESUMABLE = new Set(['NETWORK_UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'TIMEOUT']);

// Back to 'ready' with no publication, only while the record still holds
// this unpushed commit. The commit object stays in the repository unused.
async function _abandon(ctx, common, id, pub, err) {
  await worktree.withRepoLock(common, async () => {
    const a = await W().load(ctx, id);
    const cur = a.get('context');
    if (cur.publication?.commit !== pub.commit || cur.publication.state !== 'committed') return;
    const failure = { review_id: pub.review_id, commit: pub.commit, code: err.code, message: err.message, at: now() };
    await W().save(a, { state: 'ready', publication: null, last_publish_failure: failure });
    await W().event(ctx, a, 'publish_failed', failure);
  });
}

async function _savePublication(ctx, id, publication, type, detail) {
  const a = await W().load(ctx, id);
  await W().save(a, { publication });
  await W().event(ctx, a, type, detail);
}

async function openPr(ctx, payload, packet) {
  if (!ctx.store_id || ctx.delegation || !vesselMode.isForegroundOwner(ctx)) {
    throw fail('OWNER_ONLY', 'Opening a pull request is the foreground owner\'s act; agents and cycles cannot', 403);
  }
  if (payload.title != null && (typeof payload.title !== 'string' || !payload.title.trim() || payload.title.length > TITLE_MAX)) {
    throw fail('BAD_TITLE', `title must be text of at most ${TITLE_MAX} characters`, 400);
  }
  if (payload.body != null && (typeof payload.body !== 'string' || payload.body.length > BODY_MAX)) {
    throw fail('BAD_BODY', `body must be text of at most ${BODY_MAX} characters`, 400);
  }
  const review = payload.review_id ? await Artifact.findById(payload.review_id, ctx) : null;
  const m = review?.get('metadata') || {};
  if (!review || review.get('artifact_type') !== 'review' || m.mode !== 'implementation' || !m.workspace_id || !m.task_id) {
    throw fail('REVIEW_NOT_FOUND', 'review_id must name an implementation review from a workspace run', 404);
  }
  const reviewed = m.workspace || {};
  if (reviewed.tampered?.length) throw fail('REVIEW_UNUSABLE', `That run failed its integrity checks: ${reviewed.tampered.join(', ')}`);
  if (!reviewed.tree) throw fail('REVIEW_UNUSABLE', 'That review has no content tree (it predates github.open_pr); run the agent again');

  const ws = await W().load(ctx, m.workspace_id);
  const wc = ws.get('context');
  if (wc.task_id !== m.task_id) throw fail('WORKSPACE_MISMATCH', 'The review and its workspace name different tasks');
  W().checkedLocation(wc, ws.id);
  const { task, effective, workspace } = await W().approved(ctx, m.task_id);
  if (wc.scope_hash !== effective.approved.scope_hash) {
    throw fail('TASK_SCOPE_CHANGED', 'The task was re-approved after this workspace was provisioned');
  }
  const record = await Artifact.findById(workspace.repository_id, ctx);
  const target = GitHubAdapter.repoFromRemote(record?.get('context')?.remote);
  if (!target) throw fail('REMOTE_REQUIRED', 'The workspace repository needs a github.com remote (repository.update { remote })', 422);
  const [owner, name] = target.split('/');
  const base = record.get('context').default_branch || 'main';
  const gh = Packet.service('github');
  const title = (payload.title || task.get('title')).trim().slice(0, TITLE_MAX);

  // The local half, under the repository lock: verify what's there is what
  // was reviewed, commit it, and record the claim before any network step.
  let pub = await worktree.withRepoLock(wc.common, async () => {
    const fresh = await W().load(ctx, ws.id);
    const cur = fresh.get('context');
    W().checkedLocation(cur, fresh.id);
    if (cur.agent_run || cur.exec) throw fail('WORKSPACE_BUSY', 'An agent run or sandbox command holds this workspace');
    const prior = cur.publication || null;
    if (prior && prior.review_id !== review.id) {
      throw fail('ALREADY_PUBLISHED', `This workspace already published review ${prior.review_id}${prior.pull ? ` as PR #${prior.pull.number}` : ''}`);
    }
    if (cur.state !== (prior ? 'published' : 'ready')) throw fail('WORKSPACE_STATE', `Workspace is ${cur.state}`);
    const observed = worktree.inspect(cur);
    if (!observed.exists || observed.head !== cur.base_sha) {
      throw fail('WORKSPACE_MISMATCH', 'The worktree is missing or has commits of its own; recover and inspect it');
    }
    const links = worktree.escapingLinks(cur.path);
    if (links.length) throw fail('WORKSPACE_LINK_ESCAPE', `Symlinks point outside the workspace: ${links.slice(0, 5).map(l => l.path).join(', ')}`);
    const tree = worktree.contentTree(cur);
    if (tree !== reviewed.tree) {
      throw fail('REVIEW_STALE', 'The worktree changed since this review; what would ship is not what was reviewed');
    }
    if (tree === worktree.git(cur.repo, ['rev-parse', `${cur.base_sha}^{tree}`]).trim()) {
      throw fail('NOTHING_TO_PUBLISH', 'The reviewed worktree has no changes from its base', 422);
    }
    if (prior) {
      if (worktree.git(cur.repo, ['rev-parse', `${prior.commit}^{tree}`]).trim() !== tree) {
        throw fail('WORKSPACE_MISMATCH', 'The recorded commit no longer matches the reviewed tree');
      }
      return prior;
    }
    // A push that failed may still have landed (the remote took the ref, then
    // the connection dropped). So a retry pushes the very same commit: the
    // abandoned one if it still fits, and otherwise a commit dated by the
    // review, which rebuilds to the same SHA.
    const prev = cur.last_publish_failure;
    let commit = prev?.commit && prev.review_id === review.id && _commitFits(cur, prev.commit, tree) ? prev.commit : null;
    if (!commit) {
      const who = _identity(gh);
      const at = Date.parse(m.ended_at || review.get('created_at') || '');
      const date = `@${Math.floor((Number.isFinite(at) ? at : Date.now()) / 1000)} +0000`;
      commit = worktree.git(cur.repo, ['commit-tree', tree, '-p', cur.base_sha, '-m', title,
        '-m', `ARK-Task: ${task.id}\nARK-Review: ${review.id}`], { extraEnv: {
        GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email,
        GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
    }
    const publication = { review_id: review.id, repo: target, branch: cur.branch, base, tree, commit, title, state: 'committed', committed_at: now() };
    await W().save(fresh, { state: 'published', publication });
    await W().event(ctx, fresh, 'committed', { review_id: review.id, repo: target, branch: cur.branch, commit, tree });
    return publication;
  });
  const cached = pub.state === 'opened';

  if (pub.state === 'committed') {
    try {
      _push(gh, wc.repo, target, pub.commit, pub.branch);
    } catch (err) {
      // An outage or timeout may be retried as is. Anything else (a branch
      // holding other work, auth, a bad remote) won't fix itself, and nothing
      // has left this host: undo the claim so the workspace isn't stuck.
      // (If the undo itself can't run, the next call fails the same way and tries again.)
      if (!RESUMABLE.has(err.code)) await _abandon(ctx, wc.common, ws.id, pub, err).catch(() => {});
      throw err;
    }
    pub = { ...pub, state: 'pushed', pushed_at: now() };
    await _savePublication(ctx, ws.id, pub, 'pushed', { repo: target, branch: pub.branch, commit: pub.commit });
  }
  if (pub.state === 'pushed') {
    let pr = await gh.findPull({ owner, name, branch: pub.branch });
    if (!pr) {
      try {
        pr = await gh.createDraftPull({ owner, name, title: pub.title, head: pub.branch, base: pub.base, body: _body(payload, task, review, ws) });
      } catch (err) {
        // Opened by a concurrent call, or by an earlier one whose answer was lost.
        if (err.code !== 'GITHUB_REJECTED' || !(pr = await gh.findPull({ owner, name, branch: pub.branch }))) throw err;
      }
    }
    pub = { ...pub, state: 'opened', opened_at: now(), pull: { number: pr.number, url: pr.html_url, draft: !!pr.draft, state: pr.state } };
    await _savePublication(ctx, ws.id, pub, 'pr_opened', { repo: target, number: pr.number, url: pr.html_url, review_id: review.id });
    const t = await Artifact.findById(task.id, ctx);
    t.assign({ context: { ...t.get('context'), pull_request: { repo: target, number: pr.number, url: pr.html_url, review_id: review.id, workspace_id: ws.id } } });
    await t.save();
  }
  packet.log.push(`github.open_pr → ${target}#${pub.pull.number} from review ${review.id}${cached ? ' (already open)' : ''}`);
  return { data: { pull: pub.pull, publication: pub, cached } };
}

module.exports = { openPr, _internals: { _pushError } };
