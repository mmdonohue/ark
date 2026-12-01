'use strict';

// GitHubAdapter — Manifest service 'github'. Read-only GitHub REST calls
// through the `gh` CLI, so ARK never holds a token: gh authenticates with
// the host's own login (keychain or GH_TOKEN). Reads are GETs to paths built
// here from validated parts; there is no way to pass a method, a body, a host
// or a raw path. The one write is createDraftPull (github.open_pr, owner
// only), with fixed fields.
//
// ARK owns the decision (github.* actions check the caller and the task's
// approved repositories). This file only turns an approved read into a
// `gh api` call and sorts its failure into the outage codes #39-A uses:
// can't connect → NETWORK_UNAVAILABLE, a 5xx → PROVIDER_UNAVAILABLE.
//
// Config: config.github from the host.
//   { "bin": "/opt/homebrew/bin/gh", "timeout_ms": 20000 }

const { spawn } = require('child_process');

const HOST = 'github.com';
const OUT_CAP = 4 * 1024 * 1024;
const ENV_ALLOWLIST = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_CONFIG_DIR', 'XDG_CONFIG_HOME'];
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
// gh's own lines when it can't reach the API.
const CONNECT_TEXT = /error connecting to|no such host|dial tcp|i\/o timeout|connection refused|network is unreachable|TLS handshake timeout|check your internet connection/i;

class GitHubError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    Object.assign(this, { code, ...extra });
  }
}

// 'owner/repo' → { owner, name }, or null.
function parseRepo(s) {
  if (typeof s !== 'string') return null;
  const m = /^([^/]+)\/([^/]+)$/.exec(s.trim());
  if (!m || !OWNER.test(m[1]) || !NAME.test(m[2]) || m[2] === '.' || m[2] === '..') return null;
  return { owner: m[1], name: m[2] };
}

// A repository record's remote ('github.com/o/r', 'https://github.com/o/r.git',
// 'git@github.com:o/r.git') → 'o/r', or null when it isn't on github.com.
function repoFromRemote(remote) {
  if (typeof remote !== 'string') return null;
  const m = /^(?:https?:\/\/|ssh:\/\/git@|git@)?github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  if (!m) return null;
  const r = `${m[1]}/${m[2]}`;
  return parseRepo(r) ? r : null;
}

function _env() {
  const env = ENV_ALLOWLIST.reduce((o, k) => (process.env[k] ? { ...o, [k]: process.env[k] } : o), {});
  return { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GH_PAGER: '' };
}

function _classify(stderr, stdout) {
  const http = /\(HTTP (\d{3})\)/.exec(stderr);
  const status = http ? Number(http[1]) : null;
  const first = (stderr.split('\n').find(l => l.trim()) || '').trim().slice(0, 300);
  if (status === 422) return new GitHubError('GITHUB_REJECTED', `GitHub rejected the request: ${first || 'unprocessable'}`, { status: 422, detail: stdout.slice(0, 2000) });
  if (status === 404) return new GitHubError('NOT_FOUND', 'GitHub: not found (or not visible to this login)', { status: 404 });
  if (status === 401) return new GitHubError('AUTH_FAILED', 'GitHub: not authenticated — run `gh auth login` on this host', { status: 502 });
  if (status === 403 || status === 429) {
    const limited = /rate limit/i.test(stderr + stdout) || status === 429;
    return new GitHubError(limited ? 'RATE_LIMITED' : 'AUTH_FAILED', `GitHub: ${limited ? 'rate limited' : 'forbidden'}`, { status: 502 });
  }
  if (status >= 500) return new GitHubError('PROVIDER_UNAVAILABLE', `GitHub answered ${status}`, { status: 503, category: 'provider' });
  if (!status && CONNECT_TEXT.test(first)) return new GitHubError('NETWORK_UNAVAILABLE', 'GitHub is unreachable from this host', { status: 503, category: 'network' });
  return new GitHubError('GITHUB_ERROR', `GitHub request failed${status ? ` (${status})` : ''}: ${first || 'no detail'}`, { status: 502 });
}

