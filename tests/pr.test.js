'use strict';

// #38 phase D: github.open_pr turns a reviewed workspace into a draft PR —
// exactly the reviewed content, owner only, idempotent across failures.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');
const Artifact = require('../domain/Artifact');
const { _pushError } = require('../actions/PullRequestActions')._internals;

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ark-pr-test-')));
const REPOS = path.join(TMP, 'repos');
const ROOT = path.join(TMP, 'workspaces');
const REPO = path.join(REPOS, 'repo');
const REMOTE = path.join(TMP, 'remote');
const BARE = path.join(REMOTE, 'acme', 'app.git');
const S = path.join(TMP, 'state');
const IMAGE = `example/toolchain@sha256:${'b'.repeat(64)}`;
const SANDBOX = { runtime: 'apple-container', network: 'none', image: IMAGE, timeout_ms: 20000 };
const OWNER = { ark_actor_id: 'owner', store_id: 1, rank: 100, role: 'ADMIN', source: 'cli' };
const run = (action, payload = {}, ctx = OWNER) => dispatch({ action, payload }, ctx);
const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
let project, repo, sha;

// A fake Copilot: edits a tracked file and adds an untracked one in its cwd.
const COPILOT = path.join(TMP, 'copilot');
fs.mkdirSync(S, { recursive: true });
fs.writeFileSync(COPILOT, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('copilot 1.0.106'); process.exit(0); }
process.stdin.resume(); process.stdin.on('end', () => {
  const fs = require('fs');
  if (!fs.existsSync(${JSON.stringify(path.join(S, 'noop'))})) {
    fs.writeFileSync('file.txt', 'changed by the agent\\n');
    fs.writeFileSync('new.txt', 'a new file\\n');
  }
  const ev = (type, data) => console.log(JSON.stringify({ type, data }));
  ev('assistant.message', { content: 'Changed file.txt, added new.txt' });
  console.log(JSON.stringify({ type: 'result', exitCode: 0 }));
});
`, { mode: 0o755 });

// A fake gh for the PR API: GET pulls?head= lists what POST created; POST
// creates (mode 'lost': creates, then fails as if the answer never came).
const GH = path.join(TMP, 'gh');
fs.writeFileSync(GH, `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const S = ${JSON.stringify(S)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(S, 'gh.log'), JSON.stringify(args) + '\\n');
const file = path.join(S, 'pulls.json');
const pulls = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
const method = args[args.indexOf('--method') + 1];
const target = args.find(a => a.startsWith('repos/'));
if (method === 'GET') {
  const q = new URLSearchParams(target.split('?')[1] || '');
  process.stdout.write(JSON.stringify(pulls.filter(p => 'acme:' + p.head.ref === q.get('head') && (q.get('state') === 'all' || p.state === q.get('state')))));
  process.exit(0);
}
if (fs.existsSync(path.join(S, 'post500'))) { process.stderr.write('gh: Server Error (HTTP 500)\\n'); process.exit(1); }
const field = k => { const a = args.find(x => x.startsWith(k + '=')); return a && a.slice(k.length + 1); };
const pr = { number: pulls.length + 1, html_url: 'https://github.com/acme/app/pull/' + (pulls.length + 1), draft: true, state: 'open',
  head: { ref: field('head') }, base: { ref: field('base') }, title: field('title') };
