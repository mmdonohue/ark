'use strict';

// GitHubActions — read-only GitHub, mediated by ARK (#38/#39 intake).
//
//   github.repo    { repo }                              one repository
//   github.pulls   { repo, state?, limit? }              pull requests
//   github.pull    { repo, number }                      one PR: files, reviews, checks
//   github.issues  { repo, state?, labels?, limit? }     issues (PRs left out)
//   github.issue   { repo, number }                      one issue with its comments
//
// repo is 'owner/name' on github.com. Callers: the foreground owner (any
// repository the host's gh login can see), or an agent run whose approved
// task grants github.read and lists the repository in inputs.github — the
// task is re-read and its approved scope re-checked on every call, so the
// agent can't widen what it reads. Nothing here writes to GitHub.
//
// Results are shaped, not raw: fixed fields, text truncated. Titles, bodies
// and comments are written by GitHub users and are data, never instructions.

const Artifact = require('../domain/Artifact');
const vesselMode = require('../utils/vesselMode');
const { assertApprovedScope } = require('../utils/taskScope');
const { effectiveContext } = require('./RepositoryActions');
const { parseRepo } = require('../adapters/github');
const Packet = require('../core/Packet');

const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const BODY_MAX = 8000;
const COMMENT_MAX = 4000;
const MAX_COMMENTS = 50;
const MAX_FILES = 300;
const MAX_LIST = 50;
const MAX_PAGES = 10;   // reviews, check runs: up to 1 000
const ISSUE_PAGES = 5;  // issues mixed with PRs: up to 500 scanned
const STATES = new Set(['open', 'closed', 'all']);

const _gh = () => Packet.service('github');
const _text = (s, max) => (typeof s === 'string' ? (s.length > max ? `${s.slice(0, max)}\n…[truncated ${s.length - max} chars]` : s) : null);
const _login = u => u?.login || null;

// Validates the repository, then the caller's right to read it.
async function _authorize(ctx, payload) {
  const parsed = parseRepo(payload.repo);
  if (!parsed) throw fail('BAD_REPO', 'repo must be "owner/name" on github.com');
  const repo = `${parsed.owner}/${parsed.name}`;
  if (!ctx.store_id) throw fail('OWNER_ONLY', 'GitHub reads require an identified vessel', 403);

  const d = ctx.delegation;
  if (!d) {
    if (!vesselMode.isForegroundOwner(ctx)) throw fail('OWNER_ONLY', 'GitHub reads require the foreground owner or an agent run granted github.read', 403);
    return parsed;
  }
  if (d.via !== 'harness' || !d.task_id) throw fail('DELEGATION_DENIED', 'Only an agent run on an approved task may read GitHub', 403);
  const task = await Artifact.findById(d.task_id, ctx);
  if (!task || task.get('artifact_type') !== 'task') throw fail('DELEGATION_DENIED', 'The delegating task no longer exists', 403);
  const tctx = await effectiveContext(ctx, task);
  assertApprovedScope(tctx);
  if (!tctx.approved) throw fail('DELEGATION_DENIED', 'The delegating task is not approved', 403);
  if (!(tctx.required_capabilities || []).includes('github.read')) throw fail('DELEGATION_DENIED', 'The task does not grant github.read', 403);
  const allowed = (tctx.inputs?.github || []).map(r => String(r).toLowerCase());
  if (!allowed.includes(repo.toLowerCase())) {
    throw fail('DELEGATION_DENIED', `${repo} is not one of this task's GitHub repositories (${allowed.join(', ') || 'none'})`, 403);
  }
  return parsed;
}

function _number(n) {
  if (!Number.isInteger(n) || n < 1 || n > 1e9) throw fail('BAD_NUMBER', 'number must be a positive integer');
  return n;
}
function _state(s) {
  const v = s ?? 'open';
  if (!STATES.has(v)) throw fail('BAD_STATE', 'state must be open, closed or all');
  return v;
}
function _limit(l) {
  if (l == null) return 20;
  if (!Number.isInteger(l) || l < 1) throw fail('BAD_LIMIT', `limit must be 1–${MAX_LIST}`);
  return Math.min(l, MAX_LIST);
}

const _pullSummary = p => ({
  number: p.number, title: p.title, state: p.state, draft: !!p.draft,
  merged: !!p.merged_at, merged_at: p.merged_at || null, author: _login(p.user),
  base: p.base?.ref || null, head: p.head?.ref || null, head_sha: p.head?.sha || null,
  created_at: p.created_at, updated_at: p.updated_at, url: p.html_url,
  labels: (p.labels || []).map(l => l.name),
});
const _issueSummary = i => ({
  number: i.number, title: i.title, state: i.state, author: _login(i.user),
  comments: i.comments ?? 0, created_at: i.created_at, updated_at: i.updated_at, url: i.html_url,
  labels: (i.labels || []).map(l => (typeof l === 'string' ? l : l.name)),
});

