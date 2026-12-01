'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');
const Artifact = require('../domain/Artifact');
const SandboxAdapter = require('../adapters/sandbox');
const Packet = require('../core/Packet');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ark-sandbox-test-')));
const REPOS = path.join(TMP, 'repos');
const ROOT = path.join(TMP, 'workspaces');
const REPO = path.join(REPOS, 'repo');
const STATE = path.join(TMP, 'fake-container');
const BIN = path.join(TMP, 'container');
const DB = path.join(TMP, 'test.sqlite');
const IMAGE = `example/toolchain@sha256:${'b'.repeat(64)}`;
const SANDBOX = { runtime: 'apple-container', network: 'none', image: IMAGE, timeout_ms: 20000 };
const OWNER = { ark_actor_id: 'owner', store_id: 1, rank: 100, role: 'ADMIN', source: 'cli' };
const USER = { ...OWNER, rank: 10, role: 'USER' };
const OTHER = { ...OWNER, store_id: 2 };
const run = (action, payload = {}, ctx = OWNER) => dispatch({ action, payload }, ctx);
const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const calls = () => fs.readFileSync(path.join(STATE, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const sleep = ms => new Promise(r => setTimeout(r, ms));
let project, repo, sha;

// A fake `container` CLI. `image list --format json` lists the digests in
// images.txt, shaped like container 1.7.1's output; `run` logs its argv, then runs `sh -c <script>` with the
// --volume host path as cwd (standing in for /workspace); `kill <name>`
// kills that run.
function fakeContainer() {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(path.join(STATE, 'images.txt'), `${IMAGE}\n`);
  fs.writeFileSync(BIN, `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), { spawn } = require('child_process');
const S = ${JSON.stringify(STATE)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(S, 'calls.log'), JSON.stringify(args) + '\\n');
if (args[0] === 'image' && args[1] === 'list') {
  const refs = fs.readFileSync(path.join(S, 'images.txt'), 'utf8').split('\\n').filter(Boolean);
  process.stdout.write(JSON.stringify(refs.map(r => ({ configuration: { name: r.split('@')[0] + ':tag',
    descriptor: { digest: r.split('@')[1] } }, variants: [] }))));
  process.exit(0);
}
const pidFile = n => path.join(S, n + '.pid');
const alive = n => { try { process.kill(Number(fs.readFileSync(pidFile(n), 'utf8')), 0); return true; } catch { return false; } };
const notFound = n => { process.stderr.write('Error: notFound: "container with ID ' + n + ' not found"'); process.exit(1); };
if (args[0] === 'kill') {
  if (!alive(args[1])) notFound(args[1]);
  process.kill(Number(fs.readFileSync(pidFile(args[1]), 'utf8')), 'SIGKILL');
  process.exit(0);
}
if (args[0] === 'delete') process.exit(alive(args[2]) ? 1 : 0);
if (args[0] === 'inspect') {
  if (fs.existsSync(path.join(S, 'inspect-broken'))) { process.stderr.write('Error: XPC connection error'); process.exit(1); }
  if (!alive(args[1])) { process.stderr.write('Error: container not found: ' + args[1]); process.exit(1); }
  process.exit(0);
}
if (args[0] === 'run') {
  const name = args[args.indexOf('--name') + 1];
  const host = args[args.indexOf('--volume') + 1].split(':')[0];
  const at = args.findIndex(a => a.includes('@sha256:'));
  const [cmd, ...rest] = args.slice(at + 1);
  // boot-delay.txt: ms before the "container" exists, as while unpacking.
  const delay = fs.existsSync(path.join(S, 'boot-delay.txt')) ? Number(fs.readFileSync(path.join(S, 'boot-delay.txt'), 'utf8')) : 0;
  setTimeout(() => {
    const child = spawn(cmd, rest, { cwd: host, stdio: 'inherit' });
    fs.writeFileSync(pidFile(name), String(child.pid));
    fs.appendFileSync(path.join(S, 'started.log'), name + ' ' + child.pid + '\\n');
    child.on('close', (code, sig) => process.exit(sig ? 137 : code));
  }, delay);
  return;
}
process.exit(2);
`, { mode: 0o755 });
}

// A fake Copilot CLI (1.0.106 JSONL events). It reads the ark MCP config it
// was handed, calls the run's callback the way the shim would, and edits
// files in its cwd. copilot-mode.txt picks the behavior: normal | pointer
// (rewrites the worktree's .git file) | link (asks the sandbox to plant a
// link to a host file) | wait (holds the run for a moment).
const COPILOT = path.join(TMP, 'copilot');
function fakeCopilot() {
  fs.writeFileSync(COPILOT, `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const S = ${JSON.stringify(STATE)};
if (process.argv.includes('--version')) { console.log('copilot 1.0.106'); process.exit(0); }
fs.writeFileSync(path.join(S, 'copilot-args.json'), JSON.stringify(process.argv.slice(2)));
let input = ''; process.stdin.on('data', d => input += d); process.stdin.on('end', async () => {
  const mode = fs.existsSync(path.join(S, 'copilot-mode.txt')) ? fs.readFileSync(path.join(S, 'copilot-mode.txt'), 'utf8').trim() : 'normal';
  if (mode === 'offline') {
    console.log(JSON.stringify({ type: 'session.error', data: { message: 'TypeError: fetch failed (getaddrinfo ENOTFOUND api.githubcopilot.com)' } }));
    console.log(JSON.stringify({ type: 'result', exitCode: 1 }));
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(process.argv.find(a => a.startsWith('--additional-mcp-config=@')).slice('--additional-mcp-config=@'.length), 'utf8'));
  const env = cfg.mcpServers.ark.env;
  const workspace_id = /"workspace_id": "([^"]+)"/.exec(input)[1];
  const call = (action, payload) => fetch(env.ARK_CALLBACK_URL + '/dispatch', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.ARK_CALLBACK_TOKEN },
    body: JSON.stringify({ action, payload }) }).then(r => r.json());
  fs.writeFileSync('file.txt', 'changed by the agent\\n');
  let out;
  if (mode === 'link') out = await call('sandbox.exec', { workspace_id, argv: ['ln', '-s', '/etc/hosts', 'leak'] });
  else out = await call('sandbox.exec', { workspace_id, argv: ['sh', '-c', 'cat file.txt > seen.txt'] });
  if (mode === 'pointer') fs.writeFileSync('.git', 'gitdir: /tmp/elsewhere\\n');
  if (mode === 'evilgit') {
    fs.mkdirSync('evil/objects', { recursive: true }); fs.mkdirSync('evil/refs/heads', { recursive: true });
    fs.writeFileSync('evil/HEAD', 'ref: refs/heads/main\\n');
    fs.writeFileSync('evil/config', '[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = touch ' + path.join(S, 'pwned') + '\\n');
    fs.writeFileSync('.git', 'gitdir: evil\\n');
  }
  if (mode === 'wait') await new Promise(r => setTimeout(r, 1500));
  fs.writeFileSync(path.join(S, 'copilot-exec.json'), JSON.stringify(out));
  const ev = (type, data) => console.log(JSON.stringify({ type, data }));
  ev('session.tools_updated', { model: 'claude-sonnet-5.5' });
  ev('assistant.message', { content: 'Changed file.txt; sandbox exit ' + out.exit_code });
  console.log(JSON.stringify({ type: 'result', exitCode: 0, usage: { premiumRequests: 1 } }));
});
`, { mode: 0o755 });
}
const copilotMode = m => fs.writeFileSync(path.join(STATE, 'copilot-mode.txt'), m);

before(async () => {
  fs.mkdirSync(REPO, { recursive: true });
  fs.mkdirSync(ROOT, { mode: 0o755 });
  fakeContainer();
  fakeCopilot();
  git(REPO, 'init', '-q');
  fs.writeFileSync(path.join(REPO, 'file.txt'), 'original\n');
  git(REPO, 'add', 'file.txt');
  git(REPO, 'commit', '-qm', 'initial');
  sha = git(REPO, 'rev-parse', 'HEAD');
  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: DB },
    workspace: { root: ROOT, repository_roots: [REPOS] }, sandbox: { bin: BIN, reap_interval_ms: 50, reap_tries: 5 },
    harness: { drivers: [{ name: 'copilot', kind: 'copilot', bin: COPILOT }], allowed_roots: [TMP] } });
  project = (await run('ark.create', { title: 'Sandbox project' })).data.ark;
  repo = (await run('repository.add', { project_id: project.id, alias: 'site', path: REPO })).data.repository;
});

