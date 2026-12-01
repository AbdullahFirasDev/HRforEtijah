const Attendance = require('../models/Attendance');
const Overtime = require('../models/Overtime');
const TimeLeave = require('../models/TimeLeave');
const { deriveStatus, STANDARD_SHIFT_HOURS } = require('./hours');
const { approvedLeaves } = require('./leaves');
const { CALC_VERSION, dayMetrics } = require('./dayMetrics');
const { APP_TIMEZONE, addDays, localMinutes, todayLocal, zonedInstant, endOfLocalDay } = require('./dateUtils');
const { planShifts, targetHours, toMinutes } = require('./schedule');
const notifyEvents = require('./notifyEvents');

// Day maths for one attendance record: worked hours, lateness, early leave,
// overtime, approved time leaves (زمنيات), and closing a period nobody
// checked out of. Each open period has an automatic closing time
// (`autoCloseAt`): the end of its work period or the start of an approved
// early-departure leave. The period stays open for a few minutes after it, so
// someone leaving on time can still check out; after that it is closed at that
// time and the day is marked as a missed check-out.
//
// An extended period has no end of its own: it runs until the employee checks
// out, past midnight if need be. Its `autoCloseAt` is only a backstop for
// someone who forgets, see closeOverduePeriods.

const HOUR = 3600e3;
const MINUTE = 60e3;
const AUTO_CLOSE_GRACE_MINUTES = 5;
// Overtime requests start at half an hour (see models/Overtime.js)
const MIN_AUTO_OVERTIME_MINUTES = 30;
// How long after the period's end a forgotten extension is closed
const EXTENSION_LIMIT_HOURS = 12;

const tzOf = (plan) => plan?.timezone || APP_TIMEZONE;

// The work period a check-in at `instant` belongs to: the first that hasn't
// ended yet (-1 after the last one)
const shiftIndexAt = (shifts, instant, timeZone) => {
  const minutes = localMinutes(instant, timeZone);
  return shifts.findIndex((s) => toMinutes(s.end) > minutes);
};

// The record a punch applies to: today's, or yesterday's while it still has a
// period open (an extended one past midnight, or the last minutes of a day)
const currentRecord = async (userId) => {
  const today = todayLocal();
  const carried = await Attendance.findOne({ user: userId, date: addDays(today, -1), autoCloseAt: { $ne: null } });
  return carried || Attendance.findOne({ user: userId, date: today });
};

// Approved time leaves of the record's day
const loadLeaves = (record) =>
  TimeLeave.find({ user: record.user?._id || record.user, date: record.date, status: 'Approved' }).lean();

// The approved leave (إجازة) the record's day is part of, as saved on the
// record (null when none). Nothing while the leave section isn't set up.
const dayLeaveOf = async (record) => {
  const [leave] = await approvedLeaves([record.user?._id || record.user], record.date, record.date);
  return leave ? { request: leave._id, number: leave.number, typeName: leave.typeName } : null;
};

// Recomputes the day's totals from its periods, its approved time leaves
// and whether it is part of an approved leave (`record.leaveDay`, kept up to
// date by refreshDay); see utils/dayMetrics.js for how each minute is
// counted. Time that is مجاز never counts as worked. Returns the day's full
// breakdown.
const recalcDay = (record, leaves = []) => {
  const plan = record.schedule;
  const { sessions } = record;
  record.missedPunchOut = sessions.some((s) => s.punchOut?.auto);

  const onLeave = !!record.leaveDay?.request;
  const metrics = dayMetrics({ date: record.date, plan, sessions, leaves, onLeave });
  record.lateMinutes = metrics.lateMinutes;
  record.earlyLeaveMinutes = metrics.earlyLeaveMinutes;
  record.earlyArrivalMinutes = metrics.earlyArrivalMinutes;
  record.overtimeMinutes = metrics.overtimeMinutes;
  record.leaveMinutes = metrics.excusedMinutes;
  record.shortMinutes = metrics.shortMinutes;
  record.compensatedMinutes = metrics.compensatedMinutes;
  record.actual = { ...metrics.actual };
  record.ignoredMinutes = metrics.ignoredMinutes;
  record.calcVersion = CALC_VERSION;

  // Worked time only: never the time of a leave or a time leave
  record.totalHours = Math.round((metrics.workedMinutes / 60) * 100) / 100;
  // مجاز time counts towards completing the day, but not as overtime
  record.status = onLeave
    ? 'OnLeave'
    : deriveStatus(metrics.workedMinutes + metrics.excusedMinutes, metrics.targetMinutes);
  return metrics;
};

