'use strict';

// sandbox.exec — run one command against an approved implementation
// workspace, inside the network-none container its task's approval pinned.
//
// The agent's model and loop stay on the host (the harness drivers); this is
// the only way anything it decides gets executed. Every call re-proves what
// workspace.provision proved — the task is still owner-approved, its scope,
// intent and repository location unchanged — then checks the sandbox policy
// that approval pinned. Run-time arguments can only narrow it (a shorter
// timeout), never widen it.
//
// Callers: the foreground owner, or an agent run delegated for the same task
// (harness callback, delegation.task_id = the workspace's task).
//
// While a command runs the workspace is durably 'running', with the host and
// pid that own it: workspace.cleanup refuses it, a second exec is refused,
// and workspace.recover refuses while that pid is alive — so a crash leaves
// a recoverable record, not a workspace someone can delete mid-run.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Packet = require('../core/Packet');
const vesselMode = require('../utils/vesselMode');
const worktree = require('../utils/worktree');
const { SandboxError } = require('../adapters/sandbox');
const W = require('./WorkspaceActions')._internals;

const MAX_ARGS = 64;
const MAX_ARG_LEN = 4096;
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// AbortControllers of execs this process started, by store — for Lamb Mode's
// cancel_running.
const live = new Map();
const liveIds = new Set();
const _store = id => String(id ?? '');
let RELEASE_TRIES = 50;

function _caller(ctx, taskId) {
  if (!ctx.store_id) throw fail('OWNER_ONLY', 'sandbox.exec requires an identified vessel', 403);
  const d = ctx.delegation;
  if (d) {
    if (d.via !== 'harness' || d.task_id !== taskId) {
      throw fail('DELEGATION_DENIED', 'An agent may only run commands in its own task\'s workspace', 403);
    }
    return;
  }
  if (!vesselMode.isForegroundOwner(ctx)) throw fail('OWNER_ONLY', 'sandbox.exec requires the foreground owner or the task\'s own agent run', 403);
}

function _argv(argv) {
  if (!Array.isArray(argv) || !argv.length || argv.length > MAX_ARGS
      || argv.some(a => typeof a !== 'string' || !a.length || a.length > MAX_ARG_LEN || a.includes('\0'))) {
    throw fail('BAD_ARGV', `argv must be 1–${MAX_ARGS} non-empty strings of at most ${MAX_ARG_LEN} characters`, 400);
  }
  return argv;
}

// Back to 'ready', only if the record still carries this exec's claim. The
// repository lock may be busy with another workspace's provision/cleanup for
// a moment, so retry briefly; past that, the claim stays and
// workspace.recover clears it.
async function _release(ctx, id, common, claim, preserve = false) {
  for (let i = 1; ; i++) {
    try {
      return await worktree.withRepoLock(common, async () => {
        const fresh = await W.load(ctx, id);
        const cur = fresh.get('context');
        if (cur.state === 'running' && cur.exec?.pid === claim.pid && cur.exec?.started_at === claim.started_at) {
          await W.save(fresh, { state: preserve ? 'preserved' : 'ready', exec: null });
        }
      });
    } catch (err) {
      if (err.code !== 'WORKSPACE_LOCKED' || i >= RELEASE_TRIES) throw err;
      await new Promise(r => setTimeout(r, 100));
    }
  }
}

function _scrubLinks(root) {
  const links = worktree.escapingLinks(root);
  for (const l of links) fs.unlinkSync(path.join(root, l.path));
  return links;
}