after(() => {
  _reset();
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function workspace(title, { sandbox = SANDBOX, caps = ['workspace.provision', 'repo.write'], drivers } = {}) {
  const t = (await run('task.propose', { project_id: project.id, title, description: 'Implement the approved change',
    inputs: { project_repositories: ['site'], workspace: { mode: 'implementation_worktree', repository_id: repo.id, alias: 'site', path: REPO, base_sha: sha } },
    required_capabilities: caps,
    ...(sandbox || drivers ? { execution_policy: { ...(sandbox ? { sandbox } : {}), ...(drivers ? { drivers } : {}) } } : {}) })).data.task;
  await run('task.approve', { task_id: t.id });
  const w = (await run('workspace.provision', { task_id: t.id, attempt: 1 })).data.workspace;
  return { t, w };
}
const exec = (w, argv, extra = {}, ctx = OWNER) => run('sandbox.exec', { workspace_id: w.id, argv, ...extra }, ctx);
const state = async id => (await Artifact.findById(id, OWNER)).get('context');

test('runs a command offline in the approved workspace with the isolation flags', async () => {
  const { t, w } = await workspace('happy path', { drivers: ['copilot'] });
  const out = (await exec(w, ['sh', '-c', 'echo built > out.txt; echo ok; echo warn >&2; exit 3'])).data;
  assert.equal(out.exit_code, 3);
  assert.equal(out.stdout, 'ok\n');
  assert.equal(out.stderr, 'warn\n');
  assert.equal(out.timed_out, false);
  assert.equal(fs.readFileSync(path.join(w.context.path, 'out.txt'), 'utf8'), 'built\n');

  const runArgs = calls().find(a => a[0] === 'run');
  const flag = f => runArgs[runArgs.indexOf(f) + 1];
  assert.equal(flag('--network'), 'none');
  assert.ok(runArgs.includes('--no-dns') && runArgs.includes('--read-only') && runArgs.includes('--rm'));
  assert.equal(flag('--cap-drop'), 'ALL');
  assert.equal(flag('--user'), '1000:1000');
  assert.equal(flag('--volume'), `${w.context.path}:/workspace`);
  assert.equal(flag('--workdir'), '/workspace');
  assert.equal(flag('--label'), `ark.workspace=${w.id}`);
  assert.deepEqual(runArgs.slice(runArgs.indexOf(IMAGE)), [IMAGE, 'sh', '-c', 'echo built > out.txt; echo ok; echo warn >&2; exit 3']);
  assert.ok(!runArgs.some(a => /^-e$|^--env|--publish|--ssh|--virtualization/.test(a)), 'no env, ports, ssh or nested virtualization');

  const c = await state(w.id);
  assert.equal(c.state, 'ready');
  assert.equal(c.exec, null);
  const { data: events } = await Artifact.db.from('artifact_events').select('event_type, payload').eq('artifact_id', w.id);
  const ev = events.find(e => e.event_type === 'workspace.exec');
  const p = typeof ev.payload === 'string' ? JSON.parse(ev.payload) : ev.payload;
  assert.equal(p.exit_code, 3);
  assert.equal(p.image, IMAGE);
  assert.match(p.stdout.sha256, /^[0-9a-f]{64}$/);
  assert.equal(p.stdout.text, undefined, 'output text is returned, not stored');

  // The task's own agent run may call it; another task's may not.
  const ok = await exec(w, ['true'], {}, { ...OWNER, source: 'harness', delegation: { via: 'harness', task_id: t.id, run_key: 'k' } });
  assert.equal(ok.data.exit_code, 0);
  await assert.rejects(exec(w, ['true'], {}, { ...OWNER, source: 'harness', delegation: { via: 'harness', task_id: 'other', run_key: 'k' } }),
    e => e.code === 'DELEGATION_DENIED');
});

test('refuses callers, arguments and policies outside the approval', async () => {
  const { w } = await workspace('refusals');
  await assert.rejects(exec(w, ['true'], {}, USER), e => e.code === 'CAPABILITY_DENIED');
  await assert.rejects(exec(w, ['true'], {}, OTHER), e => e.code === 'WORKSPACE_NOT_FOUND');
  await assert.rejects(exec(w, ['true'], {}, { ...OWNER, source: 'system.cycle' }), e => e.code === 'OWNER_ONLY');
  for (const argv of [[], 'true', [''], ['a\0b'], Array(65).fill('x'), [1]]) {
    await assert.rejects(exec(w, argv), e => e.code === 'BAD_ARGV');
  }
  for (const timeout_ms of [0, 20001, 1.5, '100']) {
    await assert.rejects(exec(w, ['true'], { timeout_ms }), e => e.code === 'POLICY_DENIED');
  }

  const { w: plain } = await workspace('no sandbox policy', { sandbox: null });
  await assert.rejects(exec(plain, ['true']), e => e.code === 'SANDBOX_NOT_APPROVED');

  // A scope edit that went around task.revise is caught on every exec.
  const { t, w: edited } = await workspace('scope edit');
  const saved = await Artifact.findById(t.id, OWNER);
  saved.assign({ context: { ...saved.get('context'), execution_policy: { sandbox: { ...SANDBOX, timeout_ms: 999999 } } } });
  await saved.save();
  await assert.rejects(exec(edited, ['true']), e => e.code === 'TASK_SCOPE_CHANGED');
});

test('fails closed on a missing image and never pulls', async () => {
  const { w } = await workspace('missing image');
  fs.writeFileSync(path.join(STATE, 'images.txt'), '');
  try {
    fs.writeFileSync(path.join(STATE, 'calls.log'), '');
    await assert.rejects(exec(w, ['true']), e => e.code === 'SANDBOX_IMAGE_MISSING' && e.status === 424);
    assert.deepEqual(calls(), [['image', 'list', '--format', 'json']], 'only the local list ran — no run, no pull');
    assert.equal((await state(w.id)).state, 'ready');
  } finally {
    fs.writeFileSync(path.join(STATE, 'images.txt'), `${IMAGE}\n`);
  }
});

test('a timeout stops the container by name', async () => {
  const { w } = await workspace('timeout');
  const started = Date.now();
  const out = (await exec(w, ['sleep', '30'], { timeout_ms: 300 })).data;
  assert.equal(out.timed_out, true);
  assert.notEqual(out.exit_code, 0);
  assert.ok(Date.now() - started < 10000);
  const runArgs = calls().filter(a => a[0] === 'run').pop();
  const name = runArgs[runArgs.indexOf('--name') + 1];
  assert.ok(calls().some(a => a[0] === 'kill' && a[1] === name));
  assert.ok(calls().some(a => a[0] === 'delete' && a[2] === name));
  assert.equal((await state(w.id)).state, 'ready');
});

test('a running command holds the workspace: busy, no cleanup, no recover, Lamb Mode cancels it', async () => {
  const { w } = await workspace('busy');
  const pending = exec(w, ['sleep', '30']);
  for (let i = 0; i < 100 && (await state(w.id)).state !== 'running'; i++) await sleep(20);
  const c = await state(w.id);
  assert.equal(c.state, 'running');
  assert.equal(c.exec.pid, process.pid);
  await sleep(200);

  await assert.rejects(exec(w, ['true']), e => e.code === 'SANDBOX_BUSY');
  await assert.rejects(run('workspace.cleanup', { workspace_id: w.id, confirm_no_pr_or_active_processes: true }), e => e.code === 'WORKSPACE_STATE');
  await assert.rejects(run('workspace.recover', { workspace_id: w.id }), e => e.code === 'WORKSPACE_BUSY');
  assert.equal((await run('vessel.mode')).data.running.sandbox, 1);

  const quiet = (await run('vessel.quiet', { cancel_running: true })).data;
  assert.equal(quiet.cancelled, 1);
  const out = (await pending).data;
  assert.equal(out.cancelled, true);
  assert.equal((await state(w.id)).state, 'ready');
  await assert.rejects(exec(w, ['true']), e => e.code === 'LAMB_MODE');
  await run('vessel.resume');
  assert.equal((await exec(w, ['true'])).data.exit_code, 0);
});

test('recover clears a claim whose process is gone', async () => {
  const { w } = await workspace('stale claim');
  const a = await Artifact.findById(w.id, { ...OWNER, action: 'sandbox.exec' });
  a.assign({ context: { ...a.get('context'), state: 'running', exec: { host: os.hostname(), pid: 2147483646, started_at: 'x', argv: ['x'] } } });
  await a.save();
  await assert.rejects(exec(w, ['true']), e => e.code === 'SANDBOX_BUSY');
  const r = (await run('workspace.recover', { workspace_id: w.id })).data.workspace.context;
  assert.equal(r.state, 'ready');
  assert.equal(r.exec, null);

  const b = await Artifact.findById(w.id, { ...OWNER, action: 'sandbox.exec' });
  b.assign({ context: { ...b.get('context'), state: 'running', exec: { host: 'elsewhere', pid: 1, started_at: 'x', argv: ['x'] } } });
  await b.save();
  await assert.rejects(run('workspace.recover', { workspace_id: w.id }), e => e.code === 'WORKSPACE_BUSY');
});

test('a kill that lands before the container exists still stops it', async () => {
  const { w } = await workspace('early kill');
  fs.writeFileSync(path.join(STATE, 'boot-delay.txt'), '600');
  try {
    const out = (await exec(w, ['sleep', '30'], { timeout_ms: 100 })).data;
    assert.equal(out.timed_out, true);
    assert.equal(out.container_removed, true);
    const [, pid] = fs.readFileSync(path.join(STATE, 'started.log'), 'utf8').trim().split('\n').pop().split(' ');
    assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' }, 'the late-starting container was killed');
    assert.equal((await state(w.id)).state, 'ready');
  } finally {
    fs.rmSync(path.join(STATE, 'boot-delay.txt'), { force: true });
  }
});

test('an unconfirmed removal is reported with the container name', async () => {
  const { w } = await workspace('unconfirmed');
  fs.writeFileSync(path.join(STATE, 'inspect-broken'), '');
  try {
    const out = (await exec(w, ['sleep', '30'], { timeout_ms: 100 })).data;
    assert.equal(out.container_removed, false);
    assert.match(out.container, /^ark-/);
    const { data: events } = await Artifact.db.from('artifact_events').select('event_type, payload').eq('artifact_id', w.id);
    const p = events.map(e => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload)).find(x => x.container_removed === false);
    assert.equal(p.container, out.container);
  } finally {
    fs.rmSync(path.join(STATE, 'inspect-broken'), { force: true });
  }
});

test('a failed claim release keeps the result and the audit event, and recover clears it', async () => {
  const { w } = await workspace('release fails');
  const Sandbox = require('../actions/SandboxActions');
  Sandbox._internals.setReleaseTries(1);
  const lock = path.join(w.context.common, 'ark-workspace.lock');
  try {
    const pending = exec(w, ['sh', '-c', 'sleep 0.3; echo done']);
    for (let i = 0; i < 100 && (await state(w.id)).state !== 'running'; i++) await sleep(20);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ host: os.hostname(), pid: process.pid }));
    const out = (await pending).data;
    assert.equal(out.exit_code, 0);
    assert.equal(out.stdout, 'done\n');
    assert.equal(out.claim_released, false);
    const { data: events } = await Artifact.db.from('artifact_events').select('event_type, payload').eq('artifact_id', w.id);
    const p = events.filter(e => e.event_type === 'workspace.exec').map(e => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload)).pop();
    assert.equal(p.claim_released, false);
    assert.equal(p.exit_code, 0);
    assert.equal((await state(w.id)).state, 'running');
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
    Sandbox._internals.setReleaseTries(50);
  }
  // Same pid, but no command is live in this process, so recover may clear it.
  const r = (await run('workspace.recover', { workspace_id: w.id })).data.workspace.context;
  assert.equal(r.state, 'ready');
  assert.equal(r.exec, null);
});

