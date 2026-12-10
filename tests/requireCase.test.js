'use strict';

// Every relative require() names a file that exists, with the exact letter
// case it has on disk. macOS resolves a wrong case anyway; Linux (CI, a
// server, a vessel's host) does not, so a mismatch only shows up there, at
// the moment that code runs. The lookup walks directory listings itself
// (never fs.existsSync, which follows the filesystem's own case rules), so
// the check reports the same thing on either kind of filesystem.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Finds p by listing each directory on the way: → 'exact' when every
// segment matches as written, 'case' when one only matches ignoring case,
// null when it isn't there at all (or isn't a file).
function locate(p) {
  let cur = path.parse(p).root;
  let exact = true;
  for (const part of path.relative(cur, p).split(path.sep)) {
    let entries;
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return null;
    }
    let name = entries.find(e => e === part);
    if (name === undefined) {
      name = entries.find(e => e.toLowerCase() === part.toLowerCase());
      if (name === undefined) return null;
      exact = false;
    }
    cur = path.join(cur, name);
  }
  return fs.statSync(cur).isFile() ? (exact ? 'exact' : 'case') : null;
}

// Node's order for a relative specifier: the path, then .js, .json, then a
// directory's index.js. The first that exists (in any case) is what it means.
function resolve(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) {
    const found = locate(candidate);
    if (found) return found;
  }
  return null;
}

function sources(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.c?js$/.test(e.name)) out.push(p);
  }
  return out;
}

// A require that leaves the package (services/supabase.js reaching the host
// app's own client when ARK is embedded as backend/ark, or the host-file
// example) names the host's files, which aren't here to find.
const outside = (root, file, spec) => path.relative(root, path.resolve(path.dirname(file), spec)).startsWith('..');

function check(root, { skip = [] } = {}) {
  const wrongCase = [];
  const missing = [];
  for (const file of sources(root)) {
    if (skip.includes(file)) continue;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const found = resolve(file, m[1]);
      const where = `${path.relative(root, file)}: require('${m[1]}')`;
      if (found === 'case') wrongCase.push(where);
      else if (!found && !outside(root, file, m[1])) missing.push(where);
    }
  }
  return { wrongCase, missing };
}

test('relative requires name files that exist, in the case they have on disk', () => {
  const { wrongCase, missing } = check(ROOT, { skip: [__filename] }); // this file's fixtures are strings
  assert.deepEqual(wrongCase, [], 'case differs from the file on disk');
  assert.deepEqual(missing, [], 'no such file');
});

test('the check finds a case mismatch and a missing file the same way on any filesystem', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'require-case-'));
  try {
    fs.mkdirSync(path.join(dir, 'core'));
    fs.writeFileSync(path.join(dir, 'core', 'hostActions.js'), '');
    fs.writeFileSync(path.join(dir, 'a.js'), [
      "require('./core/hostActions');",
      "require('./core/HostActions');",
      "require('./core/gone');",
      "require('../host-app/supabase');", // outside the package: the host's, not checked for existence
    ].join('\n'));
    const { wrongCase, missing } = check(dir);
    assert.deepEqual(wrongCase, ["a.js: require('./core/HostActions')"]);
    assert.deepEqual(missing, ["a.js: require('./core/gone')"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Seravanna embeds ARK as backend/ark without ARK's package.json (the port
// leaves it out). Code that runs there can't require it; utils/arkHome's
// ownPackage() reads it when it exists. Tests and scripts only run here.
test("runtime code doesn't require ARK's own package.json", () => {
  const own = path.join(ROOT, 'package.json');
  const offenders = [];
  for (const file of sources(ROOT)) {
    const rel = path.relative(ROOT, file);
    if (/^(tests|scripts)\//.test(rel)) continue;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      if (path.resolve(path.dirname(file), m[1]) === own) offenders.push(`${rel}: require('${m[1]}')`);
    }
  }
  assert.deepEqual(offenders, [], 'read it through ownPackage() instead');
});
