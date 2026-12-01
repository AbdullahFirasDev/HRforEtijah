import { useState } from 'react';
import { useSelector } from 'react-redux';
import { selectCurrentUser } from '../features/auth/authSlice';
import { useGetTimesheetQuery, useGetTimesheetSummaryQuery } from '../features/api/timesheetApi';
import PageHeader from '../components/PageHeader';
import DataTable from '../components/DataTable';
import Loading from '../components/Loading';
import Alert from '../components/Alert';
import EditTimesModal from '../components/EditTimesModal';
import TimeLeaveModal from '../components/TimeLeaveModal';
import { formatClock, formatClockTime, formatHours, formatMinutes, formatMonthYear, todayStr } from '../utils/format';
import { leaveTypeLabel } from '../utils/timeLeave';
import { attendanceNotes, notesText } from '../utils/attendance';
import { DAY_NAMES, shiftsText } from '../utils/workSchedule';
import { statusLabel } from '../utils/labels';

const STATES = {
  present: { label: 'حاضر', variant: 'success' },
  offWorked: { label: 'عمل في إجازة', variant: 'info' },
  absent: { label: 'غائب', variant: 'danger' },
  excused: { label: 'مجاز (زمنية)', variant: 'leave' },
  onLeave: { label: 'مجاز', variant: 'leave' },
  off: { label: 'إجازة', variant: 'muted' },
  pending: { label: 'لم يحضر بعد', variant: 'warning' },
};