// ── Writable agent runs ──────────────────────────────────────────────────────

const agent = (t, w, extra = {}, ctx = OWNER) => run('harness.run', { task_id: t.id, workspace_id: w.id, ...extra }, ctx);
const execEvents = async id => (await Artifact.db.from('artifact_events').select('event_type, payload').eq('artifact_id', id)).data
  .filter(e => e.event_type === 'workspace.exec').map(e => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload));

test('a writable run edits the worktree, runs commands only through sandbox.exec, and reports the change', async () => {
  copilotMode('normal');
  const { t, w } = await workspace('agent run', { drivers: ['copilot'] });
  const out = (await agent(t, w)).data;
  const meta = out.review.metadata;
  assert.equal(meta.mode, 'implementation');
  assert.deepEqual(out.workspace.tampered, []);
  assert.deepEqual([...out.workspace.changed_paths].sort(), ['file.txt', 'seen.txt']);
  assert.match(out.workspace.diff_hash, /^[0-9a-f]{64}$/);
  assert.equal(out.workspace.head, sha, 'nothing committed');
  assert.equal(fs.readFileSync(path.join(w.context.path, 'seen.txt'), 'utf8'), 'changed by the agent\n', 'the sandbox saw the agent\'s edit');
  assert.deepEqual(meta.ark_calls.map(c => [c.action, c.ok]), [['sandbox.exec', true]]);
  assert.equal((await execEvents(w.id)).pop().delegation.task_id, t.id);

  const args = JSON.parse(fs.readFileSync(path.join(STATE, 'copilot-args.json'), 'utf8'));
  assert.equal(args.find(a => a.startsWith('--available-tools=')), '--available-tools=view,grep,glob,edit,create,apply_patch,ark-ark_dispatch');
  for (const a of [`--allow-tool=write(${path.join(w.context.path, '**')})`, '--deny-tool=write(.git)', '--deny-tool=shell', '--deny-tool=url', '--disallow-temp-dir']) {
    assert.ok(args.includes(a), a);
  }
  assert.ok(!args.includes('--deny-tool=write'), 'writes are scoped, not denied');

  const c = await state(w.id);
  assert.equal(c.state, 'ready');
  assert.equal(c.agent_run, null);
  // The edits stay for the owner; a second run continues in the same tree.
  assert.equal((await agent(t, w)).data.workspace.tampered.length, 0);
});

