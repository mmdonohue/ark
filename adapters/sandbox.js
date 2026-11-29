'use strict';

// SandboxAdapter — Manifest service 'sandbox'. Runs one command in a
// throwaway Apple Container with the workspace mounted and no network.
// ARK owns the decision (sandbox.exec checks the approved task, workspace
// and policy); this file only turns an already-approved request into a
// `container run` and reports what happened.
//
// What the guest gets: the worktree at /workspace (read-write), a tmpfs
// /tmp, a read-only root filesystem, no network or DNS, no Linux
// capabilities, an unprivileged user, no host environment. Git metadata
// lives outside the worktree (a worktree's .git is a pointer file), so the
// guest can edit files but cannot commit, fetch or push.
//
// The image is run by its pinned digest only, and only if it is already on
// this machine: its digest must appear in `container image list`, else the
// run is refused. Nothing here pulls; a missing image is the owner's to load.
//
// Config: config.sandbox from the host.
//   { "bin": "/usr/local/bin/container", "user": "1000:1000",
//     "cpus": 2, "memory": "2G", "output_cap": 65536 }

const crypto = require('crypto');
const { spawn } = require('child_process');

// Per stream. Small enough that both streams fit through the harness
// callback's 200 KiB result cap intact.
const OUTPUT_CAP = 64 * 1024;
const KILL_GRACE_MS = 5000;
const ENV_ALLOWLIST = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR'];
const GUEST_ROOT = '/workspace';

class SandboxError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    Object.assign(this, { code, ...extra });
  }
}

function _env() {
  return ENV_ALLOWLIST.reduce((o, k) => (process.env[k] ? { ...o, [k]: process.env[k] } : o), {});
}

// Keeps the last cap bytes of a stream (a failing test's summary is at the
// end); the rest is counted, not kept.
function _collector(cap) {
  let chunks = [];
  let kept = 0, total = 0;
  return {
    push(b) {
      total += b.length;
      chunks.push(b);
      kept += b.length;
      if (kept > 2 * cap) { const buf = Buffer.concat(chunks).subarray(-cap); chunks = [buf]; kept = buf.length; }
    },
    done() {
      const buf = Buffer.concat(chunks).subarray(-cap);
      return { text: buf.toString('utf8'), bytes: total, truncated: total > buf.length };
    },
  };
}

class SandboxAdapter {
  constructor(config = {}) {
    this.bin = config.bin || 'container';
    this.user = config.user || '1000:1000';
    this.cpus = config.cpus || 2;
    this.memory = config.memory || '2G';
    this.outputCap = config.output_cap || OUTPUT_CAP;
  }

  _cli(args, { timeout = 30000, maxOut = 65536 } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.bin, args, { env: _env(), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
      child.stdout.on('data', d => { if (out.length < maxOut) out += d; });
      child.stderr.on('data', d => { if (err.length < 65536) err += d; });
      child.on('error', e => { clearTimeout(timer); reject(new SandboxError('SANDBOX_UNAVAILABLE', `container CLI not runnable: ${e.message}`)); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
    });
  }

  // Present = some local image's index or platform manifest has the pinned
  // digest. `container image inspect` (1.7.1) doesn't resolve name@digest
  // even for a local image, so match on the list's digests instead.
  async imagePresent(image) {
    const digest = image.slice(image.indexOf('@') + 1);
    const r = await this._cli(['image', 'list', '--format', 'json'], { maxOut: 64 * 1024 * 1024 });
    if (r.code !== 0) {
      throw new SandboxError('SANDBOX_UNAVAILABLE', /XPC|apiserver|system start/i.test(r.err)
        ? 'The container service is not running (container system start)'
        : `container image list failed: ${r.err.trim().slice(0, 200)}`);
    }
    let images;
    try { images = JSON.parse(r.out); } catch { throw new SandboxError('SANDBOX_UNAVAILABLE', 'container image list returned unreadable output'); }
    if (!Array.isArray(images)) throw new SandboxError('SANDBOX_UNAVAILABLE', 'container image list returned unreadable output');
    return images.some(i => i?.configuration?.descriptor?.digest === digest
      || (i?.variants || []).some(v => v?.descriptor?.digest === digest));
  }

  // The full `container run` argv. Exported for tests: the flags are the
  // isolation, so they are asserted, not assumed.
  runArgs({ name, image, workspace, argv, workspace_id }) {
    return [
      'run', '--rm', '--name', name,
      '--label', `ark.workspace=${workspace_id}`,
      '--network', 'none', '--no-dns',
      '--cap-drop', 'ALL', '--read-only', '--tmpfs', '/tmp',
      '--user', this.user, '--init',
      '--cpus', String(this.cpus), '--memory', this.memory,
      '--volume', `${workspace}:${GUEST_ROOT}`, '--workdir', GUEST_ROOT,
      image, ...argv,
    ];
  }

  // { image, workspace, workspace_id, argv, timeout_ms, signal? } → { exit_code,
  // signal, timed_out, cancelled, duration_ms, stdout, stderr }.
  // Timeout and cancel stop the container by name — killing only the CLI
  // client would leave the VM running.
  async exec({ image, workspace, workspace_id, argv, timeout_ms, signal }) {
    if (signal?.aborted) throw new SandboxError('CANCELLED', 'cancelled before start');
    // --volume is host:guest; a colon or comma in the host path would change
    // what gets mounted.
    if (!require('path').isAbsolute(workspace) || /[:,\n]/.test(workspace)) {
      throw new SandboxError('SANDBOX_BAD_MOUNT', 'Workspace path cannot be mounted safely (must be absolute, without : or ,)');
    }
    if (!(await this.imagePresent(image))) {
      throw new SandboxError('SANDBOX_IMAGE_MISSING', `Image ${image} is not on this machine; load it first — ARK never pulls`);
    }
    const name = `ark-${crypto.randomUUID()}`;
    const started = Date.now();
    const out = _collector(this.outputCap);
    const err = _collector(this.outputCap);
    const child = spawn(this.bin, this.runArgs({ name, image, workspace, argv, workspace_id }),
      { env: _env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false, cancelled = false, stopping = null;
    const stop = () => {
      if (stopping) return stopping;
      stopping = this._cli(['kill', name]).catch(() => null)
        .then(() => this._cli(['delete', '--force', name]).catch(() => null));
      setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
      return stopping;
    };
    const onAbort = () => { cancelled = true; stop(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout_ms);
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    try {
      const { code, signal } = await new Promise((resolve, reject) => {
        child.on('error', e => reject(new SandboxError('SANDBOX_UNAVAILABLE', `container CLI not runnable: ${e.message}`)));
        child.on('close', (c, s) => resolve({ code: c, signal: s }));
      });
      if (stopping) await stopping;
      return { exit_code: code, signal: signal || null, timed_out: timedOut, cancelled,
        duration_ms: Date.now() - started, stdout: out.done(), stderr: err.done() };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

module.exports = SandboxAdapter;
module.exports.SandboxError = SandboxError;
module.exports.GUEST_ROOT = GUEST_ROOT;