// When a period opened at `start` closes by itself if nobody checks out: the
// end of its work period; on a day without fixed hours, after the hours still
// expected that day (a full day on a day off). Checking in after the last work
// period counts as extra time: one hour unless extended. An approved leave to
// go home early brings it forward to the leave's start. Never later than the
// end of the record's day.
const autoCloseTime = (record, start, leaves = []) => {
  const plan = record.schedule;
  const shifts = planShifts(plan);
  let at;
  if (shifts.length && !plan?.dayOff) {
    const i = shiftIndexAt(shifts, start, tzOf(plan));
    at = i >= 0 ? zonedInstant(record.date, shifts[i].end, tzOf(plan)) : new Date(start.getTime() + HOUR);
  } else {
    const remaining = plan?.dayOff ? STANDARD_SHIFT_HOURS : targetHours(plan) - (record.totalHours || 0);
    at = new Date(start.getTime() + Math.max(remaining, 1) * HOUR);
  }
  for (const leave of leaves) {
    if (leave.type !== 'end' || leave.departedAt) continue;
    const from = zonedInstant(record.date, leave.from, tzOf(plan));
    if (from > start && from < at) at = from;
  }
  return new Date(Math.min(at.getTime(), endOfLocalDay(record.date).getTime()));
};

// Closes the open period at `at`. Without a verified face it is an automatic
// close: the employee never checked out.
const closeOpenSession = (record, at, { faceDistance, location, leave } = {}, leaves = []) => {
  const open = record.sessions[record.sessions.length - 1];
  const auto = faceDistance === undefined;
  open.punchOut = auto ? { time: at, auto: true } : { time: at, faceDistance, location, leave };
  record.punchOut = auto ? { time: at, auto: true } : { time: at, location };
  record.autoCloseAt = null;
  recalcDay(record, leaves);
};

// The employee keeps working past the end of the open period, for as long as
// it takes
const extendOpenSession = (record, open, now = new Date()) => {
  if (open.extendedAt) return;
  const end = record.autoCloseAt || now;
  open.extendedAt = now;
  open.extendedFrom = end;
  record.autoCloseAt = new Date(Math.max(end.getTime(), now.getTime()) + EXTENSION_LIMIT_HOURS * HOUR);
};

// After something outside the record changed (a leave approved or
// cancelled): recompute the day and, if a period is open and not extended,
// its closing time
const refreshDay = async (record) => {
  const [leaves, leaveDay] = await Promise.all([loadLeaves(record), dayLeaveOf(record)]);
  record.leaveDay = leaveDay;
  recalcDay(record, leaves);
  const open = record.sessions[record.sessions.length - 1];
  if (open && !open.punchOut?.time && !open.extendedUntil && !open.extendedAt) {
    record.autoCloseAt = autoCloseTime(record, open.punchIn.time, leaves);
  }
};

// After an approved leave (إجازة) began or stopped covering `from`..`to`
// (approved, cancelled, revoked): the recorded days in it are recomputed, as
// مجاز or as normal days again. Returns how many were recomputed.
const refreshLeaveDays = async (userId, from, to) => {
  const records = await Attendance.find({ user: userId, date: { $gte: from, $lte: to } });
  for (const record of records) {
    record.adoptLegacySession();
    await refreshDay(record);
    await record.save();
    // A pending system overtime request for an extension follows the day
    // (none is filed afresh for a past day)
    await syncExtendedOvertime(record, { create: false });
  }
  return records.length;
};

// Deliberately, there is no way to re-plan recorded days on a newer
// schedule: a recorded day keeps the plan it was recorded on (locked in
// models/Attendance.js), and a schedule change applies from today on only.
// Re-planning past days is what once turned working Saturdays into "days
// off worked" paid as overtime.