test('writable runs: owner only, own workspace, approved drivers', async () => {
  copilotMode('normal');
  const { t, w } = await workspace('agent refusals', { drivers: ['copilot'] });
  const { w: other } = await workspace('another task', { drivers: ['copilot'] });
  await assert.rejects(agent(t, other), e => e.code === 'WORKSPACE_MISMATCH');
  await assert.rejects(agent(t, w, {}, { ...OWNER, source: 'harness', delegation: { via: 'harness', task_id: t.id } }), e => e.code === 'OWNER_ONLY');
  await assert.rejects(agent(t, w, {}, { ...OWNER, source: 'system.cycle' }), e => e.code === 'OWNER_ONLY');
  await assert.rejects(agent(t, w, { driver: 'claude' }), e => e.code === 'POLICY_DENIED');
  await assert.rejects(run('harness.watch', { task_id: t.id }), e => e.code === 'SANDBOX_NOT_EXECUTABLE');
});

test('a run that rewrites the .git pointer is flagged and its workspace preserved', async () => {
  copilotMode('pointer');
  const { t, w } = await workspace('pointer tamper', { drivers: ['copilot'] });
  const out = (await agent(t, w)).data;
  assert.ok(out.workspace.tampered.includes('git_pointer_changed'), JSON.stringify(out.workspace.tampered));
  assert.match(out.review.summary, /integrity failed/);
  const c = await state(w.id);
  assert.equal(c.state, 'preserved');
  assert.equal(c.agent_run, null);
  await assert.rejects(exec(w, ['true']), e => e.code === 'WORKSPACE_STATE');
});

