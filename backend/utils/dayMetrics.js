const { APP_TIMEZONE, localMinutes, zonedInstant } = require('./dateUtils');
const { planShifts, targetHours, toMinutes } = require('./schedule');

// How one day went, worked out from time intervals: the planned work periods
// (shifts), the time the employee was checked in, and the windows of their
// approved time leaves (زمنيات). Pure: used both to save a record's totals
// (utils/attendanceDay.js recalcDay) and to build the monthly sheet live
// from the punches (utils/timesheet.js), so old records are always counted
// by the current rules.
//
// Approved leave is مجاز, never work:
//   - a day of an approved leave (إجازة) asks for nothing and counts nothing,
//     even if the employee checked in (`onLeave`; the checked-in time is only
//     reported, as `ignoredMinutes`);
//   - the window of an approved time leave is مجاز time: it is excused, and
//     any time the employee stayed checked in during it counts neither as work
//     nor as overtime (also `ignoredMinutes`).
//
// Every other minute of a planned period the employee wasn't checked in is a
// hole:
//   late   before the first check-in of the period, or coming back later
//          than a time leave allowed
//   early  after the last check-out of the period
//   gap    stepping out in the middle of the period without a time leave
//   missed a whole period with no check-in at all
// Every minute worked outside the planned periods (and outside time leaves)
// is a plus:
//   earlyArrival  before the start of the period the check-in belongs to
//   overtime      everything else (after the end, between periods, days off)
//
// So, for a finished day:  worked + excused − target
//   = earlyArrival + overtime − late − earlyLeave − short
// (short = gaps + missed periods, or the hours missing on a flexible day),
// which is the day's balance (الفرق). Punches count in whole minutes (the
// seconds are dropped), so both sides are equal to the minute.
//
// Offsetting (المقاصة): within a day, the extra time (early arrival, then
// overtime) first makes up the time owed (lateness, then early leave, then
// the rest), so nobody is both docked for being late and paid overtime for
// the same day. The minute counts returned are what is left after that; the
// counts before it are in `actual`, and `compensatedMinutes` is how much was
// made up. The balance is the same either way.

const MINUTE = 60e3;
// Raised whenever these rules change: saved days of an older version are
// recalculated (utils/recalcAttendance.js)
const CALC_VERSION = 4;

const tzOf = (plan) => plan?.timezone || APP_TIMEZONE;
const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
const toMin = (ms) => Math.round(ms / MINUTE);
const floorMinute = (ms) => Math.floor(ms / MINUTE) * MINUTE;
const leaveLength = (l) => Math.max(0, toMinutes(l.to) - toMinutes(l.from));
const sumOf = (list) => list.reduce((sum, [a, b]) => sum + (b - a), 0);

// Sorted, non-overlapping copy of [start, end] intervals
const merge = (list) => {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
};

// [a, b] without the parts inside `cuts` (sorted, non-overlapping)
const subtract = ([a, b], cuts) => {
  const out = [];
  let start = a;
  for (const [x, y] of cuts) {
    if (y <= start || x >= b) continue;
    if (x > start) out.push([start, x]);
    start = Math.max(start, y);
    if (start >= b) break;
  }
  if (start < b) out.push([start, b]);
  return out;
};

