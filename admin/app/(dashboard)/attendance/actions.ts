'use server'
import { createAdminClient } from '@/lib/server'
import { revalidatePath } from 'next/cache'
import { getViewer, canAct } from '@/lib/viewer'

/**
 * Approving/rejecting an attendance record (a clock_sessions row). The DB
 * trigger trg_session_sync_timesheet mirrors the decision onto THAT session's
 * timesheet (approved → paid; rejected → timesheet removed), so payroll
 * respects it. We deliberately don't touch timesheets here: a blanket update by
 * employee + day + project used to approve every other session's sheet that
 * day too.
 */
async function setReview(sessionId: string, decision: 'approved' | 'rejected'): Promise<string | null> {
  const admin = createAdminClient()

  // Supervisors (PRD §4) may only review their own team's attendance.
  const viewer = await getViewer()
  if (viewer.role === 'supervisor') {
    const { data: target } = await admin.from('clock_sessions').select('profile_id').eq('id', sessionId).maybeSingle()
    if (!canAct(viewer, target?.profile_id)) return 'You can only review attendance for your own team.'
  }

  // 1. Mark the attendance record itself.
  const { data: session, error } = await admin
    .from('clock_sessions')
    .update({ review_status: decision })
    .eq('id', sessionId)
    .select('profile_id, work_date, project_id, projects(name)')
    .single()
  if (error) return error.message

  if (session) {
    // 2. Notify the employee (in-app inbox; delivered as push once an EAS build is live).
    const approved = decision === 'approved'
    const project = (session as any).projects?.name as string | undefined
    const title = approved ? 'Attendance approved' : 'Attendance rejected'
    const body = approved
      ? `Your attendance on ${session.work_date}${project ? ` (${project})` : ''} was approved.`
      : `Your attendance on ${session.work_date}${project ? ` (${project})` : ''} was rejected. Those hours won't be paid — contact your supervisor if this is a mistake.`

    await admin.from('notifications').insert({
      profile_id: session.profile_id,
      type: approved ? 'attendance_approved' : 'attendance_rejected',
      title,
      body,
    })
    // (The DB trigger on notifications pushes this to the phone.)
  }

  revalidatePath('/attendance')
  revalidatePath('/') // dashboard counts
  return null
}

export async function approveAttendanceAction(formData: FormData) {
  await setReview(formData.get('id') as string, 'approved')
}

export async function rejectAttendanceAction(formData: FormData) {
  await setReview(formData.get('id') as string, 'rejected')
}

/**
 * Manually add an attendance record. The admin picks the employee, project and
 * clock-in/out times. The company (business_entity_id) is derived from the
 * chosen project so it always stays consistent.
 *
 * `clocked_in_at` / `clocked_out_at` arrive as ISO strings already converted to
 * UTC in the browser (the <input type="datetime-local"> local value is turned
 * into an ISO string client-side), so we store them as-is. `work_date` is the
 * calendar day of the clock-in, in the admin's local timezone (passed as
 * `work_date`), matching how the mobile app records it.
 */
export async function addAttendanceAction(
  _prev: string | null,
  formData: FormData,
): Promise<string | null> {
  const admin = createAdminClient()
  if ((await getViewer()).role !== 'admin') return 'Only admins can add attendance.'

  const profileId = formData.get('profile_id') as string

  // ── Leave entry: admin marks an employee on leave for a day/range. ──────────
  // Creates an auto-approved leave record instead of a clock session.
  if (formData.get('entry_type') === 'leave') {
    const leaveType = (formData.get('leave_type') as string) || 'annual'
    const startDate = formData.get('leave_start') as string
    const endDate = (formData.get('leave_end') as string) || startDate
    const reason = (formData.get('leave_reason') as string)?.trim() || null

    if (!profileId) return 'Please choose an employee.'
    if (!startDate) return 'Please set the leave date.'
    if (endDate < startDate) return 'Leave end date must be on or after the start date.'

    const { error } = await admin.from('leave_requests').insert({
      profile_id: profileId,
      leave_type: leaveType,
      start_date: startDate,
      end_date: endDate,
      reason,
      status: 'approved',            // admin-entered leave is auto-approved
      decided_at: new Date().toISOString(),
    })
    if (error) return error.message

    revalidatePath('/attendance')
    revalidatePath('/leave')
    revalidatePath('/')
    return null
  }

  const projectId = formData.get('project_id') as string
  const clockedInAt = formData.get('clocked_in_at') as string
  const clockedOutAt = (formData.get('clocked_out_at') as string) || null
  const workDate = formData.get('work_date') as string
  const workLocation = (formData.get('work_location') as string) || 'site'
  const review = (formData.get('review_status') as string) || 'approved'

  if (!profileId) return 'Please choose an employee.'
  if (!projectId) return 'Please choose a project.'
  if (!clockedInAt) return 'Please set the clock-in time.'
  if (!workDate) return 'Missing work date.'
  if (clockedOutAt && new Date(clockedOutAt) <= new Date(clockedInAt)) {
    return 'Clock-out must be after clock-in.'
  }

  // Derive the company from the project (they are always linked).
  const { data: project } = await admin
    .from('projects')
    .select('business_entity_id')
    .eq('id', projectId)
    .single()
  if (!project) return 'That project no longer exists.'

  const { error } = await admin.from('clock_sessions').insert({
    profile_id: profileId,
    business_entity_id: project.business_entity_id,
    project_id: projectId,
    work_location: workLocation,
    work_date: workDate,
    clocked_in_at: clockedInAt,
    clocked_out_at: clockedOutAt,
    review_status: review,
  })
  if (error) return error.message

  revalidatePath('/attendance')
  revalidatePath('/') // dashboard counts
  return null
}