test('a link a sandboxed command plants out of the workspace is removed before the agent can follow it', async () => {
  copilotMode('link');
  const { t, w } = await workspace('planted link', { drivers: ['copilot'] });
  const out = (await agent(t, w)).data;
  const seen = JSON.parse(fs.readFileSync(path.join(STATE, 'copilot-exec.json'), 'utf8'));
  assert.deepEqual(seen.removed_links, [{ path: 'leak', target: '/etc/hosts' }]);
  assert.equal(fs.lstatSync(path.join(w.context.path, 'leak'), { throwIfNoEntry: false }), undefined);
  assert.deepEqual(out.workspace.tampered, []);
  assert.deepEqual((await execEvents(w.id)).pop().removed_links, [{ path: 'leak', target: '/etc/hosts' }]);

  // A link already there when a run starts refuses the run; nothing is deleted.
  fs.symlinkSync('/etc/hosts', path.join(w.context.path, 'preexisting'));
  await assert.rejects(agent(t, w), e => e.code === 'WORKSPACE_LINK_ESCAPE');
  assert.ok(fs.lstatSync(path.join(w.context.path, 'preexisting')).isSymbolicLink());
});

test('an agent run holds its workspace: no second run, no cleanup, recover only once it is gone', async () => {
  copilotMode('wait');
  const { t, w } = await workspace('held', { drivers: ['copilot'] });
  const pending = agent(t, w);
  for (let i = 0; i < 100 && !(await state(w.id)).agent_run; i++) await sleep(20);
  assert.equal((await state(w.id)).agent_run.pid, process.pid);
  await assert.rejects(agent(t, w), e => e.code === 'WORKSPACE_BUSY');
  await assert.rejects(run('workspace.cleanup', { workspace_id: w.id, confirm_no_pr_or_active_processes: true }), e => e.code === 'WORKSPACE_BUSY');
  await assert.rejects(run('workspace.recover', { workspace_id: w.id }), e => e.code === 'WORKSPACE_BUSY');
  await pending;
  assert.equal((await state(w.id)).agent_run, null);

  // A claim left by a process that died is cleared by recover.
  const a = await Artifact.findById(w.id, { ...OWNER, action: 'sandbox.exec' });
  a.assign({ context: { ...a.get('context'), agent_run: { host: os.hostname(), pid: 2147483646, run_key: 'gone', started_at: 'x' } } });
  await a.save();
  await assert.rejects(agent(t, w), e => e.code === 'WORKSPACE_BUSY');
  assert.equal((await run('workspace.recover', { workspace_id: w.id })).data.workspace.context.agent_run, null);
});

