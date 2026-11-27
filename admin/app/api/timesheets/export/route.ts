import { NextRequest, NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import { createAdminClient } from '@/lib/server'
import { getViewer, NO_ROWS_ID } from '@/lib/viewer'
import { labourCost, LOADED_BANDS } from '@/lib/labour-cost'
import { allRows } from '@/lib/all-rows'
import { toXlsx, toCsv, fmtMelbourne } from '@/lib/report-rows'
import { TimesheetsPdf, type TimesheetPdfRow } from '@/lib/timesheets-pdf'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const ISO = /^\d{4}-\d{2}-\d{2}$/
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

const fmtTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('en-AU', { timeZone: 'Australia/Melbourne', hour: '2-digit', minute: '2-digit', hour12: true }) : ''
const fmtDay = (iso: string) =>
  new Date(iso + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })

/**
 * TV10 — Download timesheets: any employee or all employees, any period, as
 * Excel or PDF (CSV too). One row per attendance record with the engine's
 * split (break, 7.6 h regular, overtime paid once approved) and the overtime
 * approver's name and time.
 *
 * The split is what payroll pays, so only APPROVED (or paid) rows carry one,
 * and a day is shared between its rows in the order they were worked: the
 * break off the earliest hours, the first 7.6 paid hours regular, the rest
 * overtime (labour-cost allocateDay). A row still awaiting review — a clocked
 * session nobody has approved, or hours logged by hand on the phone, which
 * have no clock-in — shows its hours and "not counted", with its split blank:
 * until it is approved it is not in the pay run, and it must not change the
 * approved rows' split. (Until 28 Nov 2026 unreviewed rows were banded with
 * the approved ones, and a day was shared in proportion: a shift logged twice
 * showed overtime on both copies, and a 7:00–3:06 shift plus an hour's
 * overtime showed overtime on both rows — Chanelle, 20 Nov 2026.)
 *
 *   GET /api/timesheets/export?format=xlsx|pdf|csv&from=YYYY-MM-DD&to=YYYY-MM-DD[&employee=][&entity=]
 */
