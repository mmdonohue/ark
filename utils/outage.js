'use strict';

// Outage vs failure. A network outage (this machine can't reach a service)
// or a provider outage (the service answered with a 5xx, an overload, or
// "unavailable") says nothing about the task or the work, so callers record
// it as blocked and leave the work's approval as it was. Everything else is
// a real failure.

// This machine couldn't reach the service: DNS, refused or reset
// connections, unreachable networks, Node's "fetch failed".
const NETWORK_TEXT = /\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENETDOWN)\b|getaddrinfo|fetch failed|socket hang up|network (is )?(unreachable|error|down)|could not resolve host|unable to connect|no internet|internet connection (appears to be )?offline/i;
// The service answered, but as an outage.
const PROVIDER_TEXT = /\b(HTTP|status|error)\W{0,3}(5\d\d)\b|\b529\b|overloaded|service (temporarily )?unavailable|internal server error|bad gateway|gateway time-?out|upstream connect error/i;

const CATEGORIES = {
  NETWORK_UNAVAILABLE: 'network', PROVIDER_UNAVAILABLE: 'provider',
  RATE_LIMITED: 'limit', LIMIT_REACHED: 'limit', BUDGET_EXCEEDED: 'limit',
  AUTH_FAILED: 'auth', HARNESS_UNAVAILABLE: 'unavailable', CAPABILITY_MISSING: 'unavailable',
  TIMEOUT: 'timeout', CANCELLED: 'cancelled', PROVIDER_ERROR: 'agent',
};
const OUTAGES = new Set(['network', 'provider']);

const categoryOf = code => CATEGORIES[code] || 'agent';
const isOutage = code => OUTAGES.has(categoryOf(code));

// For any thrown error: its outage category ('network' | 'provider'), or
// null when it is a real failure. A harness error carries its category; any
// other error is judged by its code, then its message (a sync push to
// Supabase fails as a plain "fetch failed").
function outageOf(err) {
  if (!err) return null;
  if (OUTAGES.has(err.category)) return err.category;
  if (err.code && CATEGORIES[err.code]) return isOutage(err.code) ? categoryOf(err.code) : null;
  const text = `${err.code || ''} ${err.message || err}`;
  if (NETWORK_TEXT.test(text)) return 'network';
  if (PROVIDER_TEXT.test(text)) return 'provider';
  return null;
}

module.exports = { NETWORK_TEXT, PROVIDER_TEXT, categoryOf, isOutage, outageOf };