/**
 * Edit an existing attendance record's clock-in / clock-out times (and optional
 * project / work type / review). Same time-handling as the add action: the
 * ISO strings are already UTC. `work_date` is recomputed from the new clock-in.
 */
export async function editAttendanceAction(
  _prev: string | null,
  formData: FormData,
): Promise<string | null> {
  const admin = createAdminClient()
  if ((await getViewer()).role !== 'admin') return 'Only admins can edit attendance times.'

  const id = formData.get('id') as string
  const projectId = formData.get('project_id') as string
  const clockedInAt = formData.get('clocked_in_at') as string
  const clockedOutAt = (formData.get('clocked_out_at') as string) || null
  const workDate = formData.get('work_date') as string
  const workLocation = (formData.get('work_location') as string) || 'site'
  const review = (formData.get('review_status') as string) || 'pending'

  if (!id) return 'Missing record id.'
  if (!projectId) return 'Please choose a project.'
  if (!clockedInAt) return 'Please set the clock-in time.'
  if (!workDate) return 'Missing work date.'
  if (clockedOutAt && new Date(clockedOutAt) <= new Date(clockedInAt)) {
    return 'Clock-out must be after clock-in.'
  }

  const { data: project } = await admin
    .from('projects')
    .select('business_entity_id')
    .eq('id', projectId)
    .single()
  if (!project) return 'That project no longer exists.'

  const { error } = await admin
    .from('clock_sessions')
    .update({
      business_entity_id: project.business_entity_id,
      project_id: projectId,
      work_location: workLocation,
      work_date: workDate,
      clocked_in_at: clockedInAt,
      clocked_out_at: clockedOutAt,
      review_status: review,
    })
    .eq('id', id)
  if (error) return error.message

  revalidatePath('/attendance')
  revalidatePath('/')
  return null
}

/** Permanently delete an attendance record (e.g. a mistaken manual entry). */
export async function deleteAttendanceAction(formData: FormData) {
  const admin = createAdminClient()
  const id = formData.get('id') as string
  if (!id) return
  if ((await getViewer()).role !== 'admin') return
  await admin.from('clock_sessions').delete().eq('id', id)
  revalidatePath('/attendance')
  revalidatePath('/')
}

/**
 * Hours logged by hand on the phone ("Log hours": a timesheet row with no
 * clock session) have no clock-in to review, but they are attendance all the
 * same: until approved they are not paid, and until 28 Nov 2026 nobody could
 * approve them, because the Attendance page listed clock sessions only, so
 * they stayed "submitted" for good (Dylan Bell, 13 and 16 Nov 2026). This
 * sets the row's own status; the pay run and the Xero push read it.
 */
async function setByHandReview(timesheetId: string, decision: 'approved' | 'rejected'): Promise<string | null> {
  const admin = createAdminClient()
  const { data: row } = await admin
    .from('timesheets')
    .select('profile_id, work_date, hours, clock_session_id, status, projects(name)')
    .eq('id', timesheetId)
    .maybeSingle()
  if (!row) return 'That entry no longer exists.'
  if (row.clock_session_id) return 'That entry is a clock session: review it as attendance.'
  if (row.status === 'locked') return 'Those hours are already paid and cannot be changed.'
  const viewer = await getViewer()
  if (viewer.role === 'supervisor' && !canAct(viewer, row.profile_id)) return 'You can only review attendance for your own team.'

  const { error } = await admin.from('timesheets').update({ status: decision }).eq('id', timesheetId).is('clock_session_id', null).neq('status', 'locked')
  if (error) return error.message
  // Rejected hours cannot carry an open overtime request: nobody should be asked to approve overtime that will not be paid.
  if (decision === 'rejected') {
    await admin.from('overtime_requests').update({ status: 'rejected', decided_at: new Date().toISOString() }).eq('timesheet_id', timesheetId).eq('status', 'pending')
    await admin.from('timesheets').update({ overtime_status: 'rejected' }).eq('id', timesheetId).eq('overtime_status', 'pending')
  }

  const approved = decision === 'approved'
  const project = (row as any).projects?.name as string | undefined
  await admin.from('notifications').insert({
    profile_id: row.profile_id,
    type: approved ? 'attendance_approved' : 'attendance_rejected',
    title: approved ? 'Hours approved' : 'Hours rejected',
    body: approved
      ? `The ${Number(row.hours)} h you logged for ${row.work_date}${project ? ` (${project})` : ''} were approved.`
      : `The ${Number(row.hours)} h you logged for ${row.work_date}${project ? ` (${project})` : ''} were rejected. Those hours won't be paid — contact your supervisor if this is a mistake.`,
  })
  revalidatePath('/attendance')
  revalidatePath('/')
  return null
}

export async function approveByHandHoursAction(formData: FormData) {
  await setByHandReview(formData.get('id') as string, 'approved')
}

export async function rejectByHandHoursAction(formData: FormData) {
  await setByHandReview(formData.get('id') as string, 'rejected')
}

/** Delete hours logged by hand (a duplicate of a clocked day, for example). Admins only; the overtime request on it goes with it. */
export async function deleteByHandHoursAction(timesheetId: string): Promise<string | null> {
  if (!timesheetId) return 'Nothing to delete.'
  if ((await getViewer()).role !== 'admin') return 'Only an administrator can delete hours.'
  const admin = createAdminClient()
  const { data: gone, error } = await admin.from('timesheets').delete().eq('id', timesheetId).is('clock_session_id', null).neq('status', 'locked').select('id')
  if (error) return error.message
  if (!gone?.length) return 'Those hours were not deleted: they are already paid, or they are a clock session.'
  revalidatePath('/attendance')
  revalidatePath('/')
  return null
}
