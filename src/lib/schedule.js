'use strict';
// Clock arithmetic for the retry ladder. Pure: no database, no HTTP, no
// Date.now() — every answer is a function of the timestamp handed in, which is
// what lets test.js assert on 3am without waiting until 3am. The one setting it
// reads is QUIET_HOURS, a constant fixed at boot.
const { QUIET, LOCALE } = require('../config');

// IST is UTC+05:30 and has no daylight saving, so the whole zone is this one
// constant. Offsetting a UTC instant by it produces a Date whose *UTC* fields
// read as IST wall-clock time, which is the only reliable way to ask "what hour
// is it in India" on a server that may be running in any zone.
// The business's offset from .env (TZ_OFFSET); IST unless set. The IST_ names stay: they are the app's word for "the business's clock".
const IST_OFFSET_MS = LOCALE.tzOffsetMs;

// A retry that lands at 3am wakes a dealer up. Delivery works fine; what breaks
// is the quality rating, because night notifications are what people block and
// report — and the quality rating is what gates the messaging tier.
//
// The sending window is 05:00–23:00 IST, for every campaign send, first pass and
// retries alike: quiet hours are [23:00, 05:00), and anything landing in them
// moves to 05:00. Owner decision (2026-10), and it replaces the old 23:00–07:00
// window with its 08:00 resume — the extra "grace hour" that staggered a night's
// worth of deferred retries off the moment people wake is gone on purpose: the
// owner wants the morning's sends to start at 05:00. A night of deferred
// retries therefore all comes due at 05:00 and goes out at the loop's own pace
// from there (delaySec apart), which is the stagger that is left.
// QUIET_START / QUIET_END in .env move it for a business elsewhere; sending resumes when the quiet hours end.
const QUIET_WINDOW = Object.freeze({ start: LOCALE.quietStart, end: LOCALE.quietEnd, resumeAt: LOCALE.quietEnd });
function deferPastQuietHours(at, { start = QUIET_WINDOW.start, end = QUIET_WINDOW.end,
                                   resumeAt = QUIET_WINDOW.resumeAt } = {}) {
  const ist  = new Date(at + IST_OFFSET_MS);
  const hour = ist.getUTCHours();          // UTC getter, IST value — see above

  // The window wraps midnight, so it is two ranges, not one. Written to still
  // be correct if someone later configures a window that does not wrap.
  const inQuiet = start > end ? (hour >= start || hour < end)
                              : (hour >= start && hour < end);
  if (!inQuiet) return at;

  ist.setUTCHours(resumeAt, 0, 0, 0);
  // Only the wrapping window's pre-midnight half rolls over. `hour >= start`
  // alone is not the test: in a window that stays inside one day, every hour in
  // it is >= start, and rolling those over would cost the contact a full extra
  // day for a deadline that resumeAt already covers this afternoon.
  if (start > end && hour >= start) ist.setUTCDate(ist.getUTCDate() + 1);
  return ist.getTime() - IST_OFFSET_MS;
}

// Midnight IST of the day containing `at`, as a UTC epoch. "Today" is an IST
// question everywhere in this app — the warm-up ladder, the daily cap, the log
// timestamps — and answering it with the server's own zone silently rolls the
// counter over at the wrong hour on any host that is not in India.
function startOfIstDay(at = Date.now()) {
  const ist = new Date(at + IST_OFFSET_MS);
  ist.setUTCHours(0, 0, 0, 0);             // UTC setter, IST value — see above
  return ist.getTime() - IST_OFFSET_MS;
}

// The next IST midnight after `at`, plus two minutes. The slack is what stops a
// loop that wakes a second early from re-reading the day it just left and
// parking again for another twenty-four hours. IST has no daylight saving, so
// a day is exactly 24 hours here and the arithmetic needs no calendar.
const nextIstMidnight = (at = Date.now()) => startOfIstDay(at) + 86400000 + 120000;

// The one rule for every site that touches the night: the loop's clock gate,
// both retry-deadline writers, and the finish estimate that has to land each
// projected rung exactly where those writers would. WA_QUIET_HOURS=0 is the
// operator's sanctioned opt-out, and it used to apply only to the clock gate — a
// failure at 23:30 was still deferred to morning, so the deployment that
// explicitly disabled quiet hours parked all night anyway. The arithmetic
// itself stays callable as deferPastQuietHours, because the suite runs with the
// flag off and still has to test it.
const deferIfQuiet = t => (QUIET.on ? deferPastQuietHours(t) : t);

