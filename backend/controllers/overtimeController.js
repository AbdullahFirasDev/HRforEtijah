const Overtime = require('../models/Overtime');
const Attendance = require('../models/Attendance');
const User = require('../models/User');
const asyncHandler = require('../utils/asyncHandler');
const ApiError = require('../utils/ApiError');
const { todayLocal } = require('../utils/dateUtils');
const notifyEvents = require('../utils/notifyEvents');
const { refreshDay } = require('../utils/attendanceDay');

const todayStr = todayLocal;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// e.g. "1 س 20 د"
const minutesText = (minutes) => {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h && `${h} س`, (m || !h) && `${m} د`].filter(Boolean).join(' ');
};

// The extra time a day's record shows (after its lateness was made up)
const extraMinutesOf = (attendance) => (attendance.overtimeMinutes || 0) + (attendance.earlyArrivalMinutes || 0);

// Can `hours` of overtime be asked for on this day's record? Never on a day
// of an approved leave (مجاز); on a finished day, no more than the extra time
// the punches show. Counts the day by the current rules first.
const checkOvertimeDay = async (attendance, hours) => {
  attendance.adoptLegacySession();
  await refreshDay(attendance);
  if (attendance.leaveDay?.request) {
    throw new ApiError(
      400,
      `يوم ${attendance.date} ضمن إجازة معتمدة («${attendance.leaveDay.typeName}» رقم ${attendance.leaveDay.number})، فهو مجاز ولا يُحتسب فيه عمل إضافي`
    );
  }
  if (attendance.date < todayStr()) {
    const extra = extraMinutesOf(attendance);
    // One minute of slack for hours written with two decimals
    if (hours * 60 > extra + 1) {
      throw new ApiError(
        400,
        extra
          ? `سجلّ حضورك في ${attendance.date} يُظهر وقتاً إضافياً ${minutesText(extra)} فقط (بعد تعويض أي تأخير في اليوم نفسه)، فلا يمكن طلب أكثر منه`
          : `سجلّ حضورك في ${attendance.date} لا يُظهر وقتاً إضافياً (بعد تعويض أي تأخير في اليوم نفسه)`
      );
    }
  }
};

// What a reviewer needs next to each request: the extra time the day's
// punches show, and whether the day is مجاز
const withRecorded = (requests, records) => {
  const byId = new Map(records.map((r) => [String(r._id), r]));
  return requests.map((o) => {
    const r = byId.get(String(o.attendance));
    return {
      ...o.toObject(),
      recordedExtraMinutes: r ? extraMinutesOf(r) : null,
      onLeaveDay: !!r?.leaveDay?.request,
    };
  });
};
const recordsFor = (requests) =>
  Attendance.find({ _id: { $in: requests.map((o) => o.attendance) } })
    .select('overtimeMinutes earlyArrivalMinutes leaveDay')
    .lean();

// @desc  Employee requests overtime for a given day's attendance (defaults to today)
// @route POST /api/overtime/request
// @access Private (employee)
const requestOvertime = asyncHandler(async (req, res) => {
  const { requestedHours, reason } = req.body;
  const date = req.body.date || todayStr();

  if (!requestedHours || requestedHours <= 0) {
    throw new ApiError(400, 'عدد الساعات يجب أن يكون رقماً أكبر من صفر');
  }
  if (!reason || !reason.trim()) {
    throw new ApiError(400, 'يجب كتابة سبب طلب العمل الإضافي');
  }
  if (!DATE_RE.test(date)) {
    throw new ApiError(400, 'صيغة التاريخ غير صحيحة');
  }
  if (date > todayStr()) {
    throw new ApiError(400, 'لا يمكن طلب عمل إضافي لتاريخ مستقبلي');
  }

  const attendance = await Attendance.findOne({ user: req.user._id, date });
  if (!attendance || !attendance.punchIn?.time) {
    throw new ApiError(400, 'لا يوجد تسجيل حضور لك في هذا التاريخ، ويجب تسجيل الحضور قبل طلب العمل الإضافي');
  }
  if (attendance.overtimeRequested) {
    throw new ApiError(409, 'يوجد طلب عمل إضافي لهذا التاريخ مسبقاً');
  }
  await checkOvertimeDay(attendance, requestedHours);

  const overtime = await Overtime.create({
    user: req.user._id,
    attendance: attendance._id,
    date,
    requestedHours,
    reason,
  });

  attendance.overtimeRequested = true;
  attendance.overtime = overtime._id;
  await attendance.save();
  await notifyEvents.overtimeRequested(overtime, req.user);

  res.status(201).json({ success: true, overtime });
});

