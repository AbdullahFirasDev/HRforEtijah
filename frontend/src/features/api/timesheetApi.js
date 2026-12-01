import { apiSlice } from './apiSlice';

export const timesheetApi = apiSlice.injectEndpoints({
  endpoints: (builder) => ({
    // Totals per employee for managers (their team) and admins (everyone)
    getTimesheetSummary: builder.query({
      query: (params) => ({ url: '/timesheets/summary', params }),
      providesTags: ['Attendance', 'Overtime', 'TimeLeave', 'Leave'],
    }),
    // One employee's days; without userId, the signed-in user's own
    getTimesheet: builder.query({
      query: ({ userId, ...params }) => ({ url: userId ? `/timesheets/user/${userId}` : '/timesheets/me', params }),
      providesTags: ['Attendance', 'Overtime', 'TimeLeave', 'Leave'],
    }),
    // No endpoint re-plans recorded days on a newer schedule: a recorded
    // day keeps the plan it was recorded on (backend/models/Attendance.js)
  }),
});

export const { useGetTimesheetSummaryQuery, useGetTimesheetQuery } = timesheetApi;
