'use strict';

// Path globs for workspace rules, matched against a relative POSIX path:
// `**` spans any number of folders (including none), `*` and `?` stay inside
// one name. Nothing else is special, so a rule can't do more than it reads.

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const before = i === 0 || glob[i - 1] === '/';
      const after = glob[i + 2] === '/' || i + 2 === glob.length;
      if (before && glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; continue; }
      if (before && after) { re = re.replace(/\/$/, '') + (re ? '(?:/.*)?' : '.*'); i += 1; continue; }
      re += '.*'; i += 1; continue;
    }
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// A rule set as matchers, refusing anything that could reach outside the
// workspace.
function compile(globs = []) {
  return globs.map(g => {
    if (typeof g !== 'string' || !g.trim()) throw Object.assign(new Error('A rule must be a non-empty string'), { status: 400, code: 'INVALID_RULES' });
    if (g.startsWith('/') || g.split('/').includes('..')) {
      throw Object.assign(new Error(`Rule "${g}" reaches outside the workspace`), { status: 400, code: 'INVALID_RULES' });
    }
    return globToRegExp(g);
  });
}

const matchAny = (matchers, rel) => matchers.some(m => m.test(rel));

module.exports = { globToRegExp, compile, matchAny };