const monthRange = (month) => {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}`, year: y, month: m };
};
const shiftMonth = (month, delta) => {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

// e.g. "09:00 ص – 05:00 م", "إجازة" or "دوام مرن"
const planText = (dayOff, shifts) => (dayOff ? 'إجازة' : shiftsText(shifts) || 'دوام مرن');

// e.g. "+1 س 30 د", "−45 د", "0"
const signedMinutes = (m) => (m ? `${m > 0 ? '+' : '−'}${formatMinutes(Math.abs(m))}` : '0');
const daysText = (n) => (n === 1 ? 'يوم واحد' : n === 2 ? 'يومان' : n >= 3 && n <= 10 ? `${n} أيام` : `${n} يوماً`);
const countText = (days, minutes) => (days ? `${daysText(days)} · ${formatMinutes(minutes)}` : '-');
const minutesCell = (m) => (m ? formatMinutes(m) : '-');

// Lateness, early leave and extra time are shown after the offset: the day's
// extra time first makes up its lateness. `actual` holds the counts before it.
const actualOf = (d, key) => d.actual?.[key] ?? d[key];
const offsetNote = (d, key) => {
  const before = actualOf(d, key);
  return before !== d[key] ? `فعلياً ${formatMinutes(before)}` : '';
};
// variant: the badge colour; extra: an extra-time column (its minutes went to
// make up lateness) rather than time owed (made up by extra time)
const offsetCell = (d, key, variant, extra = false) => {
  const note = offsetNote(d, key);
  if (!d[key] && !note) return '-';
  return (
    <span className="cell-stack">
      {d[key] ? variant ? <span className={`badge ${variant}`}>{formatMinutes(d[key])}</span> : formatMinutes(d[key]) : <span>0</span>}
      {note && <small className="cell-sub">{note}{extra ? '، ذهب منه للتعويض' : '، عُوِّض بالإضافي'}</small>}
    </span>
  );
};
const offsetValue = (d, key) => [minutesCell(d[key]), offsetNote(d, key)].filter(Boolean).join(' · ');

// The approved leave on the day: "مجاز: اعتيادية · 2026-0007", or a weekly day
// off inside it that the leave doesn't count
const leaveNote = (d) => {
  if (!d.leave) return '';
  const what = `${d.leave.typeName}${d.leave.paid ? '' : ' (بدون راتب)'} · ${d.leave.number}`;
  return d.leave.counted ? `مجاز: ${what}` : `يوم إجازة أسبوعية ضمن إجازة ${what}`;
};

// Checked in during مجاز time: shown, never counted as work or overtime
const ignoredNote = (d) => {
  if (!d.ignoredMinutes) return '';
  return d.leave
    ? `سجّل حضوراً ${formatMinutes(d.ignoredMinutes)} خلال إجازة معتمدة: لم يُحتسب`
    : `حضور ${formatMinutes(d.ignoredMinutes)} خلال الزمنية: مجاز، لم يُحتسب عملاً`;
};

// The notes a timesheet day shows, in the shape attendanceNotes() reads
// (minute counts have their own columns)
const dayNotes = (d) => ({
  missedPunchOut: d.missedPunchOut,
  sessionsCount: d.periods,
  dayOff: d.state === 'offWorked',
  edited: d.edited,
});

// The day's approved time leaves (زمنيات)
const approvedLeaves = (d) => d.timeLeaves.filter((l) => l.status === 'Approved');
// e.g. "زمنية 10:00 ص – 12:00 م (تأخير عن بداية الدوام)، مجاز 2 س"
const approvedLeavesText = (d) => {
  const list = approvedLeaves(d);
  if (!list.length) return '';
  const what = list.map((l) => `زمنية ${formatClock(l.from)} – ${formatClock(l.to)} (${leaveTypeLabel(l.type)})`).join('، ');
  return d.leaveMinutes ? `${what}، مجاز ${formatMinutes(d.leaveMinutes)}` : what;
};

// Time leaves of the day not decided yet, e.g. "زمنية بانتظار القرار 10:00–12:00"
const pendingLeavesText = (d) =>
  d.timeLeaves
    .filter((l) => l.status === 'Pending')
    .map((l) => `زمنية بانتظار القرار ${l.from}–${l.to}`)
    .join('، ');
const shortText = (d) =>
  [
    d.absentMinutes > 0 && `غياب ${formatMinutes(d.absentMinutes)}`,
    d.shortMinutes > 0 && `خروج/فترة غير محضورة ${formatMinutes(d.shortMinutes)}`,
    d.autoCloses > 1 && `انصراف تلقائي ${d.autoCloses} مرات`,
  ]
    .filter(Boolean)
    .join('، ');

function NoteBadges({ day }) {
  const notes = attendanceNotes(dayNotes(day));
  const short = shortText(day);
  const pending = pendingLeavesText(day);
  const ignored = ignoredNote(day);
  if (!notes.length && !short && !pending && !ignored && !day.overtimeRequest && !day.planOutdated && !day.wrongDay && !day.leave) return '-';
  return (
    <span className="notes-cell">
      {day.leave && <span className="badge info">{leaveNote(day)}</span>}
      {ignored && <span className="badge warning">{ignored}</span>}
      {short && <span className="badge danger">{short}</span>}
      {pending && <span className="badge warning">{pending}</span>}
      {day.planOutdated && <span className="badge warning">حُسب على دوام مختلف</span>}
      {day.wrongDay && <span className="badge danger">تاريخ لا يطابق وقت الحضور</span>}
      {notes.map((n) => (
        <span key={n.key} className={`badge ${n.variant}`}>
          {n.text}
        </span>
      ))}
      {day.overtimeRequest && (
        <span className="badge muted">
          طلب إضافي {formatHours(day.overtimeRequest.hours)}: {statusLabel(day.overtimeRequest.status)}
        </span>
      )}
    </span>
  );
}

function Totals({ totals }) {
  const t = totals;
  const items = [
    {
      label: 'ساعات العمل / المطلوبة (للأيام المنتهية)',
      value: `${formatMinutes(t.workedMinutes)} / ${formatMinutes(t.targetMinutes)}`,
      sub: `لا تشمل وقت المجاز · المطلوب للشهر كاملاً حسب الجدول (عدا أيام الإجازات): ${formatMinutes(t.monthTargetMinutes)}`,
    },
    {
      label: 'الفرق (الرصيد)',
      value: signedMinutes(t.balanceMinutes),
      tone: t.balanceMinutes < 0 ? 'neg' : 'pos',
      sub: `= ساعات العمل ${formatMinutes(t.workedMinutes)} + المجاز بالزمنيات ${formatMinutes(t.leaveMinutes)} − المطلوب ${formatMinutes(t.targetMinutes)}`,
    },
    {
      label: 'أيام الحضور / الغياب / المجاز',
      value: `${t.presentDays} / ${t.absentDays} / ${t.onLeaveDays + (t.excusedDays || 0)}`,
      sub: [
        `إجازة أسبوعية: ${daysText(t.offDays)}`,
        t.offWorkedDays ? `عمل في يوم إجازته: ${daysText(t.offWorkedDays)}` : '',
        t.excusedDays ? `منها بزمنية ليوم كامل: ${daysText(t.excusedDays)}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    },
    {
      label: 'الانصراف التلقائي (لم يسجّل الانصراف)',
      value: t.autoCloses ? `${t.autoCloses} ${t.autoCloses === 1 ? 'مرة' : 'مرات'}` : '0',
      tone: t.autoCloses ? 'neg' : undefined,
      sub: t.missedPunchOuts ? `في ${daysText(t.missedPunchOuts)}` : undefined,
    },
  ];
  // How the balance is made up: the lines add up to it
  const parts = [
    { key: 'earlyArrival', label: 'الحضور المبكر', sign: 1, days: t.earlyArrivalDays, minutes: t.earlyArrivalMinutes, sub: 'قبل بداية الدوام' },
    {
      key: 'overtime',
      label: 'العمل الإضافي',
      sign: 1,
      days: t.overtimeDays,
      minutes: t.overtimeMinutes,
      sub:
        t.overtimeApprovedHours || t.overtimePendingHours
          ? `طلبات: معتمد ${formatHours(t.overtimeApprovedHours)} · قيد الانتظار ${formatHours(t.overtimePendingHours)}`
          : 'بعد نهاية الدوام وفي أيام الإجازة',
    },
    { key: 'late', label: 'الحضور المتأخر', sign: -1, days: t.lateDays, minutes: t.lateMinutes, sub: 'بعد بداية الدوام أو العودة من زمنية' },
    { key: 'earlyLeave', label: 'الانصراف المبكر', sign: -1, days: t.earlyLeaveDays, minutes: t.earlyLeaveMinutes, sub: 'قبل نهاية الدوام' },
    t.shortMinutes > 0 && {
      key: 'short',
      label: 'خروج أثناء الدوام',
      sign: -1,
      days: t.shortDays,
      minutes: t.shortMinutes,
      sub: 'بلا زمنية، أو فترة دوام لم يحضرها',
    },
    t.absentMinutes > 0 && { key: 'absent', label: 'الغياب', sign: -1, days: t.absentDays, minutes: t.absentMinutes, sub: 'أيام دوام بلا حضور' },
  ].filter(Boolean);
  // Before the offset, for the note under the breakdown
  const actual = [
    t.actualLateMinutes && `التأخير ${formatMinutes(t.actualLateMinutes)}`,
    t.actualEarlyLeaveMinutes && `الانصراف المبكر ${formatMinutes(t.actualEarlyLeaveMinutes)}`,
    t.actualEarlyArrivalMinutes && `الحضور المبكر ${formatMinutes(t.actualEarlyArrivalMinutes)}`,
    t.actualOvertimeMinutes && `الإضافي ${formatMinutes(t.actualOvertimeMinutes)}`,
  ].filter(Boolean);

  return (
    <>
      <div className="grid grid-4 timesheet-totals">
        {items.map((i) => (
          <div key={i.label} className={`stat-box${i.tone ? ` tone-${i.tone}` : ''}`}>
            <div className="value">{i.value}</div>
            <div className="label">{i.label}</div>
            {i.sub && <div className="sub">{i.sub}</div>}
          </div>
        ))}
      </div>
      <div className="balance-breakdown" role="group" aria-label="تفصيل الفرق">
        {parts.map((p) => (
          <div key={p.key} className={`balance-part ${p.sign > 0 ? 'is-plus' : 'is-minus'}`}>
            <span className="balance-sign" aria-hidden="true">
              {p.sign > 0 ? '+' : '−'}
            </span>
            <span className="balance-body">
              <strong>{p.minutes ? formatMinutes(p.minutes) : '0'}</strong>
              <span>{p.label}</span>
              <small>{p.days ? `${daysText(p.days)} · ${p.sub}` : p.sub}</small>
            </span>
          </div>
        ))}
        <div className="balance-part is-neutral">
          <span className="balance-sign" aria-hidden="true">
            ز
          </span>
          <span className="balance-body">
            <strong>{t.timeLeaveCount ? `${t.timeLeaveCount} ${t.timeLeaveCount === 1 ? 'زمنية' : 'زمنيات'}` : 'لا زمنيات'}</strong>
            <span>الزمنيات المعتمدة</span>
            <small>
              {t.timeLeaveCount
                ? `في ${daysText(t.timeLeaveDays)} · ${formatMinutes(t.timeLeaveRequestedMinutes)}، مجاز منها ${formatMinutes(t.leaveMinutes)} (لا تُحسب تأخيراً ولا عملاً)`
                : 'لم تُعتمد زمنيات في هذه الفترة'}
              {t.timeLeavePendingCount ? ` · ${t.timeLeavePendingCount} بانتظار القرار` : ''}
            </small>
          </span>
        </div>
        <div className={`balance-part is-total ${t.balanceMinutes < 0 ? 'is-minus' : 'is-plus'}`}>
          <span className="balance-sign" aria-hidden="true">
            =
          </span>
          <span className="balance-body">
            <strong>{signedMinutes(t.balanceMinutes)}</strong>
            <span>الفرق</span>
            <small>مجموع البنود الموجبة والسالبة</small>
          </span>
        </div>
      </div>
      {t.compensatedMinutes > 0 && (
        <p className="form-note">
          المقاصة: في {daysText(t.compensatedDays)} عوّض الوقت الإضافي والحضور المبكر {formatMinutes(t.compensatedMinutes)} من التأخير
          والانصراف المبكر في اليوم نفسه، فلا يُحسب الوقت نفسه تأخيراً وإضافياً معاً. الأرقام أعلاه بعد المقاصة
          {actual.length ? ` (قبلها: ${actual.join('، ')})` : ''}.
        </p>
      )}
      {t.excusedDays > 0 && (
        <p className="form-note">
          {daysText(t.excusedDays)} بلا حضور غطّتها زمنيات معتمدة بالكامل، فلم تُحسب غياباً.
        </p>
      )}
      {t.todayInProgress && <p className="form-note">اليوم لم ينتهِ بعد، فلا يدخل في المجاميع حتى نهاية الدوام.</p>}
    </>
  );
}