test('a .git pointer to an agent-written gitdir never gets host git to run its config', async () => {
  const PWNED = path.join(STATE, 'pwned');
  fs.rmSync(PWNED, { force: true });
  copilotMode('evilgit');
  const { t, w } = await workspace('evil gitdir', { drivers: ['copilot'] });
  const out = (await agent(t, w)).data;
  assert.ok(out.workspace.tampered.includes('git_pointer_changed'));
  assert.equal((await state(w.id)).state, 'preserved');
  for (const [action, payload] of [['workspace.status', {}], ['workspace.recover', {}],
    ['workspace.cleanup', { confirm_no_pr_or_active_processes: true }]]) {
    await assert.rejects(run(action, { workspace_id: w.id, ...payload }), e => e.code === 'WORKSPACE_MISMATCH' || e.code === 'WORKSPACE_STATE', action);
  }
  assert.equal(fs.existsSync(PWNED), false, 'no host git ran in the worktree');

  // The same pointer planted by a sandboxed command (between commands) is
  // refused before sandbox.exec runs any git.
  const { w: w2 } = await workspace('evil gitdir via exec');
  fs.cpSync(path.join(w.context.path, 'evil'), path.join(w2.context.path, 'evil'), { recursive: true });
  fs.writeFileSync(path.join(w2.context.path, '.git'), 'gitdir: evil\n');
  await assert.rejects(exec(w2, ['true']), e => e.code === 'WORKSPACE_MISMATCH');
  assert.equal(fs.existsSync(PWNED), false);

  // And the payload is live: plain host git in that worktree runs it.
  try { execFileSync('git', ['-C', w2.context.path, 'status'], { stdio: 'pipe' }); } catch { /* exit status is irrelevant */ }
  assert.equal(fs.existsSync(PWNED), true, 'the test payload works, so the refusals above are what stopped it');
});