// ── Saying a time to an operator ───────────────────────────────────────────────
// "Wed 21 Oct, 1:55 pm", always IST, always with the date. Every server string
// that names a moment goes through here: pause reasons, the Start/upload
// refusal, log lines, the skip report's sentences.
//
// The date is the whole point. These strings used to carry the time alone
// ("next attempt 01:55 pm"), and a 131049 retry is a day out — so a time that
// meant TOMORROW read as an attempt already overdue, the campaign looked stuck,
// and the operator pressed Stop on the people the ladder was about to reach.
//
// Never "today"/"tomorrow": these strings are stored (pauseReason is in
// campaign.json) and logged, and a relative word is wrong the moment the clock
// crosses midnight. The browser says "today, 1:55 pm" at render time instead
// (public/ui.jsx:whenIST), where it is computed against the clock it is read
// by. Built from UTC fields of an IST-shifted instant rather than from
// toLocaleString, so the answer cannot depend on the host's zone or its ICU
// build — and so the browser's copy can be the same arithmetic, character for
// character (test.js holds the two to the same output).
const IST_DAYS   = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const IST_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const istClock = ist => {
  const h = ist.getUTCHours();
  return `${h % 12 || 12}:${String(ist.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
function istDateTime(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return 'an unknown time';
  const ist = new Date(Number(ms) + IST_OFFSET_MS);   // UTC getters, IST values — see above
  return `${IST_DAYS[ist.getUTCDay()]} ${ist.getUTCDate()} ${IST_MONTHS[ist.getUTCMonth()]}, ${istClock(ist)}`;
}

// "between 5:00 am and 11:00 pm IST": the one sentence every screen and pause reason uses for the sending window.
const hourText = h => `${h % 12 || 12}:00 ${h < 12 ? 'am' : 'pm'}`;
const quietSentence = () => `between ${hourText(QUIET_WINDOW.end)} and ${hourText(QUIET_WINDOW.start)} ${LOCALE.tzLabel}`;

// The business's date and clock in plain forms: "2026-12-09" for keys, "00:30:05" for log lines, "9 Dec 2026" for a record.
const pad2 = n => String(n).padStart(2, '0');
const istDayKey = (ms = Date.now()) => { const t = new Date(Number(ms) + IST_OFFSET_MS); return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`; };
const istClock24 = (ms = Date.now()) => { const t = new Date(Number(ms) + IST_OFFSET_MS); return `${pad2(t.getUTCHours())}:${pad2(t.getUTCMinutes())}:${pad2(t.getUTCSeconds())}`; };
const istDate = ms => { const t = new Date(Number(ms) + IST_OFFSET_MS); return `${t.getUTCDate()} ${IST_MONTHS[t.getUTCMonth()]} ${t.getUTCFullYear()}`; };
// The same offset as a SQLite date() modifier ("+19800 seconds"), bound as a parameter so SQL and istDayKey share one clock.
const sqlDayShift = (ms = IST_OFFSET_MS) => `${ms < 0 ? '-' : '+'}${Math.abs(ms) / 1000} seconds`;

// The IST calendar month holding `at`, moved by `shift` months: Meta resets the free service count at IST midnight on the 1st.
function istMonth(at = Date.now(), shift = 0) {
  const ist = new Date(Number(at) + IST_OFFSET_MS);
  const y = ist.getUTCFullYear(), m = ist.getUTCMonth() + shift;
  const first = new Date(Date.UTC(y, m, 1));
  return {
    start: first.getTime() - IST_OFFSET_MS,
    end:   Date.UTC(y, m + 1, 1) - IST_OFFSET_MS,
    key:   `${first.getUTCFullYear()}-${String(first.getUTCMonth() + 1).padStart(2, '0')}`,
    label: `${IST_MONTHS[first.getUTCMonth()]} ${first.getUTCFullYear()}`,
  };
}

module.exports = { deferPastQuietHours, deferIfQuiet, QUIET_WINDOW, IST_OFFSET_MS, startOfIstDay, nextIstMidnight,
                   istDateTime, istMonth, quietSentence, hourText, istDayKey, istClock24, istDate, sqlDayShift };