class GitHubAdapter {
  constructor(config = {}) {
    this.bin = config.bin || 'gh';
    this.timeoutMs = config.timeout_ms || 20000;
    // Where github.open_pr pushes: <push_base><owner>/<name>.git. Tests point
    // it at file:// bare repositories.
    this.pushBase = config.push_base || 'https://github.com/';
    // Commit identity; defaults to the host's global git user.
    this.author = config.author || null;
  }

  // GET one API path. `segments` are path parts (each URL-encoded here);
  // `query` is a flat object of scalars.
  async get(segments, query = {}) {
    const p = segments.map(s => encodeURIComponent(String(s))).join('/');
    const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString();
    return this._api(['--method', 'GET', `${p}${qs ? `?${qs}` : ''}`]);
  }

  // The one write: open a draft pull request from a branch already pushed to
  // the same repository. Fields go as -f (raw strings: no @file expansion);
  // draft is a fixed literal.
  async createDraftPull({ owner, name, title, head, base, body }) {
    const p = ['repos', owner, name, 'pulls'].map(encodeURIComponent).join('/');
    return this._api(['--method', 'POST', p, '-f', `title=${title}`, '-f', `head=${head}`, '-f', `base=${base}`, '-f', `body=${body}`, '-F', 'draft=true']);
  }

  // The open PR whose head is this branch of the same repository. A closed
  // or merged one doesn't count: it isn't the PR being asked for.
  async findPull({ owner, name, branch }) {
    const list = await this.get(['repos', owner, name, 'pulls'], { head: `${owner}:${branch}`, state: 'open', per_page: 5 });
    return Array.isArray(list) && list.length ? list[0] : null;
  }

  async _api(rest) {
    const args = ['api', '--hostname', HOST, '-H', 'Accept: application/vnd.github+json', ...rest];
    const { code, stdout, stderr, timedOut, spawnError } = await this._run(args);
    if (spawnError) throw new GitHubError('GITHUB_UNAVAILABLE', `gh CLI not available: ${spawnError.message}`, { status: 503 });
    if (timedOut) throw new GitHubError('TIMEOUT', `GitHub did not answer within ${this.timeoutMs} ms`, { status: 504 });
    if (code !== 0) throw _classify(stderr, stdout);
    try { return JSON.parse(stdout); } catch { throw new GitHubError('GITHUB_ERROR', 'GitHub returned something that is not JSON', { status: 502 }); }
  }

  // Pages of 100 through a list endpoint, in GitHub's order, until a short
  // page, `stop(items)` says enough, or maxPages. `key` picks the array out
  // of an object response (check-runs). → { items, complete }, where
  // complete means the last page was reached.
  async list(segments, query = {}, { key = null, maxPages = 10, stop = () => false } = {}) {
    const items = [];
    for (let page = 1; page <= maxPages; page++) {
      const body = await this.get(segments, { ...query, per_page: 100, page });
      const batch = key ? (body?.[key] || []) : body;
      if (!Array.isArray(batch)) throw new GitHubError('GITHUB_ERROR', 'GitHub returned an unexpected list shape', { status: 502 });
      items.push(...batch);
      if (batch.length < 100) return { items, complete: true };
      if (stop(items)) return { items, complete: false };
    }
    return { items, complete: false };
  }

  _run(args) {
    return new Promise(resolve => {
      let child;
      try { child = spawn(this.bin, args, { env: _env(), stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return resolve({ spawnError: e }); }
      let out = '', err = '', over = false, timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, this.timeoutMs);
      child.stdout.on('data', d => { if (out.length < OUT_CAP) out += d; else if (!over) { over = true; child.kill('SIGKILL'); } });
      child.stderr.on('data', d => { if (err.length < 64 * 1024) err += d; });
      child.on('error', e => { clearTimeout(timer); resolve({ spawnError: e }); });
      child.on('close', code => {
        clearTimeout(timer);
        if (over) return resolve({ code: 1, stdout: '', stderr: 'response too large' });
        resolve({ code, stdout: out, stderr: err, timedOut });
      });
    });
  }
}

GitHubAdapter.GitHubError = GitHubError;
GitHubAdapter.parseRepo = parseRepo;
GitHubAdapter.repoFromRemote = repoFromRemote;
GitHubAdapter._internals = { _classify };
module.exports = GitHubAdapter;
