const User = require('../models/User');
const Attendance = require('../models/Attendance');
const Overtime = require('../models/Overtime');
const TimeLeave = require('../models/TimeLeave');
const Message = require('../models/Message');
const LeaveRequest = require('../models/LeaveRequest');
const LeaveAttachment = require('../models/LeaveAttachment');
const LeaveBalanceEntry = require('../models/LeaveBalanceEntry');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { createUserAccount, isFirstSetup, profileFrom } = require('../utils/userAccount');
const { historyEntry, recordScheduleChange, sameEntry, weeklyHours, workSettingsFrom } = require('../utils/schedule');
const { recountLeaves } = require('../utils/leaves');
const { addDays, todayLocal } = require('../utils/dateUtils');
const logger = require('../config/logger');
const notifyEvents = require('../utils/notifyEvents');

const MAX_USERS = 5000;

// What the employee sees as their schedule, to tell them when it changes
const scheduleOf = (user) =>
  JSON.stringify([weeklyHours(user), [...(user.weeklyOffDays || [])].sort(), !!user.allowMultiplePunches]);

// @desc  Get all users (admin) with optional role filter
// @route GET /api/users
// @access Private (admin)
const getAllUsers = asyncHandler(async (req, res) => {
  const { role } = req.query;
  const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
  // Everyone by default: the users page and the manager pickers list them all
  const limit = Math.min(Math.max(1, Math.floor(Number(req.query.limit)) || MAX_USERS), MAX_USERS);
  const query = {};
  if (role) query.role = role;

  const users = await User.find(query)
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);
  const total = await User.countDocuments(query);

  res.json({ success: true, count: users.length, total, users: users.map((u) => u.toSafeObject()) });
});

// @desc  Admin adds a new user (employee, manager or admin) without signing in as them
// @route POST /api/users
// @access Private (admin)
const createUser = asyncHandler(async (req, res) => {
  const user = await createUserAccount(req.body, { ...workSettingsFrom(req.body), ...(await profileFrom(req.body)) });
  res.status(201).json({ success: true, user: user.toSafeObject() });
});

// @desc  Get list of managers/admins (used by signup form to assign a manager)
// @route GET /api/users/managers
// @access Public
//        `firstSetup`: no admin yet, so the signup form may offer every role
const getManagersList = asyncHandler(async (req, res) => {
  const managers = await User.find({ role: { $in: ['manager', 'admin'] }, isActive: true }).select('name role');
  res.json({ success: true, managers, firstSetup: await isFirstSetup() });
});

// @desc  Get the logged-in manager's team members
// @route GET /api/users/team
// @access Private (manager, admin)
const getMyTeam = asyncHandler(async (req, res) => {
  const team = await User.find({ manager: req.user._id });
  res.json({ success: true, count: team.length, team: team.map((u) => u.toSafeObject()) });
});

// @desc  Admin updates a user's role, manager assignment, active state,
//        working hours, days off, the multiple check-in exception, or HR
//        details (employee number, department, job title)
// @route PATCH /api/users/:id
// @access Private (admin)
const updateUser = asyncHandler(async (req, res) => {
  const { role, managerId, isActive } = req.body;
  const user = await User.findById(req.params.id);
  if (!user) throw new ApiError(404, 'المستخدم غير موجود');

  // An admin locking themselves out could leave the system with no admin at all.
  if (user._id.equals(req.user._id) && (isActive === false || (role && role !== 'admin'))) {
    throw new ApiError(400, 'لا يمكنك تعطيل حسابك أو إزالة صلاحية المسؤول عن نفسك. اطلب ذلك من مسؤول آخر.');
  }

  if (managerId) {
    const manager = await User.exists({ _id: managerId, role: { $in: ['manager', 'admin'] } });
    if (!manager || user._id.equals(managerId)) throw new ApiError(400, 'المدير المحدد غير صحيح');
  }

  const today = todayLocal();
  const scheduleBefore = scheduleOf(user);
  const previous = historyEntry(user);
  if (role) user.role = role;
  if (managerId !== undefined) user.manager = managerId || null;
  if (isActive !== undefined) user.isActive = isActive;
  user.set(workSettingsFrom(req.body));
  for (const [field, value] of Object.entries(await profileFrom(req.body, user._id))) user.set(field, value);

  // A new schedule (hours or days off) is in force from `effectiveFrom`:
  // today or a later date, never a past day. Recorded days are never touched
  // (their plan is locked, models/Attendance.js), so if the employee already
  // checked in today the change starts tomorrow. `applyFrom` (sent by older
  // app versions to apply a schedule to past days) is ignored on purpose.
  const hoursOrDaysOff = req.body.workSchedule !== undefined || req.body.weeklyOffDays !== undefined;
  const changed = hoursOrDaysOff && !sameEntry(previous, historyEntry(user));
  const requested = req.body.effectiveFrom || today;
  const recordedToday = requested === today && (await Attendance.exists({ user: user._id, date: today }));
  const effectiveFrom = recordedToday ? addDays(today, 1) : requested;
  const dated = changed || (hoursOrDaysOff && !!req.body.effectiveFrom);
  if (dated) recordScheduleChange(user, previous, effectiveFrom, req.user._id);

  await user.save();
  let recountedLeaves = [];
  if (dated) {
    // Leave requests count their working days again (only days from the
    // change on can differ: the schedule before it is unchanged)
    recountedLeaves = await recountLeaves(user, effectiveFrom);
    logger.info(
      `${req.user.email} set the schedule of ${user.email} from ${effectiveFrom}` +
        (recordedToday ? ' (checked in today: today keeps its plan)' : '') +
        `; ${recountedLeaves.length} leave request(s) recounted; no recorded day changed`
    );
  }
  if (scheduleOf(user) !== scheduleBefore) await notifyEvents.scheduleChanged(user, req.user);
  res.json({
    success: true,
    user: user.toSafeObject(),
    effectiveFrom: dated ? effectiveFrom : null,
    // The employee had checked in today: today stays on the old plan
    keptToday: dated && !!recordedToday,
    recountedLeaves: recountedLeaves.map((r) => ({ number: r.number, days: r.days })),
  });
});

