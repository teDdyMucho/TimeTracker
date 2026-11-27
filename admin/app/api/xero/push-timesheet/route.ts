import { NextRequest, NextResponse } from 'next/server'
import { createClient, createAdminClient } from '@/lib/server'
import { PAY_BANDS } from '@/lib/payroll'
import { aggregateEmployeeBandsByDay, employerMap, normalizePayConfig } from '@/lib/labour-cost'
import { allRows } from '@/lib/all-rows'
import { loadJobLinks } from '@/lib/xero-job-check'
import {
  getValidXeroToken,
  fetchXeroEmployees,
  fetchXeroPayItems,
  fetchTimesheetTracking,
  fetchXeroPayCalendars,
  fetchXeroEmployeeCalendarId,
  fetchXeroTimesheets,
  fetchXeroTimesheetsSince,
  fetchXeroLeaveApplications,
  postXeroTimesheet,
  postXeroLeave,
} from '@/lib/xero'
import {
  anythingSent,
  newPushState,
  pushChunk,
  pushDigest,
  readPushState,
  signPushState,
  summarisePush,
  type PushLeave,
  type XeroPort,
} from '@/lib/xero-push'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * How long one request may keep starting new Xero work. The host (Netlify)
 * ends a request that runs too long and answers 502 (see lib/xero-push.ts), so
 * a push that needs longer than this stops here and the browser continues it
 * with the next request.
 */
const BUDGET_MS = Math.max(500, Number(process.env.XERO_PUSH_BUDGET_MS) || 5000)

/**
 * Push approved worked hours to Xero as DRAFT timesheets.
 *   POST /api/xero/push-timesheet?run=<payrollRunId>
 *   POST /api/xero/push-timesheet?entity=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD
 *
 * One timesheet per employee, one line per pay band (mapped to a Xero earnings
 * rate) and Xero job (from the project the hours were logged on — Xero →
 * Project jobs). Once approved in Xero, the hours flow into the matching
 * draft pay run.
 * Requires the payroll.timesheets scope.
 *
 * With `&resume=1` the push runs as several short requests (see
 * lib/xero-push.ts): an unfinished answer is `{ done: false, state, progress,
 * waitSeconds? }`, and the caller posts `{ state }` back to continue. Without
 * it the whole push runs in this one request, as it always did.
 *   ?dryRun=1 — read and decide, write nothing to Xero or the run.
 */