fs.writeFileSync(file, JSON.stringify([...pulls, pr]));
if (fs.existsSync(path.join(S, 'lost'))) { fs.rmSync(path.join(S, 'lost')); process.stderr.write('gh: Validation Failed (HTTP 422)\\n'); process.exit(1); }
process.stdout.write(JSON.stringify(pr));
`, { mode: 0o755 });
const ghCalls = () => fs.readFileSync(path.join(S, 'gh.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const posts = () => ghCalls().filter(a => a[a.indexOf('--method') + 1] === 'POST');

before(async () => {
  fs.mkdirSync(REPO, { recursive: true });
  fs.mkdirSync(ROOT, { mode: 0o755 });
  fs.mkdirSync(path.dirname(BARE), { recursive: true });
  git(REPO, 'init', '-q');
  fs.writeFileSync(path.join(REPO, 'file.txt'), 'original\n');
  git(REPO, 'add', 'file.txt');
  git(REPO, 'commit', '-qm', 'initial');
  sha = git(REPO, 'rev-parse', 'HEAD');
  execFileSync('git', ['init', '-q', '--bare', BARE]);
  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, 'v.sqlite') },
    workspace: { root: ROOT, repository_roots: [REPOS] },
    harness: { drivers: [{ name: 'copilot', kind: 'copilot', bin: COPILOT }], allowed_roots: [TMP] },
    github: { bin: GH, push_base: `file://${REMOTE}/`, author: { name: 'ARK Owner', email: 'owner@example.invalid' } } });
  project = (await run('ark.create', { title: 'PR project' })).data.ark;
  repo = (await run('repository.add', { project_id: project.id, alias: 'app', path: REPO })).data.repository;
});
after(() => { _reset(); fs.rmSync(TMP, { recursive: true, force: true }); });

async function newTask(title = 'Change file.txt') {
  const t = (await run('task.propose', { project_id: project.id, title, description: 'Make the change',
    inputs: { project_repositories: ['app'], workspace: { mode: 'implementation_worktree', repository_id: repo.id, alias: 'app', path: REPO, base_sha: sha } },
    required_capabilities: ['workspace.provision', 'repo.write'], execution_policy: { sandbox: SANDBOX, drivers: ['copilot'] } })).data.task;
  await run('task.approve', { task_id: t.id });
  return t;
}
let task = null, attempt = 0;
const agentRun = async (t, w) => (await run('harness.run', { task_id: t.id, workspace_id: w.id })).data.review;
// A provisioned workspace with one finished agent run → its review.
async function reviewed(t = null) {
  if (!t) t = task ||= await newTask();
  const w = (await run('workspace.provision', { task_id: t.id, attempt: ++attempt })).data.workspace;
  return { w, review: await agentRun(t, w) };
}
const flag = (name, on = true) => (on ? fs.writeFileSync(path.join(S, name), '1') : fs.rmSync(path.join(S, name), { force: true }));
const gh = () => require('../core/Packet').service('github');
const wsState = async id => (await Artifact.findById(id, OWNER)).get('context');

test('needs a github.com remote on the repository', async () => {
  const { review } = await reviewed();
  await assert.rejects(run('github.open_pr', { review_id: review.id }), e => e.code === 'REMOTE_REQUIRED');
  await run('repository.update', { repository_id: repo.id, remote: 'github.com/acme/app' });
});

test('opens a draft PR of exactly the reviewed content, without touching the worktree', async () => {
  const { w, review } = await reviewed();
  assert.match(review.metadata.workspace.tree, /^[0-9a-f]{40}$/);
  const out = (await run('github.open_pr', { review_id: review.id })).data;
  assert.equal(out.pull.number, 1);
  assert.equal(out.pull.draft, true);
  assert.equal(out.cached, false);

  const branch = w.context.branch;
  const pushed = git(BARE, 'rev-parse', `refs/heads/${branch}`);
  assert.equal(pushed, out.publication.commit);
  assert.equal(git(BARE, 'rev-parse', `${pushed}^`), sha, 'one commit on the approved base');
  assert.equal(git(BARE, 'rev-parse', `${pushed}^{tree}`), review.metadata.workspace.tree);
  assert.equal(git(BARE, 'show', `${pushed}:new.txt`), 'a new file', 'untracked files ship too');
  assert.equal(git(BARE, 'show', `${pushed}:file.txt`), 'changed by the agent');
  assert.match(git(BARE, 'log', '-1', '--format=%an <%ae>%n%B', pushed), /^ARK Owner <owner@example.invalid>\nChange file.txt\n\nARK-Task: .+\nARK-Review: /);

  const [post] = posts();
  assert.ok(post.includes('draft=true') && post.includes(`head=${branch}`) && post.includes('base=main'));
  assert.ok(!post.some(a => a.startsWith('-F') && a !== '-F') && post.filter(a => a === '-F').length === 1, 'only draft is typed');

  const c = await wsState(w.id);
  assert.equal(c.state, 'published');
  assert.equal(c.publication.state, 'opened');
  assert.equal(git(c.path, 'rev-parse', 'HEAD'), sha, 'the worktree is untouched');
  assert.match(git(c.path, 'status', '--porcelain'), /file\.txt/);
  assert.equal((await Artifact.findById(task.id, OWNER)).get('context').pull_request.number, 1);

  // Retrying finds what's there: no second push or PR.
  const again = (await run('github.open_pr', { review_id: review.id })).data;
  assert.equal(again.cached, true);
  assert.equal(again.pull.number, 1);
  assert.equal(posts().length, 1);

  // A published workspace takes no more agent runs.
  await assert.rejects(run('harness.run', { task_id: task.id, workspace_id: w.id }), e => e.code === 'WORKSPACE_STATE');
});