async function exec(ctx, payload, packet) {
  const argv = _argv(payload.argv);
  const a = await W.load(ctx, payload.workspace_id);
  const c = a.get('context');
  _caller(ctx, c.task_id);
  W.checkedLocation(c, a.id);

  const { effective } = await W.approved(ctx, c.task_id);
  const policy = effective.execution_policy?.sandbox;
  if (!policy || !effective.required_capabilities?.includes('repo.write')) {
    throw fail('SANDBOX_NOT_APPROVED', 'The workspace\'s task has no approved sandbox policy with repo.write', 403);
  }
  if (c.scope_hash !== effective.approved.scope_hash) throw fail('TASK_SCOPE_CHANGED', 'The task was re-approved after this workspace was provisioned; provision a new attempt');
  let timeout = policy.timeout_ms;
  if (payload.timeout_ms != null) {
    if (!Number.isInteger(payload.timeout_ms) || payload.timeout_ms < 1 || payload.timeout_ms > policy.timeout_ms) {
      throw fail('POLICY_DENIED', `timeout_ms must be an integer from 1 to the approved ${policy.timeout_ms}`, 403);
    }
    timeout = payload.timeout_ms;
  }

  const sandbox = Packet.service('sandbox');
  const claim = { host: os.hostname(), pid: process.pid, started_at: new Date().toISOString(), argv };
  await worktree.withRepoLock(c.common, async () => {
    const fresh = await W.load(ctx, a.id);
    const cur = fresh.get('context');
    if (cur.state === 'running') throw fail('SANDBOX_BUSY', 'A command is already running in this workspace');
    if (cur.state !== 'ready') throw fail('WORKSPACE_STATE', `Workspace is ${cur.state}; only a ready workspace can run commands`);
    if (!worktree.inspect(cur).exists) throw fail('WORKSPACE_MISMATCH', 'The recorded worktree is missing; recover it first');
    await W.save(fresh, { state: 'running', exec: claim });
  });

  const ac = new AbortController();
  const key = _store(ctx.store_id);
  if (!live.has(key)) live.set(key, new Set());
  live.get(key).add(ac);
  liveIds.add(a.id);
  let result, error, releaseError = null, removedLinks = [];
  try {
    result = await sandbox.exec({ image: policy.image, workspace: c.path, workspace_id: a.id, argv, timeout_ms: timeout, signal: ac.signal });
  } catch (err) {
    error = err;
  } finally {
    live.get(key).delete(ac);
    // Before anything else can read the tree, and whatever happened to the
    // command (it may have run partly before a failure or a cancel): remove
    // links pointing outside the workspace, so the host-side agent's file
    // tools can't follow them to host files. If that fails, the workspace is
    // preserved, so nothing reads it until the owner looks.
    try { removedLinks = _scrubLinks(c.path); } catch (err) { removedLinks = { error: err.message }; }
    liveIds.delete(a.id);
    // The command already ran: a failed release must not swallow its result
    // or its audit event. The claim stays; workspace.recover clears it (this
    // process no longer counts it as live).
    try { await _release(ctx, a.id, c.common, claim, !!removedLinks.error); } catch (err) { releaseError = err; }
  }

  const released = releaseError ? { claim_released: false, release_error: releaseError.message } : { claim_released: true };
  const removal = result && 'container_removed' in result ? { container_removed: result.container_removed, ...(result.container ? { container: result.container } : {}) } : {};
  const links = removedLinks.length || removedLinks.error ? { removed_links: removedLinks } : {};
  if (result) result.removed_links = removedLinks;
  const detail = error
    ? { argv, code: error.code || 'ERROR', message: error.message, ...links, ...released }
    : { argv, exit_code: result.exit_code, signal: result.signal, timed_out: result.timed_out, cancelled: result.cancelled,
        duration_ms: result.duration_ms, image: policy.image,
        stdout: { bytes: result.stdout.bytes, truncated: result.stdout.truncated, sha256: sha(result.stdout.text) },
        stderr: { bytes: result.stderr.bytes, truncated: result.stderr.truncated, sha256: sha(result.stderr.text) },
        ...removal, ...links, ...released,
        ...(ctx.delegation ? { delegation: ctx.delegation } : {}) };
  await W.event(ctx, a, error ? 'exec_failed' : 'exec', detail);
  if (releaseError) packet.log.push(`sandbox.exec → ${a.id}: claim not released (${releaseError.message}); run workspace.recover`);
  if (removal.container_removed === false) packet.log.push(`sandbox.exec → ${a.id}: container ${removal.container} not confirmed removed`);
  if (error) {
    if (error instanceof SandboxError) throw fail(error.code, error.message, error.code === 'SANDBOX_IMAGE_MISSING' ? 424 : 503);
    throw error;
  }
  packet.log.push(`sandbox.exec → ${a.id}: ${argv[0]} exit ${result.exit_code}${result.timed_out ? ' (timed out)' : ''}`);
  return { data: { workspace_id: a.id, ...result, stdout: result.stdout.text, stderr: result.stderr.text,
    stdout_truncated: result.stdout.truncated, stderr_truncated: result.stderr.truncated, ...released } };
}

// Whether this process is running a command in the workspace right now.
// workspace.recover uses it for a claim that carries this process's pid.
function isLive(workspaceId) {
  return liveIds.has(workspaceId);
}

function running(store_id) {
  return live.get(_store(store_id))?.size || 0;
}

function cancelAll(store_id) {
  const set = live.get(_store(store_id));
  if (!set) return 0;
  for (const ac of set) ac.abort();
  return set.size;
}

module.exports = { exec, running, cancelAll, isLive, _internals: { setReleaseTries: n => { RELEASE_TRIES = n; } } };
