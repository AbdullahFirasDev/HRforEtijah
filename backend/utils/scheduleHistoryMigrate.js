// One-off repair of schedules and day plans, from what the database still
// knows, before the plan lock (models/Attendance.js) and the schedule history
// (models/User.js scheduleHistory) protect them:
//
// 1. Day plans rewritten after the day. A tool that re-planned recorded days
//    on the employee's newer schedule (now removed) turned, for example,
//    working Saturdays into "days off worked" paid as overtime. On the day
//    itself the system said what the plan was: check-in reminders ("your
//    period started at 9:00"), lateness alerts to the manager, and check-out
//    reminders at the period's end. A recorded plan that contradicts them is
//    restored, through Attendance#correctPlan (kept in planCorrections).
// 2. Overtime requests the system filed from a rewritten plan (a system
//    request created after its day, for more than the repaired day shows)
//    are listed; with --reject-invalid-overtime they are rejected, with a note.
// 3. The schedule history: every "schedule changed" notification splits the
//    time since the account was created into stretches. Within a stretch each
//    weekday gets the plan of its attendance days. A weekday without any is
//    the day off when the system sent no check-in reminder on it although it
//    did on the employee's other days (or, before reminders existed, when the
//    employee came on nearly every other working day); otherwise it keeps the
//    schedule that followed.
//
//   npm run schedule:history                       show everything (changes nothing)
//   npm run schedule:history -- --apply            save it
//   ... --reject-invalid-overtime                  also reject the overtime requests of step 2
//   ... --rebuild                                  rebuild histories that already exist
const path = require('path');

const REGULAR_ATTENDANCE = 0.6;
const REPAIR_REASON = 'استعادة دوام اليوم كما كان يومها: أُعيد حسابه خطأً على جدول دوام عُدّل لاحقاً';
const OVERTIME_NOTE = 'رُفض تلقائياً: أنشأه النظام على دوام يوم عُدّل خطأً بعد انتهائه، ولا يُظهر دوام ذلك اليوم الصحيح هذا الوقت الإضافي';