// @desc  Admin clears a user's face print; they register it again at their next check-in
// @route PATCH /api/users/:id/reset-face
// @access Private (admin)
const resetFace = asyncHandler(async (req, res) => {
  const user = await User.findByIdAndUpdate(
    req.params.id,
    { $set: { faceDescriptor: null, faceEnrolledAt: null } },
    { new: true }
  );
  if (!user) throw new ApiError(404, 'المستخدم غير موجود');
  res.json({ success: true, user: user.toSafeObject() });
});

// @desc  Admin frees a user's registered device (new phone, cleared browser);
//        their next sign-in registers the device they use then
// @route PATCH /api/users/:id/reset-device
// @access Private (admin)
const resetDevice = asyncHandler(async (req, res) => {
  const user = await User.findByIdAndUpdate(
    req.params.id,
    { $set: { deviceIdHash: null, deviceLabel: null, deviceRegisteredAt: null } },
    { new: true }
  );
  if (!user) throw new ApiError(404, 'المستخدم غير موجود');
  // The old phone may change hands: it stops receiving this user's push messages
  await notifyEvents.deviceReset(user._id);
  res.json({ success: true, user: user.toSafeObject() });
});

// @desc  Admin sets a new password for a user. Sessions opened with the old
//        password stop working right away (see protect).
// @route PATCH /api/users/:id/password
// @access Private (admin)
const changePassword = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw new ApiError(404, 'المستخدم غير موجود');

  user.password = req.body.password;
  user.passwordChangedAt = new Date();
  await user.save();
  res.json({ success: true, user: user.toSafeObject() });
});

// @desc  Admin deletes an account together with its attendance and overtime
//        records. Employees reporting to it move to `transferTo` (required
//        when there are any). Use deactivation instead to keep the records.
// @route DELETE /api/users/:id?transferTo=<managerId>
// @access Private (admin)
const deleteUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw new ApiError(404, 'المستخدم غير موجود');
  if (user._id.equals(req.user._id)) {
    throw new ApiError(400, 'لا يمكنك حذف حسابك بنفسك. اطلب ذلك من مسؤول آخر.');
  }

  const teamSize = await User.countDocuments({ manager: user._id });
  let transferTo = null;
  if (teamSize > 0) {
    const { transferTo: transferId } = req.query;
    transferTo =
      transferId && !user._id.equals(transferId)
        ? await User.findOne({ _id: transferId, role: { $in: ['manager', 'admin'] } })
        : null;
    if (!transferTo) {
      throw new ApiError(409, `يتبع لهذا المستخدم ${teamSize} من الموظفين. اختر مديراً يُنقلون إليه قبل حذف الحساب.`);
    }
    await User.updateMany({ manager: user._id }, { $set: { manager: transferTo._id } });
  }

  const overtime = await Overtime.deleteMany({ user: user._id });
  const attendance = await Attendance.deleteMany({ user: user._id });
  await TimeLeave.deleteMany({ user: user._id });
  // Leave requests, their files and balance lines (no-ops before the leave section is set up)
  await LeaveRequest.deleteMany({ user: user._id });
  await LeaveAttachment.deleteMany({ owner: user._id });
  await LeaveBalanceEntry.deleteMany({ user: user._id });
  await Message.updateMany({}, { $pull: { recipients: user._id, reads: { user: user._id } } });
  // Records this user reviewed stay, without pointing at a deleted account
  await Overtime.updateMany({ reviewedBy: user._id }, { $set: { reviewedBy: null } });
  await TimeLeave.updateMany({ reviewedBy: user._id }, { $set: { reviewedBy: null } });
  // Leave decisions keep the reviewer's name as written then
  await LeaveRequest.updateMany({ reviewedBy: user._id }, { $set: { reviewedBy: null } });
  await notifyEvents.userDeleted(user._id);
  await user.deleteOne();

  res.json({
    success: true,
    deleted: { attendance: attendance.deletedCount, overtime: overtime.deletedCount },
    transferred: teamSize,
  });
});

module.exports = {
  getAllUsers,
  createUser,
  getManagersList,
  getMyTeam,
  updateUser,
  resetDevice,
  resetFace,
  changePassword,
  deleteUser,
};