export async function POST(req: NextRequest) {
  const started = Date.now()
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'not_authenticated' }, { status: 401 })
  const { data: me } = await supabase.from('profiles').select('role, portal_admin').eq('id', user.id).maybeSingle()
  if (!(me?.role === 'admin' || me?.portal_admin === true)) return NextResponse.json({ error: 'admin_only' }, { status: 403 })

  const admin = createAdminClient()
  const sp = req.nextUrl.searchParams
  const runId = sp.get('run')
  const dryRun = sp.get('dryRun') === '1'
  const resume = sp.get('resume') === '1'
  let entityId = sp.get('entity') ?? ''
  let from = sp.get('from') ?? ''
  let to = sp.get('to') ?? ''

  if (runId) {
    const { data: run } = await admin
      .from('payroll_runs')
      .select('business_entity_id, period_start, period_end')
      .eq('id', runId).maybeSingle()
    if (!run) return NextResponse.json({ error: 'run_not_found' }, { status: 404 })
    entityId = run.business_entity_id
    from = run.period_start
    to = run.period_end
  }
  if (!entityId || !from || !to) {
    return NextResponse.json({ error: 'missing_params' }, { status: 400 })
  }

  const { data: entity } = await admin
    .from('business_entities')
    .select('id, name, pay_config, xero_tenant_id')
    .eq('id', entityId).maybeSingle()
  if (!entity?.xero_tenant_id) {
    return NextResponse.json({ error: 'not_connected', hint: 'Connect this entity to Xero first.' }, { status: 400 })
  }
  const tenant: string = entity.xero_tenant_id

  // The state of a push that is under way, sent back by the browser. It is
  // signed, and only continues the push (run, period, live or dry) it came from.
  const scope = [runId ?? '', entity.id, from, to, dryRun ? 'dry' : 'live'].join('|')
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''
  let sent: any = null
  if (resume) { try { sent = await req.json() } catch { sent = null } }
  const carried = sent?.state ? readPushState(sent.state, secret, scope) : null
  if (sent?.state && !carried) {
    return NextResponse.json({
      code: 'stale_state',
      error: 'This push could not be continued. Press Push to Xero again — what was already sent is kept, not duplicated.',
    }, { status: 409 })
  }
  const state = carried ?? newPushState(scope, from, to)

  // PRD §16 sync status: mark the run pending while we talk to Xero, then
  // success / partial / failed below. The outcome is recorded ON the run
  // (xero_sync_note, 0033) so the pay-run list says why, not just the word.
  const setSync = async (status: 'pending' | 'success' | 'partial' | 'failed', exported = false, note?: string) => {
    if (!runId) return
    const patch: Record<string, unknown> = { xero_sync_status: status }
    if (exported) patch.status = 'exported'
    if (note !== undefined) { patch.xero_sync_note = note.slice(0, 2000); patch.xero_synced_at = new Date().toISOString() }
    await admin.from('payroll_runs').update(patch).eq('id', runId)
  }
  // 'partial' = some people went through and some did not (the run keeps its
  // draft status; push again after fixing the reasons). 'failed' = nothing sent.
  const failRun = async (reason: string, status: 'failed' | 'partial' = 'failed') => {
    await setSync(status, false, reason)
    // PRD §18 admin notification: "Failed Xero Sync".
    const { data: admins } = await admin.from('profiles').select('id').or('role.eq.admin,portal_admin.eq.true').eq('status', 'active')
    const rows = (admins ?? []).map((a: any) => ({
      profile_id: a.id, type: 'xero_sync_failed',
      title: `${status === 'partial' ? 'Xero push partly sent' : 'Xero push failed'} — ${entity.name}`,
      body: `${from} – ${to}: ${reason}`.slice(0, 500),
    }))
    if (rows.length) await admin.from('notifications').insert(rows)
  }

  // 1. Aggregate our timesheet hours into per-employee pay bands. overtime_status
  //    feeds the entity's "overtime must be approved" rule (PRD §10). Rows from
  //    every entity are loaded so the unpaid break is deducted once per day;
  //    only this entity's rows contribute hours (see aggregateEmployeeBandsByDay).
  const tsRows = await allRows((a, b) => admin
    .from('timesheets')
    .select('id, profile_id, project_id, work_location, work_date, hours, overtime_status, business_entity_id, created_at, clock_sessions(clocked_in_at), profiles!timesheets_profile_id_fkey!inner(name, email, flat_rate, status, employer_entity_id, xero_payroll, unpaid_break_exempt)')
    .eq('profiles.status', 'active') // deactivated staff are never pushed
    .gte('work_date', from).lte('work_date', to)
    .eq('status', 'approved') // only approved attendance is paid
    .order('id').range(a, b))

  const { data: holRows } = await admin
    .from('public_holidays').select('date').gte('date', from).lte('date', to)
  const holidays = new Set((holRows ?? []).map((h: any) => h.date as string))
  // Flat-rate workers: all hours on the ordinary band, so Xero gets no
  // overtime/weekend lines for them.
  const flatRateIds = new Set(
    ((tsRows ?? []) as any[]).filter((r) => r.profiles?.flat_rate).map((r) => r.profile_id as string),
  )
  // People not paid through Xero (directors, anyone paid another way): their
  // hours still cost the project, but the push lists them as skipped instead
  // of failing the whole run because Xero has no such employee.
  const notOnXero = new Set(
    ((tsRows ?? []) as any[]).filter((r) => r.profiles?.xero_payroll === false).map((r) => r.profile_id as string),
  )
  // TV6: an employee's hours go to their EMPLOYER's Xero payroll, whichever company's project they worked on.
  const employees = aggregateEmployeeBandsByDay((tsRows ?? []) as any, holidays, normalizePayConfig(entity.pay_config), flatRateIds, { entityId: entity.id, employerOf: employerMap((tsRows ?? []) as any) })

  // The hours sent to Xero are recomputed from attendance, so they must match
  // what the run page / PDF / CSV show. If attendance was approved (or the pay
  // rules changed) after the run was created, make the admin Recalculate first
  // instead of silently sending different figures.
  if (runId) {
    const { data: stored } = await admin.from('payroll_entries').select('profile_id, band_hours').eq('payroll_run_id', runId)
    const storedMap = new Map(((stored ?? []) as any[]).map((e) => [e.profile_id as string, (e.band_hours ?? {}) as Record<string, number>]))
    const drift = new Set<string>()
    for (const emp of employees) {
      const s = storedMap.get(emp.profileId)
      if (!s) { drift.add(emp.name); continue }
      for (const band of PAY_BANDS) {
        const now = Object.values(emp.byBand[band] ?? {}).reduce((a, b) => a + b, 0)
        if (Math.abs(now - Number(s[band] || 0)) > 0.011) { drift.add(emp.name); break }
      }
    }
    for (const pid of storedMap.keys()) if (!employees.some((e) => e.profileId === pid)) drift.add('an employee no longer on the run')
    if (drift.size > 0) {
      // `error` is what the Push dialog shows, so it carries the plain-English text.
      const error = `The hours on this run no longer match the approved attendance (${[...drift].join(', ')}). Click Recalculate on the run, check it, then push again.`
      // Attendance changed while a push was under way: say so on the run
      // instead of leaving it "pending".
      if (carried && !dryRun) await failRun(`Push stopped part-way. ${error}`, anythingSent(carried) ? 'partial' : 'failed')
      return NextResponse.json({ code: 'run_out_of_date', error }, { status: 409 })
    }
  }

  // Approved leave that overlaps this period is pushed with the timesheets.
  const { data: leaveData } = await admin
    .from('leave_requests')
    .select('profile_id, leave_type, start_date, end_date, profiles(name, email, business_access)')
    .eq('status', 'approved')
    .lte('start_date', to).gte('end_date', from)
  const leaves: PushLeave[] = ((leaveData ?? []) as any[])
    .filter((l) => (l.profiles?.business_access ?? []).includes(entity.id))
    .map((l) => ({
      key: [l.profile_id, l.leave_type, l.start_date, l.end_date].join('|'),
      name: l.profiles?.name ?? 'Employee',
      email: l.profiles?.email ?? null,
      leaveType: l.leave_type,
      startDate: l.start_date,
      endDate: l.end_date,
    }))

  // Which Xero job each project's hours go to, in THIS company's Xero (Xero →
  // Project jobs). Projects of the other company are in the list too: people
  // are paid by their employer whichever company's project they worked on.
  const [allLinks, { data: projectRows }] = await Promise.all([
    loadJobLinks(admin),
    admin.from('projects').select('id, name'),
  ])
  const jobLinks = allLinks[entity.id]?.projects ?? {}
  const projectNames = Object.fromEntries(((projectRows ?? []) as any[]).map((p) => [p.id as string, p.name as string]))

  // What this push sends, as a fingerprint. If attendance was approved and the
  // run recalculated between two requests of one push, the people already sent
  // would keep the old hours while the run is marked exported: stop instead.
  const digest = pushDigest(employees, notOnXero, leaves, jobLinks)
  if (carried && carried.digest !== digest) {
    const error = 'The hours on this run, their projects or the Xero jobs chosen for them changed while the push was running. Press Push to Xero again to send the current figures — timesheets already in Xero are updated, not duplicated.'
    if (!dryRun) await failRun(`Push stopped part-way. ${error}`, anythingSent(carried) ? 'partial' : 'failed')
    return NextResponse.json({ code: 'hours_changed', error }, { status: 409 })
  }
  if (!carried) state.digest = digest

  // The note is what the run shows if this request (or a later one) never
  // comes back: a push cut off by the host leaves no other trace.
  if (!dryRun && !carried) await setSync('pending', false, 'Started. If this message stays, press Push to Xero again — what was sent is kept, not duplicated.')

  let latest = state
  try {
    // 2. Talk to Xero: as much as fits in this request.
    const token = await getValidXeroToken(tenant)
    const xero: XeroPort = {
      employees: () => fetchXeroEmployees(token, tenant),
      payItems: () => fetchXeroPayItems(token, tenant),
      tracking: () => fetchTimesheetTracking(token, tenant),
      calendars: () => fetchXeroPayCalendars(token, tenant),
      employeeCalendarId: (id) => fetchXeroEmployeeCalendarId(token, tenant, id),
      timesheetsSince: (since) => fetchXeroTimesheetsSince(token, tenant, since),
      timesheetsFor: (id) => fetchXeroTimesheets(token, tenant, id),
      postTimesheet: (input) => postXeroTimesheet(token, tenant, input),
      leaveApplications: (id) => fetchXeroLeaveApplications(token, tenant, id),
      postLeave: (input) => postXeroLeave(token, tenant, input),
    }
    const out = await pushChunk({
      entityName: entity.name, from, to, employees, notOnXero, leaves, jobLinks, projectNames, dryRun, state,
      deadline: resume ? started + BUDGET_MS : Infinity,
      resumable: resume,
      xero,
    })
    latest = out.state

    if (!out.finished) {
      // More to do: hand the state back and say how far the push has got. The
      // note stays on the run if the browser never comes back for the rest.
      if (!dryRun) {
        await setSync('pending', false, `${out.state.done.length} of ${employees.length} employees done so far. If this message stays, press Push to Xero again to finish — what was sent is kept, not duplicated.`)
      }
      return NextResponse.json({
        done: false,
        state: signPushState(out.state, secret),
        progress: { processed: out.state.done.length + out.state.leaveDone.length, total: employees.length + leaves.length },
        waitSeconds: out.waitSeconds,
      })
    }

    // 3. Record the outcome on the run (PRD §16): every employee pushed →
    //    success and the run becomes "exported"; anything else → partial or
    //    failed, with an admin alert.
    const sum = summarisePush(out.state, dryRun)
    if (sum.outcome === 'success') await setSync('success', true, sum.runNote)
    else if (sum.outcome === 'partial' || sum.outcome === 'failed') await failRun(sum.runNote, sum.outcome)

    return NextResponse.json({
      done: true,
      entity: entity.name,
      period: { from, to },
      xeroPeriod: { from: out.state.xeroFrom, to: out.state.xeroTo },
      dryRun,
      pushed: sum.pushed,
      total: sum.total,
      leavePushed: sum.leavePushed,
      leaveTotal: sum.leaveTotal,
      note: sum.note,
      results: sum.results,
      leaveResults: sum.leaveResults,
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Unexpected error while talking to Xero.'
    // A dry run records nothing, including its own failure.
    if (!dryRun) await failRun(msg, anythingSent(latest) ? 'partial' : 'failed')
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
