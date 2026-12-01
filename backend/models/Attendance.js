const mongoose = require('mongoose');

const punchSchema = new mongoose.Schema(
  {
    time: { type: Date },
    // How close the face print was to the employee's; no image is kept
    faceDistance: { type: Number },
    location: {
      lat: { type: Number },
      lng: { type: Number },
      accuracy: { type: Number }, // meters, as reported by the device
      distance: { type: Number }, // meters from the office (when configured)
    },
    // Closed by the system at the period's closing time: nobody checked out
    auto: { type: Boolean },
    // Time set or corrected by an admin (see `edits` for who and why)
    manual: { type: Boolean },
    // The approved time leave this check-out started / check-in ended
    leave: { type: mongoose.Schema.Types.ObjectId, ref: 'TimeLeave' },
  },
  { _id: false }
);

// One admin correction of a day's times, kept as an audit trail
const editSchema = new mongoose.Schema(
  {
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    at: { type: Date },
    reason: { type: String },
    before: [{ in: Date, out: Date, _id: false }],
    after: [{ in: Date, out: Date, _id: false }],
  },
  { _id: false }
);

const sessionSchema = new mongoose.Schema(
  {
    punchIn: punchSchema,
    punchOut: punchSchema,
    // Pressed "extend": the period now runs until the employee checks out.
    // extendedFrom is the end it had before, where extra time starts.
    extendedAt: { type: Date },
    extendedFrom: { type: Date },
    // Extensions of a fixed length, from before they became open-ended
    extendedUntil: { type: Date },
    extendReason: { type: String },
  },
  { _id: false }
);

const shiftSchema = new mongoose.Schema({ start: String, end: String }, { _id: false });

const attendanceSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    // Store the calendar date (server local, YYYY-MM-DD) so we can enforce
    // one attendance record per user per day.
    date: { type: String, required: true },

    // Every check-in/check-out pair of the day. Most staff have one; staff
    // allowed multiple punches can have several (see utils/schedule.js).
    sessions: [sessionSchema],
    // Summary of the day: first check-in and last check-out (none while a
    // period is open). Records saved before `sessions` existed keep their
    // only pair here.
    punchIn: punchSchema,
    punchOut: punchSchema,

    totalHours: { type: Number, default: 0 },
    status: {
      type: String,
      // OnLeave: a day of an approved leave (مجاز), nothing counted
      enum: ['Incomplete', 'Completed', 'Absent', 'OnLeave'],
      default: 'Incomplete',
    },

    // The employee's plan for this day, copied at the first check-in (or
    // when an admin records the day) from the schedule in force that day.
    // LOCKED from then on: a later change of the employee's schedule never
    // rewrites it (see the guard below); only correctPlan() can, with a
    // reason, and the change is kept in planCorrections.
    // start/end are the first and last times of its work periods.
    schedule: {
      start: { type: String },
      end: { type: String },
      shifts: { type: [shiftSchema], default: undefined },
      timezone: { type: String },
      hours: { type: Number },
      dayOff: { type: Boolean },
    },
    // Minute counts of the day, see utils/dayMetrics.js: what is left after
    // the day's extra time made up its lateness / early leave (the offset)
    lateMinutes: { type: Number, default: 0 },
    earlyLeaveMinutes: { type: Number, default: 0 },
    earlyArrivalMinutes: { type: Number, default: 0 }, // worked before the period's start
    overtimeMinutes: { type: Number, default: 0 }, // worked outside the planned periods (after the end, days off)
    leaveMinutes: { type: Number, default: 0 }, // excused by approved time leaves
    shortMinutes: { type: Number, default: 0 }, // stepped out without a time leave, or a period not attended
    compensatedMinutes: { type: Number, default: 0 }, // extra time that made up time owed the same day
    // Checked in during مجاز time (a leave day, an approved time leave): not counted
    ignoredMinutes: { type: Number, default: 0 },
    // The approved leave (إجازة) this day is part of: the day is مجاز and
    // its punches count for nothing (utils/attendanceDay.js refreshDay)
    leaveDay: {
      type: new mongoose.Schema(
        { request: { type: mongoose.Schema.Types.ObjectId, ref: 'LeaveRequest' }, number: String, typeName: String },
        { _id: false }
      ),
      default: null,
    },
    // The counts before the offset
    actual: {
      lateMinutes: { type: Number },
      earlyLeaveMinutes: { type: Number },
      earlyArrivalMinutes: { type: Number },
      overtimeMinutes: { type: Number },
      shortMinutes: { type: Number },
    },
    // Version of the day rules the counts above were saved with (utils/dayMetrics.js)
    calcVersion: { type: Number },
    // When the open period ends if nobody checks out: it is closed at this
    // time, a few minutes later (see utils/attendanceDay.js); null once closed
    autoCloseAt: { type: Date, default: null },
    missedPunchOut: { type: Boolean, default: false },
    edits: { type: [editSchema], default: undefined },

    overtimeRequested: { type: Boolean, default: false },
    overtime: { type: mongoose.Schema.Types.ObjectId, ref: 'Overtime', default: null },
    // Every correction of the locked plan above: who, when, why, and the plan before
    planCorrections: {
      type: [
        new mongoose.Schema(
          {
            at: { type: Date },
            by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
            reason: { type: String },
            before: { start: String, end: String, shifts: [shiftSchema], timezone: String, hours: Number, dayOff: Boolean },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
  },
  // A double-tapped punch must not add two periods: the second save fails
  { timestamps: true, optimisticConcurrency: true }
);

// ---------- The plan lock ----------
// A recorded day keeps the plan it was recorded on. Changing an employee's
// schedule (or anything else) must never rewrite it: that turned working
// Saturdays into "days off worked" and their hours into overtime. Enforced
// here, on every save and update, whatever code path tries it.
const planKey = (plan) => {
  if (!plan || (plan.hours == null && !plan.shifts?.length && !plan.start)) return 'none';
  return JSON.stringify([
    !!plan.dayOff,
    (plan.shifts || []).map((s) => [s.start, s.end]),
    plan.start || null,
    plan.end || null,
    plan.hours ?? null,
    plan.timezone || null,
  ]);
};
const planLockedError = () =>
  Object.assign(new Error('دوام هذا اليوم مقفل: لا يتغير بعد تسجيله، ولا يطبَّق عليه أي تعديل لجدول الدوام'), {
    statusCode: 409,
    name: 'PlanLockedError',
  });

attendanceSchema.post('init', function () {
  this.$locals.planAtLoad = planKey(this.schedule);
});

attendanceSchema.pre('save', function (next) {
  // A record saved before plans were kept may get its first one
  if (this.isNew || this.$locals.planCorrection || this.$locals.planAtLoad === 'none') return next();
  if (planKey(this.schedule) !== this.$locals.planAtLoad) return next(planLockedError());
  next();
});

// Once saved, the plan is locked for the rest of the request too
attendanceSchema.post('save', function () {
  this.$locals.planAtLoad = planKey(this.schedule);
  this.$locals.planCorrection = false;
});

// Updates that bypass documents (updateOne, findOneAndUpdate...) can't touch it either
const touchesPlan = (update) =>
  !!update &&
  Object.entries(update).some(([key, value]) =>
    key.startsWith('$') ? value && Object.keys(value).some((k) => k === 'schedule' || k.startsWith('schedule.')) : key === 'schedule' || key.startsWith('schedule.')
  );
attendanceSchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne'], function (next) {
  if (touchesPlan(this.getUpdate()) && !this.getOptions().planCorrection) return next(planLockedError());
  next();
});

// The only way to change a recorded day's plan: an explicit correction with
// a reason (e.g. repairing a day another tool rewrote), kept in planCorrections
attendanceSchema.methods.correctPlan = function (plan, { by = null, reason }) {
  if (!reason) throw new Error('A plan correction needs a reason');
  const before = this.schedule?.toObject ? this.schedule.toObject() : this.schedule;
  this.planCorrections = [...(this.planCorrections || []), { at: new Date(), by, reason, before }];
  this.schedule = plan;
  this.$locals.planCorrection = true;
};

// One attendance record per user per calendar day
attendanceSchema.index({ user: 1, date: 1 }, { unique: true });
// Finds periods whose closing time has passed; only open periods are indexed
attendanceSchema.index({ autoCloseAt: 1 }, { partialFilterExpression: { autoCloseAt: { $type: 'date' } } });

// The day's work periods, including the single pair of an older record
attendanceSchema.methods.workSessions = function () {
  if (this.sessions?.length) return this.sessions;
  return this.punchIn?.time ? [{ punchIn: this.punchIn, punchOut: this.punchOut }] : [];
};

// Moves an older record's pair into `sessions` before a new punch is added
attendanceSchema.methods.adoptLegacySession = function () {
  if (this.sessions.length || !this.punchIn?.time) return;
  const pair = { punchIn: this.punchIn.toObject() };
  if (this.punchOut?.time) pair.punchOut = this.punchOut.toObject();
  this.sessions.push(pair);
};

module.exports = mongoose.model('Attendance', attendanceSchema);
