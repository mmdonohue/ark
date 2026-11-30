'use strict';

// #39-A: a network or provider outage is recorded as blocked, never as a
// failure, and never triggers failover or a driver cooldown.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { bootstrap, _reset } = require('../core/bootstrap');
const { dispatch } = require('../core/dispatch');
const Artifact = require('../domain/Artifact');
const HarnessAdapter = require('../adapters/harness');
const { classifyText, KINDS } = HarnessAdapter._internals;
const { outageOf } = require('../utils/outage');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-outage-test-'));
const OWNER = { ark_actor_id: 'owner', store_id: 1, rank: 100, role: 'ADMIN', source: 'cli' };
const run = (action, payload = {}, ctx = OWNER) => dispatch({ action, payload }, ctx);
const HOUR = 3600000;
const iso = ms => new Date(ms).toISOString();

// A fake claude-code CLI whose behavior is read from a file each run:
// 'network' | 'provider' | 'broken' | 'ok'.
const MODE = path.join(TMP, 'mode.txt');
const CLAUDE = path.join(TMP, 'claude');
const COPILOT_RAN = path.join(TMP, 'copilot-ran');
fs.writeFileSync(CLAUDE, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
const mode = require('fs').readFileSync(${JSON.stringify(MODE)}, 'utf8').trim();
const out = o => { console.log(JSON.stringify(o)); process.exit(o.is_error ? 1 : 0); };
process.stdin.resume(); process.stdin.on('end', () => {
  if (mode === 'network') out({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: TypeError: fetch failed (getaddrinfo ENOTFOUND api.anthropic.com)' });
  if (mode === 'provider') out({ type: 'result', subtype: 'success', is_error: true, api_error_status: 529, result: 'API Error: 529 Overloaded' });
  if (mode === 'hang') return setTimeout(() => {}, 60000);
  if (mode === 'broken') out({ type: 'result', subtype: 'success', is_error: true, result: 'The agent could not complete the task' });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'all good', total_cost_usd: 0, modelUsage: {} });
});
`, { mode: 0o755 });
const COPILOT = path.join(TMP, 'copilot');
fs.writeFileSync(COPILOT, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('copilot 1.0.106'); process.exit(0); }
require('fs').writeFileSync(${JSON.stringify(COPILOT_RAN)}, '1');
process.stdin.resume(); process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'assistant.message', data: { content: 'copilot report' } }));
  console.log(JSON.stringify({ type: 'result', exitCode: 0 }));
});
`, { mode: 0o755 });
const mode = m => { fs.writeFileSync(MODE, m); fs.rmSync(COPILOT_RAN, { force: true }); };
const DRIVERS = [{ name: 'claude', kind: 'claude-code', bin: CLAUDE }, { name: 'copilot', kind: 'copilot', bin: COPILOT }];