test('refuses when the worktree moved on since the review, new files included', async () => {
  const { w, review } = await reviewed();
  fs.writeFileSync(path.join(w.context.path, 'sneaky.txt'), 'added after review\n');
  await assert.rejects(run('github.open_pr', { review_id: review.id }), e => e.code === 'REVIEW_STALE');
  assert.equal(git(BARE, 'for-each-ref', `refs/heads/${w.context.branch}`), '', 'nothing pushed');
  assert.equal((await wsState(w.id)).state, 'ready');
});

test('a PR opened by an earlier call whose answer was lost is found, not opened twice', async () => {
  const { w, review } = await reviewed();
  fs.writeFileSync(path.join(S, 'lost'), '1');
  const before = posts().length;
  const out = (await run('github.open_pr', { review_id: review.id })).data;
  assert.equal(posts().length, before + 1);
  assert.equal(out.pull.url, JSON.parse(fs.readFileSync(path.join(S, 'pulls.json'), 'utf8')).find(p => p.head.ref === w.context.branch).html_url);
});

test('owner only: never an agent, a cycle or a lower rank', async () => {
  const { review } = await reviewed();
  const agent = { ...OWNER, source: 'harness', delegation: { via: 'harness', task_id: task.id, run_key: 'k' } };
  await assert.rejects(run('github.open_pr', { review_id: review.id }, agent), e => e.code === 'OWNER_ONLY');
  await assert.rejects(run('github.open_pr', { review_id: review.id }, { ...OWNER, source: 'system.cycle' }), e => e.code === 'OWNER_ONLY');
  await assert.rejects(run('github.open_pr', { review_id: review.id }, { ...OWNER, rank: 10, role: 'USER' }), e => e.code === 'CAPABILITY_DENIED');
  await assert.rejects(run('github.open_pr', { review_id: task.id }), e => e.code === 'REVIEW_NOT_FOUND');
  const { _internals: { CAPABILITY_ACTIONS } } = require('../actions/HarnessActions');
  assert.ok(!Object.values(CAPABILITY_ACTIONS).flat().includes('github.open_pr'), 'no grant reaches it');
});

test('a push outage keeps the claim; the retry pushes the same commit', async () => {
  const { w, review } = await reviewed();
  const base = gh().pushBase;
  gh().pushBase = 'https://127.0.0.1:1/';
  try {
    await assert.rejects(run('github.open_pr', { review_id: review.id }), e => e.code === 'NETWORK_UNAVAILABLE' && e.category === 'network');
  } finally { gh().pushBase = base; }
  const held = await wsState(w.id);
  assert.equal(held.state, 'published');
  assert.equal(held.publication.state, 'committed');
  const out = (await run('github.open_pr', { review_id: review.id })).data;
  assert.equal(out.publication.commit, held.publication.commit);
  assert.equal(git(BARE, 'rev-parse', `refs/heads/${w.context.branch}`), held.publication.commit);
});

test('a push that fails for good undoes the claim, so the workspace is not stuck', async () => {
  const { w, review } = await reviewed();
  const base = gh().pushBase;
  gh().pushBase = `file://${TMP}/nowhere/`;
  try {
    await assert.rejects(run('github.open_pr', { review_id: review.id }), e => e.code === 'PUSH_FAILED');
  } finally { gh().pushBase = base; }
  const c = await wsState(w.id);
  assert.equal(c.state, 'ready');
  assert.equal(c.publication, null);
  assert.equal(c.last_publish_failure.code, 'PUSH_FAILED');
  assert.equal((await run('github.open_pr', { review_id: review.id })).data.publication.state, 'opened', 'it can try again');
});

