'use strict';

// Every relative require() names its file with the exact letter case on disk.
// macOS resolves a wrong case anyway; Linux (CI, a server, a vessel's host)
// does not, so a mismatch only shows up there, at the moment that code runs.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Whether every segment of p exists with exactly this case.
function exactCase(p) {
  let cur = path.parse(p).root;
  for (const part of path.relative(cur, p).split(path.sep)) {
    if (!fs.readdirSync(cur).includes(part)) return false;
    cur = path.join(cur, part);
  }
  return true;
}

function resolveFile(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  return [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')].find(c => fs.existsSync(c) && fs.statSync(c).isFile()) || null;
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

test('relative requires match the case of the files they name', () => {
  const wrong = [];
  for (const file of sources(ROOT)) {
    for (const m of fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const target = resolveFile(file, m[1]);
      if (target && !exactCase(target)) wrong.push(`${path.relative(ROOT, file)}: require('${m[1]}')`);
    }
  }
  assert.deepEqual(wrong, []);
});