before(async () => {
  _reset();
  await bootstrap({ db: { driver: 'sqlite', path: path.join(TMP, 'v.sqlite') },
    harness: { drivers: DRIVERS, failover: true, allowed_roots: [TMP] } });
});
after(() => { _reset(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('classification: outages are told apart from real failures, without false positives', () => {
  for (const t of ['getaddrinfo ENOTFOUND api.github.com', 'TypeError: fetch failed', 'connect ECONNREFUSED 127.0.0.1:443',
    'socket hang up', 'The Internet connection appears to be offline.']) {
    assert.equal(classifyText(t, 1).code, 'NETWORK_UNAVAILABLE', t);
  }
  for (const t of ['HTTP 503 Service Unavailable', 'API Error: 529 Overloaded', 'error: 502 Bad Gateway', 'Internal server error']) {
    assert.equal(classifyText(t, 1).code, 'PROVIDER_UNAVAILABLE', t);
  }
  for (const t of ['test failed at line 500', 'expected 503 items, got 2', 'Error: cannot read property x']) {
    assert.equal(classifyText(t, 1).code, 'PROVIDER_ERROR', t);
  }
  assert.equal(classifyText('usage limit reached', 1).code, 'RATE_LIMITED');

  // The provider's own answer wins over a network word anywhere in the text,
  // and only the CLI's own error line can make it an outage, never the
  // agent's work further down.
  assert.equal(classifyText('401 unauthorized: token expired (then fetch failed on retry)', 1).code, 'AUTH_FAILED');
  assert.equal(classifyText('rate limit reached; ECONNRESET while retrying', 1).code, 'RATE_LIMITED');
  assert.equal(classifyText('Tests failed\n  Error: read ECONNRESET\n    at Socket.onread', 1).code, 'PROVIDER_ERROR');
  assert.equal(classifyText('The agent stopped\n> curl: (6) Could not resolve host: example.test', 1).code, 'PROVIDER_ERROR');
  assert.equal(classifyText('Build broke\nupstream returned status 503', 1).code, 'PROVIDER_ERROR');
  const quoted = KINDS['claude-code'].parse({ stdout: JSON.stringify({ is_error: true, result: 'Could not finish: npm test failed\nFetchError: fetch failed\n  at test/api.test.js:12' }), stderr: '', exitCode: 1 });
  assert.equal(quoted.code, 'PROVIDER_ERROR');
  const p = KINDS['claude-code'].parse({ stdout: JSON.stringify({ is_error: true, api_error_status: 503, result: 'unavailable' }), stderr: '', exitCode: 1 });
  assert.equal(p.code, 'PROVIDER_UNAVAILABLE');

  assert.equal(outageOf(Object.assign(new Error('fetch failed'), { code: 'ACTION_ERROR' })), null, 'a message alone is never an outage');
  assert.equal(outageOf({ code: 'NETWORK_UNAVAILABLE', message: 'x' }), 'network');
  assert.equal(outageOf({ code: 'PROVIDER_ERROR', message: 'fetch failed' }), null);
  assert.equal(outageOf({ category: 'provider', message: 'x' }), 'provider');
  assert.equal(outageOf(new Error('validation failed')), null);
});

test('adapter: a network outage does not fail over or cool the driver down; a provider outage fails over', async () => {
  const h = new HarnessAdapter({ drivers: DRIVERS, failover: true, allowed_roots: [TMP] });
  const req = { prompt: 'p', cwd: TMP, required_capabilities: ['repo.read'] };

  mode('network');
  const err = await h.run(req).then(() => null, e => e);
  assert.equal(err.code, 'NETWORK_UNAVAILABLE');
  assert.equal(err.category, 'network');
  assert.equal(err.attempts.length, 1, 'the next driver shares the same connection');
  assert.equal(fs.existsSync(COPILOT_RAN), false);
  const [claude] = await h.describe();
  assert.equal(claude.cooldown_until, null);
  assert.equal(claude.reach.last_outage_code, 'NETWORK_UNAVAILABLE');

  mode('provider');
  const ok = await h.run(req);
  assert.equal(ok.driver, 'copilot', 'another provider may be up');
  assert.deepEqual(ok.attempts.map(a => [a.driver, a.category || null]), [['claude', 'provider'], ['copilot', null]]);

  mode('ok');
  await h.run(req);
  const after = (await h.describe())[0].reach;
  assert.ok(after.last_ok_at >= after.last_outage_at, 'the driver got through again');
});

test('reachability: a timeout is neither "got through" nor an outage', async () => {
  const h = new HarnessAdapter({ drivers: [{ name: 'claude', kind: 'claude-code', bin: CLAUDE, limits: { timeout_ms: 300 } }], failover: false, allowed_roots: [TMP] });
  mode('hang');
  const err = await h.run({ prompt: 'p', cwd: TMP, required_capabilities: ['repo.read'] }).then(() => null, e => e);
  assert.equal(err.code, 'TIMEOUT');
  assert.equal((await h.describe())[0].reach, null, 'nothing proved the provider answered');

  mode('broken');
  await h.run({ prompt: 'p', cwd: TMP, required_capabilities: ['repo.read'] }).catch(() => {});
  assert.ok((await h.describe())[0].reach.last_ok_at, 'an error answer still proves it got through');
});

async function scheduledTask(title, drivers = ['claude', 'copilot']) {
  const task = (await run('task.propose', { title, description: 'check the store', required_capabilities: ['artifact.read'],
    execution_policy: { drivers } })).data.task;
  await run('task.approve', { task_id: task.id });
  const ev = (await run('event.create', { title, event_type: 'dev.check', timezone: 'UTC',
    schedule: { kind: 'every', every: '1h', start_at: iso(Date.now() - 2 * HOUR - 60000) },
    action_ref: { kind: 'task', id: task.id } })).data.event;
  const a = await Artifact.findById(ev.id, OWNER);
  await Artifact.db.from('artifacts').update({ context: { ...a.get('context'), active_since: iso(Date.now() - 2 * HOUR - 120000) } }).eq('id', ev.id);
  return { task, ev };
}
const occurrence = (r, id) => r.data.results.find(x => x.event_id === id);

test('cycle and task: an outage is blocked with its category; a real failure is still failed', async () => {
  mode('network');
  const { task, ev } = await scheduledTask('offline check');
  const r = occurrence(await run('system.cycle', { wait: true }), ev.id);
  assert.equal(r.outcome, 'blocked');
  assert.equal(r.error.category, 'network');
  assert.equal(r.error.code, 'NETWORK_UNAVAILABLE');
  const t = (await Artifact.findById(task.id, OWNER)).get('context');
  assert.equal(t.last_attempt.status, 'blocked');
  assert.equal(t.last_attempt.category, 'network');
  assert.equal(t.state, 'ready', 'the task stays approved');
  const hist = (await run('task.history', { task_id: task.id })).data;
  assert.equal(hist.summary.runs.blocked, 1);
  assert.equal(hist.summary.runs.failed, 0);

  // A real agent failure (one driver, so nothing to fail over to).
  mode('broken');
  const { ev: ev2 } = await scheduledTask('broken check', ['claude']);
  const r2 = occurrence(await run('system.cycle', { wait: true }), ev2.id);
  assert.equal(r2.outcome, 'failed', 'a real failure is not an outage');
  assert.equal(r2.error.category, undefined);
});

test('cycle: a real failure whose message merely sounds like an outage is still failed', async () => {
  const { ACTION_REGISTRY } = require('../core/dispatch');
  const { ev } = await scheduledTask('sounds like an outage');
  const real = ACTION_REGISTRY['harness.run'].handler;
  ACTION_REGISTRY['harness.run'].handler = async () => { throw new Error('step check failed: upstream returned status 500, unable to connect to fixture'); };
  try {
    const r = occurrence(await run('system.cycle', { wait: true }), ev.id);
    assert.equal(r.outcome, 'failed');
    assert.equal(r.error.category, undefined);
  } finally {
    ACTION_REGISTRY['harness.run'].handler = real;
  }
});

test('system.health: per-driver reachability and outage-blocked work, owner only', async () => {
  const h = (await run('system.health')).data;
  const claude = h.drivers.find(d => d.name === 'claude');
  assert.ok(claude.reach.last_outage_at);
  assert.ok(h.cycle.blocked_by_outage.network >= 1);
  assert.ok((h.cycle.tally.failed || 0) >= 1);
  assert.equal(h.cycle.last_outage.category, 'network');
  assert.equal(h.cycle.last_outage.code, 'NETWORK_UNAVAILABLE');
  await assert.rejects(run('system.health', {}, { ...OWNER, rank: 10, role: 'USER' }), e => e.code === 'CAPABILITY_DENIED');
});
