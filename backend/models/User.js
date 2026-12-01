const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { weeklyHours } = require('../utils/schedule');
const { todayLocal } = require('../utils/dateUtils');

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: [true, 'الاسم مطلوب'], trim: true },
    email: {
      type: String,
      required: [true, 'البريد الإلكتروني مطلوب'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, 'صيغة البريد الإلكتروني غير صحيحة'],
    },
    password: {
      type: String,
      required: [true, 'كلمة المرور مطلوبة'],
      minlength: [6, 'كلمة المرور يجب أن تكون 6 أحرف على الأقل'],
      select: false,
    },
    role: {
      type: String,
      enum: ['employee', 'manager', 'admin'],
      default: 'employee',
    },
    // Employees are assigned to a manager so managers can view "team" data
    manager: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    isActive: { type: Boolean, default: true },
    // Optional HR details an admin fills in (shown on leave requests and
    // reports). Absent on accounts created before they existed.
    employeeNumber: { type: String, trim: true, maxlength: 40 },
    department: { type: String, trim: true, maxlength: 80 },
    jobTitle: { type: String, trim: true, maxlength: 80 },
    // The one device allowed to sign in (see utils/device.js). Set on the
    // first sign-in; an admin can reset it when the employee changes phone.
    deviceIdHash: { type: String, default: null, select: false },
    deviceLabel: { type: String, default: null },
    deviceRegisteredAt: { type: Date, default: null },
    // Encrypted face print checked at every punch (see utils/faceData.js).
    // Registered once by the employee; an admin can reset it.
    faceDescriptor: { type: String, default: null, select: false },
    faceEnrolledAt: { type: Date, default: null },
    // Set when an admin changes the password; older sessions are rejected
    passwordChangedAt: { type: Date, default: null },
    // Set by an admin (see utils/schedule.js): hours for each working day.
    // A day without hours has no fixed time. start/end hold the single
    // schedule of users saved before per-day hours existed.
    workSchedule: {
      days: [
        new mongoose.Schema(
          { day: { type: Number, min: 0, max: 6 }, start: String, end: String },
          { _id: false }
        ),
      ],
      start: { type: String, default: null },
      end: { type: String, default: null },
      timezone: { type: String, default: null },
    },
    weeklyOffDays: { type: [Number], default: [] },
    // Every schedule the employee has had, each in force from its date until
    // the next one's (see utils/schedule.js scheduleAt), so a change never
    // rewrites the days before it. The fields above hold the latest entry.
    scheduleHistory: [
      new mongoose.Schema(
        {
          from: { type: String, required: true }, // YYYY-MM-DD, office calendar
          days: [new mongoose.Schema({ day: Number, start: String, end: String }, { _id: false })],
          weeklyOffDays: { type: [Number], default: [] },
          timezone: { type: String, default: null },
          setBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
          setAt: { type: Date, default: null },
          // Worked out from the attendance records by utils/scheduleHistoryMigrate.js
          inferred: { type: Boolean },
        },
        { _id: false }
      ),
    ],
    allowMultiplePunches: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// ---------- The schedule history lock ----------
// What was in force on a past day is history: a schedule change only ever
// takes effect from today on (utils/schedule.js recordScheduleChange), and
// entries for past dates can't be changed or removed by any code path. The
// one exception is the one-off repair (utils/scheduleHistoryMigrate.js),
// which sets $locals.historyRewrite.
const pastEntriesKey = (user, today) =>
  JSON.stringify(
    [...(user.scheduleHistory || [])]
      .filter((e) => e.from < today)
      .sort((a, b) => (a.from < b.from ? -1 : 1))
      .map((e) => [e.from, (e.days || []).map((d) => [d.day, d.start, d.end]), [...(e.weeklyOffDays || [])].sort()])
  );
const topKey = (user) =>
  JSON.stringify([weeklyHours(user).map((d) => [d.day, d.start, d.end]), [...(user.weeklyOffDays || [])].sort()]);

userSchema.post('init', function () {
  this.$locals.historyAtLoad = pastEntriesKey(this, todayLocal());
  this.$locals.hadHistory = !!this.scheduleHistory?.length;
  this.$locals.topAtLoad = topKey(this);
});

userSchema.pre('save', function (next) {
  if (this.isNew || this.$locals.historyRewrite || !this.isModified('scheduleHistory')) return next();
  const today = todayLocal();
  if (pastEntriesKey(this, today) === this.$locals.historyAtLoad) return next();
  // A first history: its past entry must be the schedule the user had until now
  const past = [...this.scheduleHistory].filter((e) => e.from < today);
  const seed =
    !this.$locals.hadHistory &&
    past.length === 1 &&
    JSON.stringify([(past[0].days || []).map((d) => [d.day, d.start, d.end]), [...(past[0].weeklyOffDays || [])].sort()]) ===
      this.$locals.topAtLoad;
  if (seed) return next();
  next(
    Object.assign(new Error('لا يمكن تعديل الدوام الذي كان سارياً في أيام مضت؛ التعديل يسري من اليوم فصاعداً فقط'), {
      statusCode: 409,
      name: 'HistoryLockedError',
    })
  );
});

userSchema.post('save', function () {
  this.$locals.historyAtLoad = pastEntriesKey(this, todayLocal());
  this.$locals.hadHistory = !!this.scheduleHistory?.length;
  this.$locals.topAtLoad = topKey(this);
});

userSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

userSchema.methods.matchPassword = async function (enteredPassword) {
  return bcrypt.compare(enteredPassword, this.password);
};

userSchema.methods.toSafeObject = function () {
  return {
    id: this._id,
    name: this.name,
    email: this.email,
    role: this.role,
    manager: this.manager,
    isActive: this.isActive,
    employeeNumber: this.employeeNumber || null,
    department: this.department || null,
    jobTitle: this.jobTitle || null,
    device: this.deviceRegisteredAt ? { label: this.deviceLabel, registeredAt: this.deviceRegisteredAt } : null,
    faceEnrolledAt: this.faceEnrolledAt || null,
    workSchedule: { days: weeklyHours(this) },
    weeklyOffDays: this.weeklyOffDays || [],
    // Oldest first; the last entry is the schedule above
    scheduleHistory: [...(this.scheduleHistory || [])]
      .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
      .map((e) => ({
        from: e.from,
        days: (e.days || []).map(({ day, start, end }) => ({ day, start, end })),
        weeklyOffDays: e.weeklyOffDays || [],
        inferred: !!e.inferred,
        setAt: e.setAt || null,
      })),
    allowMultiplePunches: !!this.allowMultiplePunches,
    createdAt: this.createdAt,
  };
};

module.exports = mongoose.model('User', userSchema);