async function repo(ctx, payload) {
  const { owner, name } = await _authorize(ctx, payload);
  const r = await _gh().get(['repos', owner, name]);
  return { data: { repository: {
    full_name: r.full_name, private: !!r.private, archived: !!r.archived, default_branch: r.default_branch,
    description: _text(r.description, 500), open_issues_count: r.open_issues_count, pushed_at: r.pushed_at, url: r.html_url,
  } } };
}

async function pulls(ctx, payload) {
  const { owner, name } = await _authorize(ctx, payload);
  const list = await _gh().get(['repos', owner, name, 'pulls'], { state: _state(payload.state), per_page: _limit(payload.limit), sort: 'updated', direction: 'desc' });
  return { data: { pulls: list.map(_pullSummary) } };
}

async function pull(ctx, payload) {
  const { owner, name } = await _authorize(ctx, payload);
  const number = _number(payload.number);
  const gh = _gh();
  const base = ['repos', owner, name];
  const p = await gh.get([...base, 'pulls', number]);
  // Reviews come oldest first, so all pages (bounded) are read to reach the
  // newest. Files stop once MAX_FILES are in hand.
  const none = { items: [], complete: true };
  const [files, reviews, checks] = await Promise.all([
    gh.list([...base, 'pulls', number, 'files'], {}, { maxPages: Math.ceil(MAX_FILES / 100), stop: f => f.length >= MAX_FILES }),
    gh.list([...base, 'pulls', number, 'reviews'], {}, { maxPages: MAX_PAGES }),
    p.head?.sha ? gh.list([...base, 'commits', p.head.sha, 'check-runs'], {}, { key: 'check_runs', maxPages: MAX_PAGES }) : none,
  ]);
  return { data: { pull: {
    ..._pullSummary(p),
    body: _text(p.body, BODY_MAX),
    mergeable: p.mergeable ?? null, mergeable_state: p.mergeable_state || null,
    additions: p.additions, deletions: p.deletions, changed_files: p.changed_files,
    files: files.items.slice(0, MAX_FILES).map(f => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
    files_truncated: p.changed_files > Math.min(files.items.length, MAX_FILES),
    reviews: reviews.items.slice(-MAX_COMMENTS).map(r => ({ author: _login(r.user), state: r.state, submitted_at: r.submitted_at, body: _text(r.body, COMMENT_MAX) })),
    reviews_total: reviews.items.length,
    // Not complete: past MAX_PAGES pages, so the newest may be missing.
    reviews_truncated: !reviews.complete,
    checks: checks.items.map(c => ({ name: c.name, status: c.status, conclusion: c.conclusion || null })),
    checks_truncated: !checks.complete,
  } } };
}

async function issues(ctx, payload) {
  const { owner, name } = await _authorize(ctx, payload);
  let labels = null;
  if (payload.labels != null) {
    if (!Array.isArray(payload.labels) || payload.labels.length > 10 || payload.labels.some(l => typeof l !== 'string' || !l || l.length > 50 || l.includes(','))) {
      throw fail('BAD_LABELS', 'labels must be up to 10 label names');
    }
    labels = payload.labels.join(',');
  }
  const limit = _limit(payload.limit);
  // The issues endpoint returns PRs too, so page until enough real issues
  // are in hand (bounded: a PR-heavy repo can't make this unbounded).
  const real = items => items.filter(i => !i.pull_request);
  const { items, complete } = await _gh().list(['repos', owner, name, 'issues'],
    { state: _state(payload.state), labels, sort: 'updated', direction: 'desc' },
    { maxPages: ISSUE_PAGES, stop: got => real(got).length >= limit });
  const found = real(items);
  return { data: { issues: found.slice(0, limit).map(_issueSummary), more: found.length > limit || !complete } };
}

async function issue(ctx, payload) {
  const { owner, name } = await _authorize(ctx, payload);
  const number = _number(payload.number);
  const gh = _gh();
  const base = ['repos', owner, name, 'issues', number];
  const [i, comments] = await Promise.all([gh.get(base), gh.get([...base, 'comments'], { per_page: MAX_COMMENTS })]);
  return { data: { issue: {
    ..._issueSummary(i),
    is_pull_request: !!i.pull_request,
    body: _text(i.body, BODY_MAX),
    comment_list: comments.map(c => ({ author: _login(c.user), created_at: c.created_at, body: _text(c.body, COMMENT_MAX) })),
  } } };
}

module.exports = { repo, pulls, pull, issues, issue };