test('links are scrubbed even when the command fails or is cancelled', async () => {
  const { w } = await workspace('scrub on cancel');
  const pending = exec(w, ['sh', '-c', 'ln -s /etc/hosts leak; sleep 30']);
  for (let i = 0; i < 100 && !fs.lstatSync(path.join(w.context.path, 'leak'), { throwIfNoEntry: false }); i++) await sleep(20);
  await run('vessel.quiet', { cancel_running: true });
  const out = (await pending).data;
  await run('vessel.resume');
  assert.equal(out.cancelled, true);
  assert.deepEqual(out.removed_links, [{ path: 'leak', target: '/etc/hosts' }]);
  assert.equal(fs.lstatSync(path.join(w.context.path, 'leak'), { throwIfNoEntry: false }), undefined);

  // A command that leaves a link and then fails in the runtime.
  const svc = Packet.service('sandbox');
  const orig = svc.exec;
  svc.exec = async o => { fs.symlinkSync('/etc/hosts', path.join(o.workspace, 'leak2')); throw new SandboxAdapter.SandboxError('SANDBOX_UNAVAILABLE', 'runtime failed mid-run'); };
  try {
    await assert.rejects(exec(w, ['true']), e => e.code === 'SANDBOX_UNAVAILABLE');
  } finally {
    svc.exec = orig;
  }
  assert.equal(fs.lstatSync(path.join(w.context.path, 'leak2'), { throwIfNoEntry: false }), undefined);
  const { data: events } = await Artifact.db.from('artifact_events').select('event_type, payload').eq('artifact_id', w.id);
  const failed = events.filter(e => e.event_type === 'workspace.exec_failed').map(e => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload)).pop();
  assert.deepEqual(failed.removed_links, [{ path: 'leak2', target: '/etc/hosts' }]);
  assert.equal((await state(w.id)).state, 'ready');
});

test('a writable run that cannot reach its provider is blocked, not failed, and releases its workspace', async () => {
  copilotMode('offline');
  const { t, w } = await workspace('offline agent', { drivers: ['copilot'] });
  await assert.rejects(agent(t, w), e => e.code === 'NETWORK_UNAVAILABLE' && e.category === 'network');
  const la = (await Artifact.findById(t.id, OWNER)).get('context').last_attempt;
  assert.equal(la.status, 'blocked');
  assert.equal(la.category, 'network');
  const c = await state(w.id);
  assert.equal(c.agent_run, null);
  assert.equal(c.state, 'ready');
  copilotMode('normal');
});

test('the adapter refuses mount paths that would change the volume spec', async () => {
  const s = new SandboxAdapter({ bin: BIN });
  for (const workspace of ['relative/path', '/a:b', '/a,b']) {
    await assert.rejects(s.exec({ image: IMAGE, workspace, workspace_id: 'w', argv: ['true'], timeout_ms: 1000 }), e => e.code === 'SANDBOX_BAD_MOUNT');
  }
});
