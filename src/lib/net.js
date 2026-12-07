'use strict';
// Who a caller is, for the rate limiters: one IPv4 address, or one IPv6 /64.

// IPv6 callers rotate inside their /64, so the /64 is the caller; "::" is expanded first or one /64 reads as many.
function callerKey(ip) {
  const s = String(ip || 'unknown');
  if (!s.includes(':') || /^::ffff:/i.test(s)) return s;
  const addr = s.split('%')[0].toLowerCase();
  const halves = addr.split('::');
  if (halves.length > 2) return addr;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const width = g => (g.includes('.') ? 2 : 1);
  const fill = halves.length === 2 ? Math.max(0, 8 - head.reduce((n, g) => n + width(g), 0) - tail.reduce((n, g) => n + width(g), 0)) : 0;
  const groups = [...head, ...Array(fill).fill('0'), ...tail];
  return groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16)).join(':') + '::/64';
}

module.exports = { callerKey };