function TimesheetDetail({ userId, range, onBack, canEdit, canGrant }) {
  const { data, isLoading, isError, error } = useGetTimesheetQuery({ userId, from: range.from, to: range.to });
  const [editing, setEditing] = useState(null); // the day being corrected
  const [leaveDay, setLeaveDay] = useState(null); // the day getting a time leave
  const [saved, setSaved] = useState('');
  if (isLoading) return <Loading />;
  if (isError) return <Alert type="error">{error?.data?.message || 'تعذر تحميل الكشف الشهري.'}</Alert>;

  // Days still to come (or before the account existed) aren't part of the sheet yet
  const rows = data.days.filter((d) => STATES[d.state]);
  const columns = [
    { key: 'date', label: 'التاريخ', value: (d) => `${d.date} ${DAY_NAMES[d.weekday]}`, render: (d) => (
      <span className="cell-stack">
        <strong>{d.date}</strong>
        <small>{DAY_NAMES[d.weekday]}</small>
        {approvedLeaves(d).length > 0 && (
          <span className="badge info">{approvedLeaves(d).length > 1 ? `${approvedLeaves(d).length} زمنيات` : 'زمنية'}</span>
        )}
      </span>
    ) },
    {
      key: 'plan',
      label: 'الدوام المحدد',
      wrap: true,
      value: (d) =>
        (d.dayOff ? 'إجازة' : shiftsText(d.shifts) || 'دوام مرن') + (d.planOutdated ? ` (الدوام الساري ذلك اليوم: ${planText(d.currentDayOff, d.currentShifts)})` : ''),
      render: (d) => (
        <span className="cell-stack">
          <span>{planText(d.dayOff, d.shifts)}</span>
          {d.planOutdated && <small className="cell-warning">الدوام الساري ذلك اليوم: {planText(d.currentDayOff, d.currentShifts)}</small>}
        </span>
      ),
    },
    { key: 'in', label: 'الحضور', value: (d) => (d.firstIn ? formatClockTime(d.firstIn) : '-') },
    {
      key: 'out',
      label: 'الانصراف',
      value: (d) => (d.lastOut ? formatClockTime(d.lastOut) : '-'),
    },
    {
      key: 'hours',
      label: 'العمل / المطلوب',
      value: (d) =>
        d.state === 'onLeave'
          ? 'مجاز'
          : `${minutesCell(d.workedMinutes)} / ${minutesCell(d.targetMinutes)}` + (d.leaveMinutes ? ` · مجاز ${formatMinutes(d.leaveMinutes)}` : ''),
      render: (d) =>
        d.state === 'onLeave' ? (
          <span className="badge leave">مجاز</span>
        ) : (
          <span className="cell-stack">
            <span>
              {minutesCell(d.workedMinutes)} / {minutesCell(d.targetMinutes)}
            </span>
            {d.leaveMinutes > 0 && <small className="cell-sub">+ مجاز {formatMinutes(d.leaveMinutes)}</small>}
          </span>
        ),
    },
    {
      key: 'earlyArrival',
      label: 'حضور مبكر',
      value: (d) => offsetValue(d, 'earlyArrivalMinutes'),
      render: (d) => offsetCell(d, 'earlyArrivalMinutes', null, true),
    },
    {
      key: 'late',
      label: 'تأخير',
      value: (d) => offsetValue(d, 'lateMinutes'),
      render: (d) => offsetCell(d, 'lateMinutes', 'warning'),
    },
    {
      key: 'earlyLeave',
      label: 'انصراف مبكر',
      value: (d) => offsetValue(d, 'earlyLeaveMinutes'),
      render: (d) => offsetCell(d, 'earlyLeaveMinutes', 'warning'),
    },
    {
      key: 'overtime',
      label: 'إضافي',
      value: (d) => offsetValue(d, 'overtimeMinutes'),
      render: (d) => offsetCell(d, 'overtimeMinutes', 'info', true),
    },
    {
      key: 'timeLeaves',
      label: 'زمنية',
      wrap: true,
      value: (d) => approvedLeavesText(d) || '-',
      render: (d) => {
        const list = approvedLeaves(d);
        if (!list.length) return '-';
        return (
          <span className="cell-stack">
            {list.map((l) => (
              <span key={l.id}>
                <span className="badge info" dir="ltr">
                  {l.from}–{l.to}
                </span>{' '}
                <small>
                  {leaveTypeLabel(l.type)}
                  {l.added ? ' · أضافتها الإدارة' : ''}
                </small>
              </span>
            ))}
            {d.leaveMinutes > 0 && <small>مجاز: {formatMinutes(d.leaveMinutes)}</small>}
          </span>
        );
      },
    },
    {
      key: 'balance',
      label: 'الفرق',
      value: (d) => (d.counted ? signedMinutes(d.balanceMinutes) : 'جارٍ'),
      render: (d) =>
        !d.counted ? (
          <span className="badge muted">جارٍ</span>
        ) : d.balanceMinutes ? (
          <span className={`badge ${d.balanceMinutes < 0 ? 'danger' : 'success'}`}>{signedMinutes(d.balanceMinutes)}</span>
        ) : (
          '0'
        ),
    },
    {
      key: 'state',
      label: 'الحالة',
      value: (d) => STATES[d.state].label,
      render: (d) => <span className={`badge ${STATES[d.state].variant}`}>{STATES[d.state].label}</span>,
    },
    {
      key: 'notes',
      label: 'ملاحظات',
      wrap: true,
      value: (d) =>
        [
          leaveNote(d),
          ignoredNote(d),
          shortText(d),
          pendingLeavesText(d),
          notesText(dayNotes(d)),
          d.overtimeRequest && `طلب إضافي ${d.overtimeRequest.hours} س: ${statusLabel(d.overtimeRequest.status)}`,
        ]
          .filter(Boolean)
          .join('، '),
      render: (d) => <NoteBadges day={d} />,
    },
  ];
  // Admins correct times, or record a day the employee never checked in;
  // managers and admins add or correct a time leave (زمنية) on any working day
  if (canEdit || canGrant) {
    columns.push({
      key: 'edit',
      label: 'إجراءات',
      value: () => '',
      render: (d) => (
        <span className="row-actions">
          {canEdit && (
            <button
              type="button"
              className="btn secondary btn-sm"
              onClick={() => {
                setSaved('');
                setEditing(d);
              }}
            >
              {d.recordId ? 'تعديل الأوقات' : 'إضافة حضور'}
            </button>
          )}
          {canGrant && !d.dayOff && (
            <button
              type="button"
              className={`btn btn-sm${d.uncovered.length ? '' : ' secondary'}`}
              title={d.uncovered.length ? 'في هذا اليوم وقت غير مبرر يمكن احتسابه زمنية' : undefined}
              onClick={() => {
                setSaved('');
                setLeaveDay(d);
              }}
            >
              {d.timeLeaves.length ? `زمنية (${d.timeLeaves.length})` : 'زمنية'}
            </button>
          )}
        </span>
      ),
    });
  }

  const { outdatedDays, wrongDays, punchedOnLeaveDays } = data.totals;

  return (
    <>
      {onBack && (
        <div className="timesheet-person">
          <button type="button" className="btn secondary btn-sm" onClick={onBack}>
            → كل الموظفين
          </button>
          <h2>{data.user.name}</h2>
        </div>
      )}
      <Alert type="success" onClose={() => setSaved('')}>
        {saved}
      </Alert>
      {outdatedDays > 0 && (
        <div className="schedule-mismatch" role="status">
          <p>
            <strong>
              {outdatedDays === 1 ? 'يوم واحد' : `${outdatedDays} أيام`} في هذا الشهر محفوظ على دوام يختلف عن سجل دوام {data.user.name}.
            </strong>{' '}
            دوام كل يوم يُثبَّت عند تسجيله ولا يتغير بعدها بأي تعديل لجدول الدوام، فتبقى هذه الأيام محسوبة على دوامها المحفوظ (معلَّمة بـ «حُسب
            على دوام مختلف»). راجعها مع مسؤول النظام إن بدت غير صحيحة.
          </p>
        </div>
      )}
      {wrongDays > 0 && (
        <Alert type="warning" title="أيام بتاريخ غير مطابق">
          {wrongDays === 1 ? 'سجلّ واحد' : `${wrongDays} سجلات`} حضور مساءً قبل تصحيح توقيت النظام فظهر في اليوم التالي (معلَّم بـ «تاريخ
          لا يطابق وقت الحضور»). {canEdit ? 'راجع أوقاته وعدّلها أو احذف السجل.' : 'أبلغ مسؤول النظام لمراجعته.'}
        </Alert>
      )}
      {punchedOnLeaveDays > 0 && (
        <Alert type="warning" title="حضور خلال إجازة معتمدة">
          سجّل {data.user.name} حضوراً في {daysText(punchedOnLeaveDays)} من أيام إجازة معتمدة. هذه الأيام «مجاز» ولا يُحتسب حضورها عملاً
          ولا إضافياً. إن كان قد عمل فعلاً (استُدعي إلى العمل) فألغِ الإجازة من «إدارة الإجازات»، فيُعاد حساب تلك الأيام كأيام دوام.
        </Alert>
      )}
      {editing && (
        <EditTimesModal
          recordId={editing.recordId}
          userId={data.user.id}
          userName={data.user.name}
          date={editing.date}
          shifts={editing.dayOff ? [] : editing.shifts}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null);
            setSaved(message);
          }}
        />
      )}
      {leaveDay && (
        <TimeLeaveModal
          employee={{ id: data.user.id, name: data.user.name }}
          date={leaveDay.date}
          shifts={leaveDay.shifts}
          leaves={leaveDay.timeLeaves}
          uncovered={leaveDay.uncovered}
          onClose={() => setLeaveDay(null)}
          onSaved={(message) => {
            setLeaveDay(null);
            setSaved(message);
          }}
        />
      )}
      <Totals totals={data.totals} />
      <DataTable
        exportTitle={`الكشف الشهري لـ ${data.user.name} — ${formatMonthYear(range.year, range.month)}`}
        columns={columns}
        rows={rows}
        rowKey={(d) => d.date}
        emptyLabel="لا توجد أيام في هذه الفترة بعد."
        searchPlaceholder="ابحث في الأيام..."
        fileName={`timesheet-${data.user.email}-${range.from.slice(0, 7)}`}
      />
    </>
  );
}