const main = async () => {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mongoose = require('mongoose');
  const User = require('../models/User');
  const Attendance = require('../models/Attendance');
  const Overtime = require('../models/Overtime');
  const TimeLeave = require('../models/TimeLeave');
  const Notification = require('../models/Notification');
  const LeaveRequest = require('../models/LeaveRequest');
  const { APP_TIMEZONE, addDays, localDate, localMinutes, todayLocal } = require('./dateUtils');
  const { historyEntry, planShifts, sameEntry, weekdayOf, dayPlan, samePlan, toMinutes } = require('./schedule');
  const { dayMetrics } = require('./dayMetrics');
  const { buildTimesheet } = require('./timesheet');
  const { refreshDay } = require('./attendanceDay');

  const apply = process.argv.includes('--apply');
  const rejectOvertime = process.argv.includes('--reject-invalid-overtime');
  const rebuild = process.argv.includes('--rebuild');
  mongoose.set('autoIndex', false);
  await mongoose.connect(process.env.MONGO_URI);
  const today = todayLocal();
  const yesterday = addDays(today, -1);

  // ---------- What the system said on each day ----------
  const clockOf = (text) => {
    const m = text?.match(/الساعة (\d{1,2}):(\d{2}) (ص|م)/);
    if (!m) return null;
    let h = Number(m[1]) % 12;
    if (m[3] === 'م') h += 12;
    return `${String(h).padStart(2, '0')}:${m[2]}`;
  };
  const hhmm = (ms) => {
    const m = localMinutes(new Date(ms));
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  };
  const notes = await Notification.find({ type: { $in: ['reminder.checkIn', 'reminder.checkOut', 'attendance.late', 'schedule.changed'] } })
    .select('user type key title body createdAt')
    .lean();
  const remindersStarted = notes.filter((n) => n.type === 'reminder.checkIn').reduce((min, n) => (min && min < n.createdAt ? min : n.createdAt), null);
  // Starts and ends of the day's periods, as the system announced them, and
  // whether it treated the day as a working day at all (a lateness alert to
  // the manager only says that: its minutes may count from a time leave's end)
  const evidenceOf = (user, record) => {
    const starts = new Set();
    const ends = new Set();
    let working = false;
    for (const n of notes) {
      if (n.type === 'reminder.checkIn' && String(n.user) === String(user._id) && n.key.startsWith(`reminder.checkIn:${record.date}:`)) {
        const at = clockOf(n.body);
        if (at) starts.add(at);
      }
      if (n.type === 'attendance.late' && n.key.startsWith(`attendance.late:${record._id}:`)) working = true;
      if (n.type === 'reminder.checkOut' && n.key.startsWith(`reminder.checkOut:${record._id}:`) && !n.title.includes('الممددة')) {
        ends.add(hhmm(Number(n.key.split(':').pop())));
      }
    }
    return { starts, ends, working: working || starts.size > 0 };
  };
  // On a day off that was worked, a period closes 8 hours after its
  // check-in (or at midnight): such an end says nothing about a plan
  const dayOffEnds = (record) =>
    new Set([
      '23:59',
      ...record.workSessions().map((s) => hhmm(Math.floor(+new Date(s.punchIn.time) / 60e3) * 60e3 + 8 * 3600e3)),
    ]);
  const contradicts = (plan, ev, record) => {
    if (plan?.dayOff) return ev.working || [...ev.ends].some((e) => !dayOffEnds(record).has(e));
    if (!ev.starts.size && !ev.ends.size) return false;
    const shifts = planShifts(plan);
    return [...ev.starts].some((s) => !shifts.some((x) => x.start === s)) || [...ev.ends].some((e) => !shifts.some((x) => x.end === e));
  };
  const planFrom = (shifts, timezone) => ({
    start: shifts[0].start,
    end: shifts[shifts.length - 1].end,
    shifts,
    timezone,
    hours: Math.round((shifts.reduce((sum, s) => sum + toMinutes(s.end) - toMinutes(s.start), 0) / 60) * 100) / 100,
    dayOff: false,
  });

  const filter = rebuild ? { role: 'employee' } : { role: 'employee', $or: [{ scheduleHistory: { $exists: false } }, { scheduleHistory: { $size: 0 } }] };
  const users = await User.find(filter);
  const summary = { plans: 0, overtime: 0, histories: 0 };
  for (const user of users) {
    const records = await Attendance.find({ user: user._id }).sort({ date: 1 });
    const current = historyEntry(user);
    const timezone = user.workSchedule?.timezone || APP_TIMEZONE;
    const joined = localDate(user.createdAt);
    console.log(`\n=== ${user.name} <${user.email}> (joined ${joined}, ${records.length} attendance days)`);

    // ---------- 1. Rewritten day plans ----------
    const changes = notes
      .filter((n) => n.type === 'schedule.changed' && String(n.user) === String(user._id))
      .map((n) => n.createdAt)
      .sort((a, b) => a - b);
    const stretches = [{ from: joined, start: new Date(0) }];
    for (const at of changes) {
      const from = localDate(at);
      if (from <= joined) { stretches[0].start = at; continue; }
      if (stretches[stretches.length - 1].from === from) { stretches[stretches.length - 1].start = at; continue; }
      stretches.push({ from, start: at });
    }
    stretches.forEach((s, i) => {
      s.until = stretches[i + 1] ? addDays(stretches[i + 1].from, -1) : null;
      s.end = stretches[i + 1]?.start || new Date(8.64e15);
    });
    const stretchOf = (r) => stretches.find((s) => r.createdAt >= s.start && r.createdAt < s.end) || stretches[0];

    const evidence = new Map(records.map((r) => [String(r._id), evidenceOf(user, r)]));
    const wrong = records.filter((r) => r.schedule?.hours != null && contradicts(r.schedule, evidence.get(String(r._id)), r));
    const sound = records.filter((r) => r.schedule?.hours != null && !wrong.includes(r));
    // Candidate plans: what this employee's sound days and current schedule had
    const candidates = new Map();
    for (const r of sound) if (!r.schedule.dayOff && planShifts(r.schedule).length) candidates.set(JSON.stringify(planShifts(r.schedule)), planShifts(r.schedule));
    for (let w = 0; w < 7; w++) {
      const shifts = current.days.filter((d) => d.day === w).map(({ start, end }) => ({ start, end }));
      if (shifts.length) candidates.set(JSON.stringify(shifts), shifts);
    }
    const repaired = new Map(); // record id -> plan
    for (const r of wrong) {
      // Everything the system said on the same weekday in the same stretch
      const s = stretchOf(r);
      const ev = { starts: new Set(), ends: new Set() };
      for (const o of wrong) {
        if (weekdayOf(o.date) !== weekdayOf(r.date) || stretchOf(o) !== s) continue;
        const e = evidence.get(String(o._id));
        e.starts.forEach((x) => ev.starts.add(x));
        e.ends.forEach((x) => ev.ends.add(x));
      }
      const fits = [...candidates.values()]
        .filter((c) => [...ev.starts].every((x) => c.some((p) => p.start === x)) && [...ev.ends].every((x) => c.some((p) => p.end === x)))
        .map((c) => ({ c, score: c.filter((p) => ev.starts.has(p.start)).length + c.filter((p) => ev.ends.has(p.end)).length }))
        .sort((a, b) => b.score - a.score);
      const said = `system said: starts ${[...evidence.get(String(r._id)).starts].join(',') || '-'}, ends ${[...evidence.get(String(r._id)).ends].join(',') || '-'}`;
      const was = r.schedule.dayOff ? 'OFF' : planShifts(r.schedule).map((x) => `${x.start}-${x.end}`).join('+');
      if (!fits.length || (fits[1] && fits[1].score === fits[0].score)) {
        console.log(`  plan ${r.date}: saved ${was}, ${said} -> NO SAFE FIX (left as is, check by hand)`);
        continue;
      }
      const plan = planFrom(fits[0].c, timezone);
      repaired.set(String(r._id), plan);
      console.log(`  plan ${r.date}: saved ${was}, ${said} -> restore ${plan.shifts.map((x) => `${x.start}-${x.end}`).join('+')}`);
    }

    // ---------- 2. Overtime requests filed from rewritten plans ----------
    const invalid = [];
    for (const o of await Overtime.find({ user: user._id, reason: /^تمديد الوقت/ })) {
      const r = records.find((x) => String(x._id) === String(o.attendance));
      if (!r || !repaired.has(String(r._id)) || localDate(o.createdAt) <= o.date) continue;
      const leaves = await TimeLeave.find({ user: user._id, date: r.date, status: 'Approved' }).lean();
      const m = dayMetrics({ date: r.date, plan: repaired.get(String(r._id)), sessions: r.workSessions(), leaves, now: Date.now() });
      const extra = m.overtimeMinutes + m.earlyArrivalMinutes;
      if (o.requestedHours * 60 > extra + 1) {
        invalid.push(o);
        console.log(`  overtime ${o.date}: ${o.requestedHours} h ${o.status} (filed ${localDate(o.createdAt)}), the restored day shows ${extra} min extra -> ${rejectOvertime ? 'reject' : 'list only (use --reject-invalid-overtime to reject)'}`);
      }
    }

    // ---------- 3. Schedule history ----------
    const planOf = (r) => repaired.get(String(r._id)) || r.schedule;
    const remindedOn = new Set(notes.filter((n) => n.type === 'reminder.checkIn' && String(n.user) === String(user._id)).map((n) => n.key.split(':')[1]));
    const leaveDays = new Set();
    for (const l of await LeaveRequest.find({ user: user._id, status: 'Approved' }).lean().catch(() => [])) {
      for (let d = l.startDate; d <= l.endDate; d = addDays(d, 1)) leaveDays.add(d);
    }
    const weekOf = (entry) =>
      Array.from({ length: 7 }, (_, w) => ({
        off: entry.weeklyOffDays.includes(w),
        shifts: entry.days.filter((d) => d.day === w).map(({ start, end }) => ({ start, end })),
      }));
    const entryOf = (week, from) => ({
      from,
      days: week.flatMap((d, w) => (d.off ? [] : d.shifts.map((s) => ({ day: w, ...s })))),
      weeklyOffDays: week.map((d, w) => (d.off ? w : null)).filter((w) => w !== null),
      timezone: current.timezone,
    });
    const entries = [{ ...current, from: stretches[stretches.length - 1].from }];
    let next = weekOf(current);
    for (let k = stretches.length - 2; k >= 0; k--) {
      const s = stretches[k];
      const last = s.until < yesterday ? s.until : yesterday;
      const dates = [];
      for (let d = s.from; d <= last; d = addDays(d, 1)) dates.push(d);
      const inStretch = records.filter((r) => planOf(r)?.hours != null && stretchOf(r) === s);
      const week = [];
      const working = new Set();
      for (let w = 0; w < 7; w++) {
        const days = inStretch.filter((r) => weekdayOf(r.date) === w);
        if (!days.length) continue;
        const p = planOf(days[days.length - 1]);
        week[w] = { off: !!p.dayOff, shifts: p.dayOff ? [] : planShifts(p) };
        if (!p.dayOff) working.add(w);
      }
      const workingDates = dates.filter((d) => working.has(weekdayOf(d)) && !leaveDays.has(d));
      const attended = workingDates.filter((d) => records.some((r) => r.date === d)).length;
      const regular = workingDates.length > 0 && attended / workingDates.length >= REGULAR_ATTENDANCE;
      const remindedInStretch = dates.some((d) => remindedOn.has(d));
      for (let w = 0; w < 7; w++) {
        if (week[w]) continue;
        const missed = dates.filter((d) => weekdayOf(d) === w && !leaveDays.has(d));
        const watched = missed.filter((d) => remindersStarted && d > localDate(remindersStarted));
        let why = null;
        if (watched.length && remindedInStretch) {
          // Reminders were running: a working day without check-in gets one
          why = watched.some((d) => remindedOn.has(d)) ? null : `no check-in reminder on ${watched.join(', ')}`;
        } else if (missed.length && regular) {
          why = `never attended (${missed.join(', ')}) while ${attended}/${workingDates.length} other working days were`;
        }
        if (why) {
          week[w] = { off: true, shifts: [] };
          console.log(`  history: from ${s.from} weekday ${w} was a day off: ${why}`);
        } else week[w] = next[w];
      }
      entries.unshift({ ...entryOf(week, s.from), inferred: true });
      next = week;
    }
    const history = entries.filter((e, i) => i === 0 || !sameEntry(entries[i - 1], e));
    history[0].from = joined;
    for (const e of history) {
      const text = weekOf(e)
        .map((d, w) => `${w}:${d.off ? 'OFF' : d.shifts.map((x) => `${x.start}-${x.end}`).join('+') || 'flex'}`)
        .join(' ');
      console.log(`  history from ${e.from}${e.inferred ? ' (inferred)' : ''}: ${text}`);
    }

    // What it changes on the monthly sheet (recorded days on their restored plans)
    const sheetOf = async (u, plans) => {
      const from = `${addDays(`${today.slice(0, 8)}01`, -1).slice(0, 8)}01`;
      const recs = records.map((r) => ({ ...r.toObject(), schedule: plans.get(String(r._id)) || r.schedule }));
      const [overtime, leaves, timeLeaves] = await Promise.all([
        Overtime.find({ user: u._id }).lean(),
        LeaveRequest.find({ user: u._id, status: 'Approved' }).lean().catch(() => []),
        TimeLeave.find({ user: u._id, status: { $in: ['Approved', 'Pending'] } }).lean(),
      ]);
      return buildTimesheet({ user: u, records: recs, overtime, leaves, timeLeaves, from: from < joined ? joined : from, to: yesterday, today }).totals;
    };
    const candidate = user.toObject();
    candidate.scheduleHistory = history;
    const before = await sheetOf(user, new Map());
    const after = await sheetOf(candidate, repaired);
    console.log(
      `  sheet: absent ${before.absentDays} -> ${after.absentDays}, worked-off ${before.offWorkedDays} -> ${after.offWorkedDays}, ` +
        `overtime ${before.overtimeMinutes} -> ${after.overtimeMinutes} min, balance ${before.balanceMinutes} -> ${after.balanceMinutes} min`
    );
    const mismatched = records.filter((r) => planOf(r)?.hours != null && !samePlan(planOf(r), dayPlan(candidate, r.date)));
    if (mismatched.length) console.log(`  note: days whose plan differs from the history: ${mismatched.map((r) => r.date).join(', ')}`);

    if (!apply) continue;
    for (const r of records) {
      const plan = repaired.get(String(r._id));
      if (!plan) continue;
      r.adoptLegacySession();
      r.correctPlan(plan, { reason: REPAIR_REASON });
      await refreshDay(r);
      await r.save();
      summary.plans += 1;
    }
    if (rejectOvertime) {
      for (const o of invalid) {
        o.status = 'Rejected';
        o.reviewRemarks = [o.reviewRemarks, OVERTIME_NOTE].filter(Boolean).join(' — ');
        o.reviewedAt = new Date();
        await o.save();
        summary.overtime += 1;
      }
    }
    user.scheduleHistory = history.map((e) => ({ ...e, setAt: new Date() }));
    user.$locals.historyRewrite = true;
    await user.save();
    summary.histories += 1;
  }
  console.log(
    apply
      ? `\nSaved: ${summary.plans} day plan(s) restored, ${summary.overtime} overtime request(s) rejected, ${summary.histories} schedule histories.`
      : '\nDry run: nothing was saved. Run with --apply to save.'
  );
  await mongoose.disconnect();
};

main().catch((err) => {
  console.error(`Schedule repair failed: ${err.message}`);
  process.exit(1);
});