export async function GET(req: NextRequest) {
  let viewer
  try { viewer = await getViewer() } catch { return NextResponse.json({ error: 'not_authenticated' }, { status: 401 }) }
  const admin = createAdminClient()
  const sp = req.nextUrl.searchParams
  const format = (sp.get('format') ?? 'xlsx').toLowerCase()
  const from = sp.get('from') ?? ''
  const to = sp.get('to') ?? ''
  const employeeId = sp.get('employee') || undefined
  const entityId = sp.get('entity') || undefined
  if (!ISO.test(from) || !ISO.test(to) || from > to) return NextResponse.json({ error: 'bad_range' }, { status: 400 })
  if (!['xlsx', 'pdf', 'csv'].includes(format)) return NextResponse.json({ error: 'bad_format' }, { status: 400 })
  // Supervisors may only export their own team.
  if (viewer.teamIds && employeeId && !viewer.teamIds.includes(employeeId)) return NextResponse.json({ error: 'forbidden' }, { status: 403 })

  // Everything except rejected attendance (those hours are never paid), page by page.
  let rowsRaw: any[]
  try {
    rowsRaw = await allRows<any>((a, b) => {
      let q = admin
        .from('timesheets')
        .select('id, profile_id, work_date, hours, business_entity_id, project_id, work_location, overtime_status, status, clock_session_id, created_at, profiles!timesheets_profile_id_fkey!inner(name, status), projects(name), business_entities(name), clock_sessions(clocked_in_at, clocked_out_at, review_status, auto_closed)')
        .gte('work_date', from).lte('work_date', to)
        .neq('status', 'rejected')
      if (employeeId) q = q.eq('profile_id', employeeId)
      if (entityId) q = q.eq('business_entity_id', entityId)
      if (viewer.teamIds) q = q.in('profile_id', viewer.teamIds.length ? viewer.teamIds : [NO_ROWS_ID])
      return q.order('id').range(a, b)
    })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'read failed' }, { status: 500 })
  }

  // Overtime requests → approver + time.
  const otIds = rowsRaw.filter((t) => t.overtime_status && t.overtime_status !== 'none').map((t) => t.id)
  const approver = new Map<string, { name: string; at: string | null; status: string }>()
  if (otIds.length) {
    const { data: ots } = await admin.from('overtime_requests').select('timesheet_id, status, supervisor_id, decided_by, decided_at').in('timesheet_id', otIds)
    const ids = [...new Set((ots ?? []).flatMap((o: any) => [o.decided_by, o.supervisor_id]).filter(Boolean))]
    const { data: names } = ids.length ? await admin.from('profiles').select('id, name').in('id', ids) : { data: [] }
    const nm = new Map((names ?? []).map((p: any) => [p.id, p.name as string]))
    for (const o of (ots ?? []) as any[]) {
      const who = o.decided_by ?? o.supervisor_id
      approver.set(o.timesheet_id, { name: who ? (nm.get(who) ?? '') : '', at: o.decided_at, status: o.status })
    }
  }

  // The split per row, from the same engine as payroll: approved and paid rows only, in clock order.
  const cost = await labourCost(admin, { from, to, employeeId, statuses: ['approved', 'locked'] })

  // Clocked rows per person and day, to flag hours logged by hand on a day that was also clocked.
  const clockedBy = new Map<string, any[]>()
  for (const t of rowsRaw) {
    if (!t.clock_session_id) continue
    const k = `${t.profile_id}|${t.work_date}`
    clockedBy.set(k, [...(clockedBy.get(k) ?? []), t])
  }

  const rows: TimesheetPdfRow[] = rowsRaw
    // In the order they were worked within a day: clocked rows by clock-in, then hours logged by hand.
    .sort((a, b) => a.work_date.localeCompare(b.work_date) || String(a.profiles?.name ?? '').localeCompare(String(b.profiles?.name ?? '')) || orderKey(a).localeCompare(orderKey(b)))
    .map((t) => {
      const fig = cost.rows[t.id]
      const byHand = !t.clock_session_id
      const a = approver.get(t.id)
      const counted = !!fig
      // Approved rows of a deactivated employee are not in any pay run (the engine, like payroll, reads active staff only).
      const attendance = t.status === 'approved' ? (fig ? 'Approved' : 'Approved (employee deactivated: not in a pay run)')
        : t.status === 'locked' ? (fig ? 'Paid' : 'Paid (employee deactivated)')
        : byHand ? 'Logged by hand, not reviewed (not counted)'
        : 'Awaiting review (not counted)'
      let note = ''
      if (byHand) {
        const same = clockedBy.get(`${t.profile_id}|${t.work_date}`) ?? []
        if (same.length) note = `Possible duplicate: also clocked ${same.map((s) => `${fmtTime(s.clock_sessions?.clocked_in_at ?? null)}–${fmtTime(s.clock_sessions?.clocked_out_at ?? null)}`).join(', ')} that day`
      }
      return {
        date: t.work_date,
        employee: t.profiles?.name ?? '',
        company: t.business_entities?.name ?? '',
        project: t.projects?.name ?? '',
        location: t.work_location === 'workshop' ? 'Factory' : 'Site',
        clockIn: byHand ? 'by hand' : fmtTime(t.clock_sessions?.clocked_in_at ?? null),
        clockOut: byHand ? 'by hand' : fmtTime(t.clock_sessions?.clocked_out_at ?? null),
        worked: Number(t.hours),
        breakHours: fig ? r2(fig.breakHours) : 0,
        regular: fig ? r2(fig.bands.regular) : 0,
        overtime: fig ? r2(LOADED_BANDS.reduce((s, b) => s + fig.bands[b], 0)) : 0,
        pendingOvertime: fig ? r2(fig.pendingOvertime) : 0,
        otStatus: t.overtime_status ?? 'none',
        approver: a?.name ?? '',
        decidedAt: fmtMelbourne(a?.at ?? null),
        attendance,
        autoClosed: !!t.clock_sessions?.auto_closed,
        entry: byHand ? 'By hand' : 'Clocked',
        counted,
        note,
      }
    })

  const headers = ['Date', 'Employee', 'Company', 'Project', 'Location', 'Clock in', 'Clock out', 'Hours worked', 'Unpaid break (h)', 'Regular (h)', 'Overtime (h)', 'OT awaiting approval (h)', 'Overtime status', 'Approver', 'Decided at', 'Attendance', 'Auto clock-out', 'Entry', 'Note']
  // A row that is not counted shows no split at all, rather than zeros that read as "no overtime".
  const flat = rows.map((r) => [r.date, r.employee, r.company, r.project, r.location, r.clockIn, r.clockOut, r.worked,
    r.counted ? r.breakHours : '', r.counted ? r.regular : '', r.counted ? r.overtime : '', r.counted ? r.pendingOvertime : '',
    r.otStatus, r.approver, r.decidedAt, r.attendance, r.autoClosed ? 'yes' : '', r.entry, r.note])

  let who = 'All employees'
  if (employeeId) who = rows[0]?.employee ?? (await admin.from('profiles').select('name').eq('id', employeeId).maybeSingle()).data?.name ?? 'Employee'
  let company = ''
  if (entityId) company = (await admin.from('business_entities').select('name').eq('id', entityId).maybeSingle()).data?.name ?? ''
  const label = `${who}${company ? ` · ${company}` : ''} · ${fmtDay(from)} – ${fmtDay(to)}`
  const base = `timesheets-${employeeId ? who.replace(/\s+/g, '-').toLowerCase() : 'all'}-${from}-to-${to}`

  if (format === 'csv') {
    return new NextResponse(toCsv(headers, flat), {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${base}.csv"`, 'Cache-Control': 'no-store' },
    })
  }
  if (format === 'xlsx') {
    const buf = await toXlsx('Timesheets', headers, flat, `Timesheets · ${label}`)
    return new NextResponse(new Uint8Array(buf), {
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${base}.xlsx"`, 'Cache-Control': 'no-store' },
    })
  }

  // PDF: one section per employee.
  const byEmp = new Map<string, TimesheetPdfRow[]>()
  for (const r of rows) byEmp.set(r.employee, [...(byEmp.get(r.employee) ?? []), r])
  const sections = [...byEmp.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([title, rs]) => ({ title, rows: rs }))
  const generatedAt = new Date().toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', dateStyle: 'medium', timeStyle: 'short' })
  const pdf = await renderToBuffer(TimesheetsPdf({ heading: 'Timesheets', meta: label, generatedAt, sections }))
  return new NextResponse(new Uint8Array(pdf), {
    headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `${sp.get('view') ? 'inline' : 'attachment'}; filename="${base}.pdf"`, 'Cache-Control': 'no-store' },
  })
}

/** Clocked rows by clock-in time, then hours logged by hand by when they were entered (the same order as labour-cost dayOrder). */
function orderKey(t: any): string {
  const started = t.clock_sessions?.clocked_in_at as string | undefined
  return started ? `0|${started}` : `1|${t.created_at ?? ''}|${t.id}`
}