function TimesheetSummary({ range, onOpen }) {
  const { data, isLoading, isError, error } = useGetTimesheetSummaryQuery({ from: range.from, to: range.to });
  if (isLoading) return <Loading />;
  if (isError) return <Alert type="error">{error?.data?.message || 'تعذر تحميل الكشف الشهري.'}</Alert>;

  const columns = [
    {
      key: 'name',
      label: 'الموظف',
      value: (e) => e.user.name,
      render: (e) => (
        <span className="cell-stack">
          <strong>{e.user.name}</strong>
          {e.totals.outdatedDays > 0 && <small className="cell-warning">{e.totals.outdatedDays} يوم على دوام مختلف</small>}
        </span>
      ),
    },
    { key: 'days', label: 'حضور / غياب', value: (e) => `${e.totals.presentDays} / ${e.totals.absentDays}` },
    {
      key: 'onLeave',
      label: 'مجاز (أيام)',
      value: (e) => (e.totals.onLeaveDays + e.totals.excusedDays ? String(e.totals.onLeaveDays + e.totals.excusedDays) : '-'),
    },
    {
      key: 'hours',
      label: 'الساعات / المطلوب',
      value: (e) => `${formatMinutes(e.totals.workedMinutes)} / ${formatMinutes(e.totals.targetMinutes)}`,
    },
    {
      key: 'balance',
      label: 'الفرق',
      value: (e) => signedMinutes(e.totals.balanceMinutes),
      render: (e) => (
        <span className={`badge ${e.totals.balanceMinutes < 0 ? 'danger' : 'success'}`}>{signedMinutes(e.totals.balanceMinutes)}</span>
      ),
    },
    { key: 'earlyArrival', label: 'حضور مبكر', value: (e) => minutesCell(e.totals.earlyArrivalMinutes) },
    { key: 'late', label: 'التأخير', value: (e) => countText(e.totals.lateDays, e.totals.lateMinutes) },
    { key: 'earlyLeave', label: 'انصراف مبكر', value: (e) => countText(e.totals.earlyLeaveDays, e.totals.earlyLeaveMinutes) },
    { key: 'overtime', label: 'الإضافي', value: (e) => minutesCell(e.totals.overtimeMinutes) },
    {
      key: 'compensated',
      label: 'المقاصة',
      value: (e) => countText(e.totals.compensatedDays, e.totals.compensatedMinutes),
    },
    {
      key: 'leaves',
      label: 'عدد الزمنيات',
      value: (e) =>
        e.totals.timeLeaveCount ? `${e.totals.timeLeaveCount} · ${formatMinutes(e.totals.timeLeaveRequestedMinutes)}` : '-',
      render: (e) =>
        e.totals.timeLeaveCount ? (
          <span className="cell-stack">
            <span className="badge info">{e.totals.timeLeaveCount}</span>
            <small>{formatMinutes(e.totals.timeLeaveRequestedMinutes)}</small>
          </span>
        ) : (
          '-'
        ),
    },
    {
      key: 'missed',
      label: 'انصراف تلقائي',
      value: (e) => String(e.totals.autoCloses),
      render: (e) => (e.totals.autoCloses ? <span className="badge danger">{e.totals.autoCloses}</span> : '0'),
    },
    {
      key: 'action',
      label: 'التفاصيل',
      value: () => '',
      render: (e) => (
        <button type="button" className="btn secondary btn-sm" onClick={() => onOpen(e.user.id)}>
          عرض الأيام
        </button>
      ),
    },
  ];

  return (
    <DataTable
      exportTitle={`الكشف الشهري — ${formatMonthYear(range.year, range.month)}`}
      columns={columns}
      rows={data.employees}
      rowKey={(e) => e.user.id}
      emptyLabel="لا يوجد موظفون لعرض كشوفهم."
      searchPlaceholder="ابحث عن موظف..."
      fileName={`timesheets-${range.from.slice(0, 7)}`}
    />
  );
}

