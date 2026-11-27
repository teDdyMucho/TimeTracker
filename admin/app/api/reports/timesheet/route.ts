import { NextRequest } from 'next/server'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { renderToBuffer } from '@react-pdf/renderer'
import { createAdminClient } from '@/lib/server'
import { TimesheetPdf, type TimesheetRow } from '@/lib/timesheet-pdf'
import { labourCost, dayOrder, LOADED_BANDS } from '@/lib/labour-cost'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'


const fmtDay = (iso: string) =>
  new Date(iso + 'T00:00:00').toLocaleDateString('en-AU', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-')

const fmtRange = (from: string, to: string) => {
  const f = new Date(from + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })
  const t = new Date(to + 'T00:00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })
  return `${f} – ${t}`
}

const fmtTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('en-AU', { timeZone: 'Australia/Melbourne', hour: 'numeric', minute: '2-digit', hour12: true }) : '—'

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

/**
 * Individual employee fortnightly timesheet PDF.
 *   /api/reports/timesheet?employee=<profileId>&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * One row per approved (or paid) attendance record: clocked sessions with
 * their clock in/out, and hours logged by hand on the phone (no clock-in,
 * shown as "by hand"). Regular / overtime come from the shared pay engine —
 * 30 min break on days of 5 h or more, 7.6 h regular a day, overtime paid
 * once approved (pending overtime is counted in "total" but not in
 * "overtime") — and a day is shared between its rows in the order they were
 * worked (labour-cost allocateDay), the same split as the Timesheets export.
 */
export async function GET(req: NextRequest) {
  const admin = createAdminClient()
  const sp = req.nextUrl.searchParams
  const employeeId = sp.get('employee')
  const from = sp.get('from')
  const to = sp.get('to')

  if (!employeeId || !from || !to) {
    return new Response('Missing employee, from or to.', { status: 400 })
  }

  const [{ data: profile }, { data: sheets }] = await Promise.all([
    admin.from('profiles').select('name, email').eq('id', employeeId).maybeSingle(),
    admin
      .from('timesheets')
      .select('id, work_date, work_location, hours, status, created_at, projects(name), business_entities(name), clock_sessions(clocked_in_at, clocked_out_at)')
      .eq('profile_id', employeeId)
      .gte('work_date', from)
      .lte('work_date', to)
      .in('status', ['approved', 'locked']) // only approved attendance appears; pending is not yet payable
      .order('work_date', { ascending: true }),
  ])

  // By day, and within a day by clock-in with hours logged by hand last (dayOrder; the second sort is stable).
  const raw = dayOrder(((sheets ?? []) as any[]).map((t) => ({ ...t, started_at: t.clock_sessions?.clocked_in_at ?? null })))
    .sort((a, b) => a.work_date.localeCompare(b.work_date))

  // The engine's per-row figures (same rules as payroll).
  const cost = await labourCost(admin, { from, to, employeeId, statuses: ['approved', 'locked'] })

  const rows: TimesheetRow[] = []
  let entityName = '—'

  for (const t of raw) {
    if (t.business_entities?.name) entityName = t.business_entities.name
    const fig = cost.rows[t.id]
    const byHand = !t.clock_sessions
    rows.push({
      date: fmtDay(t.work_date),
      clockIn: byHand ? 'by hand' : fmtTime(t.clock_sessions?.clocked_in_at ?? null),
      clockOut: byHand ? 'by hand' : fmtTime(t.clock_sessions?.clocked_out_at ?? null),
      location: t.work_location === 'site' ? 'Onsite' : t.work_location === 'workshop' ? 'Offsite' : '—',
      project: t.projects?.name ?? '—',
      regularHours: fig ? round2(fig.bands.regular) : 0,
      overtimeHours: fig ? round2(LOADED_BANDS.reduce((s, b) => s + fig.bands[b], 0)) : 0,
      totalHours: round2(Number(t.hours)),
    })
  }

  // Load the Build One + ARKO logos as data URIs (react-pdf needs an inline source).
  const loadLogo = async (file: string): Promise<string> => {
    try {
      const buf = await readFile(path.join(process.cwd(), 'public', file))
      return `data:image/png;base64,${buf.toString('base64')}`
    } catch {
      return ''
    }
  }
  const [buildOneLogo, arkoLogo] = await Promise.all([
    loadLogo('buildone.png'),
    loadLogo('Arko logo.png'),
  ])

  const generatedAt = new Date().toLocaleString('en-AU', {
    timeZone: 'Australia/Melbourne', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  })

  const buffer = await renderToBuffer(
    TimesheetPdf({
      buildOneLogo,
      arkoLogo,
      employeeName: profile?.name ?? 'Employee',
      employeeEmail: profile?.email ?? '',
      entityName,
      periodLabel: fmtRange(from, to),
      generatedAt,
      rows,
    }),
  )

  const safeName = (profile?.name ?? 'employee').replace(/[^a-z0-9]+/gi, '-').toLowerCase()
  const fileName = `timesheet-${safeName}-${from}-to-${to}.pdf`

  return new Response(buffer as any, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${fileName}"`,
    },
  })
}