test('a push reported failed that actually landed: the retry pushes the same commit, not a conflicting one', async () => {
  const { w, review } = await reviewed();
  const base = gh().pushBase;
  gh().pushBase = `file://${TMP}/nowhere/`;
  try {
    await assert.rejects(run('github.open_pr', { review_id: review.id }), e => e.code === 'PUSH_FAILED');
  } finally { gh().pushBase = base; }
  const abandoned = (await wsState(w.id)).last_publish_failure.commit;
  // The remote had taken the ref before the connection dropped.
  git(w.context.repo, 'push', '-q', `file://${BARE}`, `${abandoned}:refs/heads/${w.context.branch}`);
  await new Promise(r => setTimeout(r, 1100)); // a fresh commit would now get a different date
  const out = (await run('github.open_pr', { review_id: review.id, title: 'A different title' })).data;
  assert.equal(out.publication.commit, abandoned);
  assert.equal(out.publication.state, 'opened');
});

test('a failed PR create resumes from the pushed branch', async () => {
  const { w, review } = await reviewed();
  flag('post500');
  try {
    await assert.rejects(run('github.open_pr', { review_id: review.id }), e => e.code === 'PROVIDER_UNAVAILABLE');
  } finally { flag('post500', false); }
  assert.equal((await wsState(w.id)).publication.state, 'pushed');
  const out = (await run('github.open_pr', { review_id: review.id })).data;
  assert.equal(out.publication.state, 'opened');
  const mine = JSON.parse(fs.readFileSync(path.join(S, 'pulls.json'), 'utf8')).filter(p => p.head.ref === w.context.branch);
  assert.equal(mine.length, 1);
});

test('a closed PR for the branch is not the one asked for', async () => {
  const { w, review } = await reviewed();
  const file = path.join(S, 'pulls.json');
  const pulls = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify([...pulls, { number: 900, html_url: 'closed', state: 'closed', draft: true, head: { ref: w.context.branch } }]));
  const out = (await run('github.open_pr', { review_id: review.id })).data;
  assert.notEqual(out.pull.number, 900);
  assert.equal(out.pull.state, 'open');
});

test('a workspace publishes one review; a no-change review and a re-approved task are refused', async () => {
  const t = task;
  const w = (await run('workspace.provision', { task_id: t.id, attempt: ++attempt })).data.workspace;
  const first = await agentRun(t, w);
  const second = await agentRun(t, w);
  await run('github.open_pr', { review_id: second.id });
  await assert.rejects(run('github.open_pr', { review_id: first.id }), e => e.code === 'ALREADY_PUBLISHED');

  flag('noop');
  let empty;
  try { empty = await reviewed(); } finally { flag('noop', false); }
  await assert.rejects(run('github.open_pr', { review_id: empty.review.id }), e => e.code === 'NOTHING_TO_PUBLISH');
  assert.equal((await wsState(empty.w.id)).state, 'ready');

  const t2 = await newTask('Scope moves');
  const { review } = await reviewed(t2);
  await run('task.revise', { task_id: t2.id, changes: { constraints: { note: 'changed' } } });
  await run('task.approve', { task_id: t2.id });
  await assert.rejects(run('github.open_pr', { review_id: review.id }), e => e.code === 'TASK_SCOPE_CHANGED');
});

test('push failures: network and provider outages, auth, and a branch that holds other work', () => {
  const e = stderr => _pushError({ stderr });
  assert.equal(e("fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com").code, 'NETWORK_UNAVAILABLE');
  assert.equal(e("fatal: unable to access '…': Failed to connect to github.com port 443").category, 'network');
  assert.equal(e("fatal: unable to access '…': The requested URL returned error: 502").code, 'PROVIDER_UNAVAILABLE');
  assert.equal(e("fatal: unable to access '…': The requested URL returned error: 403").code, 'AUTH_FAILED');
  assert.equal(e(' ! [rejected]        abc -> ark/task-x (fetch first)').code, 'PR_BRANCH_CONFLICT');
  assert.equal(_pushError({ stderr: '', timed_out: true }).code, 'TIMEOUT');
});