// @desc  Employee edits their own overtime request while it is still Pending
// @route PATCH /api/overtime/:id
// @access Private (owner)
const updateOvertime = asyncHandler(async (req, res) => {
  const { requestedHours, reason, date } = req.body;

  const overtime = await Overtime.findById(req.params.id);
  if (!overtime) throw new ApiError(404, 'طلب العمل الإضافي غير موجود');
  if (String(overtime.user) !== String(req.user._id)) {
    throw new ApiError(403, 'يمكنك تعديل طلباتك فقط');
  }
  if (overtime.status !== 'Pending') {
    throw new ApiError(409, 'يمكن تعديل الطلبات التي ما زالت قيد الانتظار فقط');
  }

  if (requestedHours !== undefined) {
    if (!requestedHours || requestedHours <= 0) {
      throw new ApiError(400, 'عدد الساعات يجب أن يكون رقماً أكبر من صفر');
    }
    overtime.requestedHours = requestedHours;
  }
  if (reason !== undefined) {
    if (!reason.trim()) {
      throw new ApiError(400, 'يجب كتابة سبب طلب العمل الإضافي');
    }
    overtime.reason = reason;
  }

  if (date !== undefined && date !== overtime.date) {
    if (!DATE_RE.test(date)) {
      throw new ApiError(400, 'صيغة التاريخ غير صحيحة');
    }
    if (date > todayStr()) {
      throw new ApiError(400, 'لا يمكن طلب عمل إضافي لتاريخ مستقبلي');
    }

    const newAttendance = await Attendance.findOne({ user: req.user._id, date });
    if (!newAttendance || !newAttendance.punchIn?.time) {
      throw new ApiError(400, 'لا يوجد تسجيل حضور لك في هذا التاريخ، ويجب تسجيل الحضور قبل طلب العمل الإضافي');
    }
    if (newAttendance.overtimeRequested && String(newAttendance._id) !== String(overtime.attendance)) {
      throw new ApiError(409, 'يوجد طلب عمل إضافي لهذا التاريخ مسبقاً');
    }
    // Before anything is moved
    await checkOvertimeDay(newAttendance, overtime.requestedHours);

    const oldAttendance = await Attendance.findById(overtime.attendance);
    if (oldAttendance && String(oldAttendance._id) !== String(newAttendance._id)) {
      oldAttendance.overtimeRequested = false;
      oldAttendance.overtime = null;
      await oldAttendance.save();
    }

    newAttendance.overtimeRequested = true;
    newAttendance.overtime = overtime._id;
    await newAttendance.save();

    overtime.date = date;
    overtime.attendance = newAttendance._id;
  } else if (requestedHours !== undefined) {
    // New hours on the same day
    const day = await Attendance.findById(overtime.attendance);
    if (day) await checkOvertimeDay(day, overtime.requestedHours);
  }

  await overtime.save();
  res.json({ success: true, overtime });
});

// @desc  Get my own overtime requests
// @route GET /api/overtime/me
// @access Private
const getMyOvertime = asyncHandler(async (req, res) => {
  const requests = await Overtime.find({ user: req.user._id }).sort({ createdAt: -1 });
  res.json({ success: true, count: requests.length, requests });
});

// @desc  Get pending overtime requests for manager's team (or all, for admin)
// @route GET /api/overtime/pending
// @access Private (manager, admin)
const getPendingOvertime = asyncHandler(async (req, res) => {
  let userFilter = {};
  if (req.user.role === 'manager') {
    const team = await User.find({ manager: req.user._id }).select('_id');
    userFilter = { user: { $in: team.map((u) => u._id) } };
  }

  const requests = await Overtime.find({ status: 'Pending', ...userFilter })
    .populate('user', 'name email role manager')
    .sort({ createdAt: -1 });

  res.json({ success: true, count: requests.length, requests: withRecorded(requests, await recordsFor(requests)) });
});

// @desc  Get all overtime requests (any status) visible to this manager/admin
// @route GET /api/overtime/all
// @access Private (manager, admin)
const getAllOvertimeForReviewer = asyncHandler(async (req, res) => {
  let userFilter = {};
  if (req.user.role === 'manager') {
    const team = await User.find({ manager: req.user._id }).select('_id');
    userFilter = { user: { $in: team.map((u) => u._id) } };
  }

  const requests = await Overtime.find({ ...userFilter })
    .populate('user', 'name email role manager')
    .sort({ createdAt: -1 });

  res.json({ success: true, count: requests.length, requests: withRecorded(requests, await recordsFor(requests)) });
});

// @desc  Approve or reject an overtime request
// @route PATCH /api/overtime/:id/review
// @access Private (manager, admin)
const reviewOvertime = asyncHandler(async (req, res) => {
  const { status, reviewRemarks } = req.body;
  if (!['Approved', 'Rejected'].includes(status)) {
    throw new ApiError(400, 'الحالة يجب أن تكون "مقبول" أو "مرفوض"');
  }

  const overtime = await Overtime.findById(req.params.id).populate('user', 'manager');
  if (!overtime) throw new ApiError(404, 'طلب العمل الإضافي غير موجود');

  if (req.user.role === 'manager' && String(overtime.user.manager) !== String(req.user._id)) {
    throw new ApiError(403, 'يمكنك مراجعة طلبات أعضاء فريقك فقط');
  }
  if (overtime.status !== 'Pending') {
    throw new ApiError(409, 'تمت مراجعة هذا الطلب مسبقاً');
  }
  if (status === 'Approved') {
    const day = await Attendance.findById(overtime.attendance).select('leaveDay date').lean();
    if (day?.leaveDay?.request) {
      throw new ApiError(409, `يوم ${day.date} ضمن إجازة معتمدة للموظف (مجاز)، فلا يُعتمد فيه عمل إضافي. ارفض الطلب، أو ألغِ الإجازة أولاً إن كان قد عمل فعلاً.`);
    }
  }

  overtime.status = status;
  overtime.reviewRemarks = reviewRemarks || '';
  overtime.reviewedBy = req.user._id;
  overtime.reviewedAt = new Date();
  await overtime.save();
  await notifyEvents.overtimeReviewed(overtime, req.user);

  res.json({ success: true, overtime });
});

module.exports = {
  requestOvertime,
  updateOvertime,
  getMyOvertime,
  getPendingOvertime,
  getAllOvertimeForReviewer,
  reviewOvertime,
};