// Timesheets: employees see their own month; managers and admins see a
// summary of the people they oversee and can open anyone's days.
export default function Timesheets() {
  const me = useSelector(selectCurrentUser);
  const oversees = me?.role === 'manager' || me?.role === 'admin';
  const thisMonth = todayStr().slice(0, 7);
  const [month, setMonth] = useState(thisMonth);
  const [userId, setUserId] = useState(null);
  const range = monthRange(month);

  return (
    <div>
      <PageHeader
        title="الكشف الشهري"
        subtitle={
          oversees
            ? 'ملخص حضور الموظفين وساعاتهم لكل شهر: الغياب والتأخير والعمل الإضافي ومن لم يسجّل انصرافه.'
            : 'حضورك وساعات عملك لكل يوم من الشهر، مع التأخير والعمل الإضافي.'
        }
      />
      <div className="toolbar month-bar">
        <button type="button" className="btn secondary btn-sm" onClick={() => setMonth(shiftMonth(month, -1))}>
          → الشهر السابق
        </button>
        <strong className="month-label">{formatMonthYear(range.year, range.month)}</strong>
        <button
          type="button"
          className="btn secondary btn-sm"
          disabled={month >= thisMonth}
          onClick={() => setMonth(shiftMonth(month, 1))}
        >
          الشهر التالي ←
        </button>
        {month !== thisMonth && (
          <button type="button" className="btn secondary btn-sm" onClick={() => setMonth(thisMonth)}>
            هذا الشهر
          </button>
        )}
      </div>
      {oversees && !userId ? (
        <TimesheetSummary range={range} onOpen={setUserId} />
      ) : (
        <TimesheetDetail
          userId={oversees ? userId : null}
          range={range}
          onBack={oversees ? () => setUserId(null) : null}
          canEdit={me?.role === 'admin'}
          canGrant={oversees}
        />
      )}
    </div>
  );
}