// Closes every period whose closing time (plus the grace minutes) has passed.
// Runs before attendance is read or changed, so nobody sees (or extends) a
// period that has ended. The recorded time is the closing time itself: the
// grace is a chance to check out, not extra paid minutes. A forgotten extension
// is recorded at the end it had before, so hours nobody confirmed aren't
// counted; an admin can correct the time if they were really worked.
const closeOverduePeriods = async () => {
  const due = await Attendance.find({ autoCloseAt: { $lte: new Date(Date.now() - AUTO_CLOSE_GRACE_MINUTES * MINUTE) } });
  for (const record of due) {
    record.adoptLegacySession();
    const at = record.sessions[record.sessions.length - 1]?.extendedFrom || record.autoCloseAt;
    const leaves = await loadLeaves(record);
    // Closed at the start of an approved early departure: that leave was taken
    const leave = leaves.find(
      (l) => l.type === 'end' && !l.departedAt && +zonedInstant(record.date, l.from, tzOf(record.schedule)) === +at
    );
    if (leave) {
      await TimeLeave.updateOne({ _id: leave._id }, { $set: { departedAt: at } });
      leave.departedAt = at;
    }
    const extended = !!record.sessions[record.sessions.length - 1]?.extendedAt;
    closeOpenSession(record, at, {}, leaves);
    try {
      await record.save();
    } catch (err) {
      // Another request closed or changed it at the same moment (and tells the employee)
      if (err.name !== 'VersionError') throw err;
      continue;
    }
    await notifyEvents.autoClosed(record, at, { extended });
  }
  return due.length;
};

const AUTO_OVERTIME_REASON = 'تمديد الوقت بعد نهاية الدوام';
const extendedSessions = (record) => record.sessions.filter((s) => s.extendedAt || s.extendedUntil);
// What the day gives beyond its plan, after its lateness and early leave are
// made up (the saved counts are after the offset, see utils/dayMetrics.js)
const netExtraMinutes = (record) => (record.overtimeMinutes || 0) + (record.earlyArrivalMinutes || 0);
const toHours = (minutes) => Math.round((minutes / 60) * 100) / 100;

// Time worked past the plan after the employee extended their period becomes
// an overtime request for the manager (unless the day already has one)
const requestExtendedOvertime = async (record) => {
  const extended = extendedSessions(record);
  const net = netExtraMinutes(record);
  if (!extended.length || record.overtimeRequested || net < MIN_AUTO_OVERTIME_MINUTES) return null;
  const reasons = extended.map((s) => s.extendReason).filter(Boolean);
  const overtime = await Overtime.create({
    user: record.user?._id || record.user,
    attendance: record._id,
    date: record.date,
    requestedHours: toHours(net),
    reason: `${AUTO_OVERTIME_REASON}${reasons.length ? `: ${reasons.join('، ')}` : ''}`,
  });
  record.overtimeRequested = true;
  record.overtime = overtime._id;
  return overtime;
};

// After an admin corrected a closed day's times (or an approved leave began
// or stopped covering it): the overtime request the system filed for an
// extension follows the new hours while it is still waiting for a decision
// (removed when too little is left). With `create` (only for an admin's own
// correction of that day's times), an extended day that now has enough extra
// time gets one; nothing else ever files a request for a past day. Requests
// the employee wrote themselves, and decided ones, are never touched. Saves
// the record when it changes it; returns { created, updated, removed }.
const syncExtendedOvertime = async (record, { create = true } = {}) => {
  const out = { created: null, updated: null, removed: null };
  const last = record.sessions[record.sessions.length - 1];
  if (!last?.punchOut?.time) return out; // still open: settled at check-out
  const net = netExtraMinutes(record);

  if (record.overtime) {
    const overtime = await Overtime.findById(record.overtime);
    if (!overtime) {
      record.overtimeRequested = false;
      record.overtime = null;
    } else {
      const auto = overtime.reason?.startsWith(AUTO_OVERTIME_REASON);
      if (!auto || overtime.status !== 'Pending') return out;
      if (net >= MIN_AUTO_OVERTIME_MINUTES && extendedSessions(record).length) {
        if (overtime.requestedHours === toHours(net)) return out;
        overtime.requestedHours = toHours(net);
        await overtime.save();
        out.updated = overtime;
        return out;
      }
      await overtime.deleteOne();
      record.overtimeRequested = false;
      record.overtime = null;
      out.removed = overtime;
    }
  }
  if (create) out.created = await requestExtendedOvertime(record);
  await record.save();
  return out;
};

module.exports = {
  EXTENSION_LIMIT_HOURS,
  AUTO_CLOSE_GRACE_MINUTES,
  currentRecord,
  extendOpenSession,
  loadLeaves,
  dayLeaveOf,
  recalcDay,
  refreshLeaveDays,
  autoCloseTime,
  closeOpenSession,
  refreshDay,
  closeOverduePeriods,
  requestExtendedOvertime,
  syncExtendedOvertime,
};