const clockOf = (ms, tz) => {
  const m = localMinutes(new Date(ms), tz);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

const periodsOf = (sessions) =>
  (sessions || [])
    .filter((s) => s.punchIn?.time)
    .map((s) => ({
      in: floorMinute(+new Date(s.punchIn.time)),
      out: s.punchOut?.time ? floorMinute(+new Date(s.punchOut.time)) : null,
    }));

// Minutes a day's plan asks for: its work periods exactly, the default
// target on a day without fixed hours, nothing on a day off
const planMinutes = (plan) => {
  if (plan?.dayOff) return 0;
  const shifts = planShifts(plan);
  if (shifts.length) return shifts.reduce((sum, s) => sum + Math.max(0, toMinutes(s.end) - toMinutes(s.start)), 0);
  return Math.round(targetHours(plan) * 60);
};

const empty = () => ({
  workedMinutes: 0,
  targetMinutes: 0,
  earlyArrivalMinutes: 0,
  lateMinutes: 0,
  earlyLeaveMinutes: 0,
  overtimeMinutes: 0,
  gapMinutes: 0,
  missedMinutes: 0,
  shortMinutes: 0,
  // مجاز: the time approved time leaves excused
  excusedMinutes: 0,
  balanceMinutes: 0,
  // A day of an approved leave (إجازة): nothing asked, nothing counted
  onLeave: false,
  // Checked in during مجاز time (a leave day, a time leave): not counted
  ignoredMinutes: 0,
  // Extra time that made up time owed the same day
  compensatedMinutes: 0,
  // The counts before offsetting
  actual: { earlyArrivalMinutes: 0, overtimeMinutes: 0, lateMinutes: 0, earlyLeaveMinutes: 0, shortMinutes: 0 },
  // Unexcused holes, for an admin to turn into a time leave
  uncovered: [],
});

// Offsets the day's extra time against the time it owes (see the top)
const offset = (m) => {
  const actual = {
    earlyArrivalMinutes: m.earlyArrivalMinutes,
    overtimeMinutes: m.overtimeMinutes,
    lateMinutes: m.lateMinutes,
    earlyLeaveMinutes: m.earlyLeaveMinutes,
    shortMinutes: m.shortMinutes,
  };
  const extra = actual.earlyArrivalMinutes + actual.overtimeMinutes;
  const owed = actual.lateMinutes + actual.earlyLeaveMinutes + actual.shortMinutes;
  const made = Math.min(extra, owed);
  const consume = (keys) => {
    let left = made;
    for (const key of keys) {
      const used = Math.min(m[key], left);
      m[key] -= used;
      left -= used;
    }
  };
  consume(['earlyArrivalMinutes', 'overtimeMinutes']);
  consume(['lateMinutes', 'earlyLeaveMinutes', 'shortMinutes']);
  // The part of `short` made up comes off the gaps first, then missed periods
  let madeShort = actual.shortMinutes - m.shortMinutes;
  const fromGaps = Math.min(m.gapMinutes, madeShort);
  m.gapMinutes -= fromGaps;
  madeShort -= fromGaps;
  m.missedMinutes -= Math.min(m.missedMinutes, madeShort);
  m.compensatedMinutes = made;
  m.actual = actual;
  return m;
};

// `sessions`: the day's check-in/out pairs; `leaves`: its approved time
// leaves; `onLeave`: the day is part of an approved leave (إجازة); `now`:
// holes of periods that haven't started yet aren't counted
const dayMetrics = ({ date, plan, sessions, leaves = [], onLeave = false, now = Date.now() }) => {
  const m = empty();
  const periods = periodsOf(sessions);
  const closedMs = periods.reduce((sum, p) => sum + (p.out != null ? Math.max(0, p.out - p.in) : 0), 0);

  // An approved leave day: مجاز, whatever was punched
  if (onLeave) {
    m.onLeave = true;
    m.ignoredMinutes = toMin(closedMs);
    return offset(m);
  }

  // A day off: everything worked is extra (time leaves don't apply)
  if (plan?.dayOff) {
    m.workedMinutes = toMin(closedMs);
    m.overtimeMinutes = m.workedMinutes;
    m.balanceMinutes = m.overtimeMinutes;
    return offset(m);
  }

  const tz = tzOf(plan);
  const leaveIv = merge(leaves.map((l) => [+zonedInstant(date, l.from, tz), +zonedInstant(date, l.to, tz)]));
  // Checked-in time outside the time leaves; an open period runs on (end
  // Infinity) and isn't worked time until it is closed
  const pieces = periods.flatMap((p) =>
    subtract([p.in, p.out ?? Infinity], leaveIv).map(([a, b]) => ({ in: a, end: b, open: p.out == null }))
  );
  const workedMs = pieces.reduce((sum, p) => sum + (p.open ? 0 : p.end - p.in), 0);
  m.workedMinutes = toMin(workedMs);
  m.ignoredMinutes = toMin(closedMs - workedMs);
  m.targetMinutes = planMinutes(plan);

  const shifts = planShifts(plan);
  // No fixed hours: only the day's total counts. A time leave fills a
  // shortfall but never makes overtime.
  if (!shifts.length) {
    const missing = Math.max(0, m.targetMinutes - m.workedMinutes);
    m.excusedMinutes = Math.min(missing, leaves.reduce((sum, l) => sum + leaveLength(l), 0));
    m.overtimeMinutes = Math.max(0, m.workedMinutes - m.targetMinutes);
    m.shortMinutes = missing - m.excusedMinutes;
    m.balanceMinutes = m.overtimeMinutes - m.shortMinutes;
    return offset(m);
  }

  const shiftIv = shifts.map((s) => [+zonedInstant(date, s.start, tz), +zonedInstant(date, s.end, tz)]);
  const cover = merge(pieces.map((p) => [p.in, p.end]));
  const bucket = { late: 0, early: 0, gap: 0, missed: 0 };
  let excusedMs = 0;

  shiftIv.forEach(([s, e]) => {
    const inside = merge(cover.map(([a, b]) => [Math.max(a, s), Math.min(b, e)]));
    const holes = [];
    if (!inside.length) {
      if (s < now) holes.push([s, e, 'missed']);
    } else {
      if (inside[0][0] > s) holes.push([s, inside[0][0], 'late']);
      for (let k = 1; k < inside.length; k++) holes.push([inside[k - 1][1], inside[k][0], 'gap']);
      const lastEnd = inside[inside.length - 1][1];
      if (lastEnd < e) holes.push([lastEnd, e, 'early']);
    }
    for (const [a, b, kind] of holes) {
      // The part inside approved time leaves is مجاز; the rest is owed
      const owed = subtract([a, b], leaveIv);
      excusedMs += b - a - sumOf(owed);
      for (const [x, y] of owed) {
        // Out in the middle of a period around a time leave: after the
        // leave's end it is coming back late, before it stepping out early
        const counted = kind === 'gap' && leaveIv.some(([, to]) => to > a && to <= x) ? 'late' : kind;
        bucket[counted] += y - x;
        if (y - x >= MINUTE) m.uncovered.push({ kind: counted, from: clockOf(x, tz), to: clockOf(y, tz), minutes: toMin(y - x) });
      }
    }
  });

  // Time worked outside the planned periods
  let earlyMs = 0;
  let outsideMs = 0;
  for (const p of pieces) {
    const end = p.end === Infinity ? Math.max(p.in, now) : p.end;
    const next = shiftIv.find(([, e]) => e > p.in);
    const early = next && p.in < next[0] ? Math.max(0, Math.min(end, next[0]) - p.in) : 0;
    earlyMs += early;
    // Overtime only once the period is closed
    if (!p.open) {
      const inShifts = shiftIv.reduce((sum, [s, e]) => sum + overlap(p.in, p.end, s, e), 0);
      outsideMs += Math.max(0, p.end - p.in - inShifts - early);
    }
  }

  m.earlyArrivalMinutes = toMin(earlyMs);
  m.overtimeMinutes = toMin(outsideMs);
  m.lateMinutes = toMin(bucket.late);
  m.earlyLeaveMinutes = toMin(bucket.early);
  m.gapMinutes = toMin(bucket.gap);
  m.missedMinutes = toMin(bucket.missed);
  m.shortMinutes = m.gapMinutes + m.missedMinutes;
  m.excusedMinutes = toMin(excusedMs);
  m.balanceMinutes = m.earlyArrivalMinutes + m.overtimeMinutes - m.lateMinutes - m.earlyLeaveMinutes - m.shortMinutes;
  return offset(m);
};

module.exports = { CALC_VERSION, dayMetrics, leaveLength, planMinutes };
