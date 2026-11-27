/**
 * The Xero timesheet push, as a job that can stop and continue.
 *
 * Why it is shaped like this: the dashboard runs on Netlify, which ends a
 * request that runs too long and answers with a bare 502. A push used to make
 * every Xero call one after another inside a single request (two per employee,
 * about nine before the first). For eight people that took 7–8 seconds when
 * everything was fast and longer on a cold or slow start, and it "frequently"
 * failed with "Push failed (502)" — Build One, 5 Nov 2026.
 *
 * What is measured: the timings, from Xero's own timestamps of that day's
 * pushes. What is inferred: the cut-off, which fits about 10 seconds. The
 * host's log was not available, and Netlify has documented 10, 26 and 60
 * seconds at different times and plans. So this does not rely on the number:
 * every request is now a few seconds long, and a 502 is retried.
 *
 * Now:
 *   - what Xero already holds is read in ONE request for everyone, not one per
 *     employee;
 *   - timesheets are sent three at a time in parallel (Xero allows five
 *     concurrent calls per organisation; the reads never use more than four);
 *   - a push is a series of short requests. Each does what fits before its
 *     deadline, then returns a signed `state` naming who is done. The browser
 *     sends that state back to continue, and waits first when Xero asks it to
 *     (60 calls a minute per organisation).
 *
 * Jobs (7 Nov 2026): each line of a timesheet says which Xero job the hours
 * belong to. A person's hours are split by the project and place they were
 * logged on, and each project is linked to a job on Xero → Project jobs
 * (lib/xero-jobs.ts). Before, every line was sent with the first job in
 * Xero's list, so all hours landed on one job. A project with no job chosen
 * stops that person's timesheet with the reason — it is never guessed.
 *
 * Nothing here imports Next or Supabase. Xero is reached through the
 * `XeroPort` the route passes in, so the whole flow runs against a fake Xero
 * in tests. Real Xero is never written to by a test.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { PAY_BANDS } from './payroll'
import { jobsOf, resolveJob, type JobLink, type WorkPlace } from './xero-jobs'
import {
  isXeroRateLimit,
  alignToOneCalendar,
  decideExistingTimesheet,
  matchEarningsRateId,
  matchLeaveTypeId,
  type ExistingTimesheetDecision,
  type XeroEarningsRate,
  type XeroEmployee,
  type XeroExistingTimesheet,
  type XeroLeaveType,
  type XeroPayCalendar,
  type XeroPostResult,
  type XeroTimesheetLine,
  type XeroTimesheetTracking,
} from './xero'

// ── Inputs ───────────────────────────────────────────────────────────────────

/** Part of one day: the hours logged on one project at one place (before the break), with that part's share of the day's paid bands. */
export interface PushPart { projectId: string | null; place: WorkPlace; hours: number; bands: Record<string, number> }

/** One person's hours for the period: band → date → hours (aggregateEmployeeBandsByDay). */
export interface PushEmployee {
  profileId: string
  name: string
  email: string | null
  byBand: Record<string, Record<string, number>>
  /** date → that day's hours by project and place, in the order they were worked, each with its share of the day's bands (labour-cost allocateDay). */
  parts: Record<string, PushPart[]>
}

/** One approved leave request overlapping the period. `key` identifies it across requests. */
export interface PushLeave {
  key: string
  name: string
  email: string | null
  leaveType: string
  startDate: string
  endDate: string
}

export interface XeroTimesheetPost {
  employeeId: string
  startDate: string
  endDate: string
  lines: XeroTimesheetLine[]
  timesheetId?: string | null
}
export interface XeroLeavePost { employeeId: string; leaveTypeId: string; title: string; startDate: string; endDate: string }

/** Everything the push needs from Xero. The route binds these to a token and an organisation. */
export interface XeroPort {
  employees(): Promise<XeroEmployee[]>
  payItems(): Promise<{ rates: XeroEarningsRate[]; leaveTypes: XeroLeaveType[] }>
  tracking(): Promise<XeroTimesheetTracking>
  calendars(): Promise<XeroPayCalendar[]>
  employeeCalendarId(employeeId: string): Promise<string | null>
  /** Timesheets of every employee starting on or after `since` (one request per 100). */
  timesheetsSince(since: string): Promise<XeroExistingTimesheet[]>
  /** One employee's timesheets — the fallback when the bulk read is refused. */
  timesheetsFor(employeeId: string): Promise<XeroExistingTimesheet[]>
  postTimesheet(input: XeroTimesheetPost): Promise<XeroPostResult>
  leaveApplications(employeeId: string): Promise<{ id: string; leaveTypeId: string; startDate: string; endDate: string }[]>
  postLeave(input: XeroLeavePost): Promise<XeroPostResult>
}

// ── Results ──────────────────────────────────────────────────────────────────

export interface PushResult {
  employee: string
  ok: boolean
  /** created | updated | approved | paid | skipped | mismatch | "would be created" … */
  action?: string
  note?: string
  warning?: string
  reason?: string
  error?: string
  status?: number | string
  unmapped?: string[]
  /** Hours per Xero job on the timesheet that was (or would be) sent. */
  jobs?: { name: string; hours: number }[]
  /** 'jobs': the row failed over the Xero jobs chosen for its projects (Xero → Project jobs is where to fix it). */
  code?: 'jobs'
}

export interface LeaveResult {
  employee: string
  ok: boolean
  leaveType?: string
  dates?: string
  action?: string
  reason?: string
  error?: string
}

// ── State carried between requests ───────────────────────────────────────────

export interface PushState {
  v: 1
  /** run | entity | period | live or dry. A state only continues the push it came from. */
  scope: string
  /** Profile ids already dealt with. */
  done: string[]
  /** Leave keys already dealt with. */
  leaveDone: string[]
  results: PushResult[]
  leaveResults: LeaveResult[]
  /** The Xero pay-calendar period the last timesheet was aligned to (shown in the result). */
  xeroFrom: string
  xeroTo: string
  /** Fingerprint of the hours and leave this push set out to send (pushDigest). */
  digest: string
}

export function newPushState(scope: string, from: string, to: string, digest = ''): PushState {
  return { v: 1, scope, done: [], leaveDone: [], results: [], leaveResults: [], xeroFrom: from, xeroTo: to, digest }
}

/**
 * A fingerprint of everything a push sends: each person's hours per band and
 * day, who is skipped, and the leave. A push runs over several requests; if
 * attendance is approved and the run recalculated in between, the people
 * already sent would keep the old hours while the run is marked exported. The
 * route compares this on every request and stops the push when it differs.
 */
export function pushDigest(employees: PushEmployee[], notOnXero: Set<string>, leaves: PushLeave[], jobLinks: Record<string, JobLink> = {}): string {
  // Only the links of projects this push touches: a job saved for some other
  // project while a push is running must not stop the push.
  const used = new Set<string>()
  for (const e of employees) for (const ps of Object.values(e.parts ?? {})) for (const p of ps) if (p.projectId) used.add(p.projectId)
  const body = JSON.stringify([
    [...employees]
      .sort((a, b) => a.profileId.localeCompare(b.profileId))
      .map((e) => [
        e.profileId, e.name, e.email,
        PAY_BANDS.map((b) => Object.entries(e.byBand[b] ?? {}).sort(([x], [y]) => x.localeCompare(y))),
        // Which project and place the hours are on, and which job each goes to:
        // a change to either between two requests would split one push in two.
        Object.entries(e.parts ?? {}).sort(([x], [y]) => x.localeCompare(y)).map(([d, ps]) => [d, ps.map((p) => [p.projectId, p.place, p.hours, PAY_BANDS.map((b) => p.bands?.[b] ?? 0)])]),
      ]),
    [...notOnXero].sort(),
    leaves.map((l) => l.key).sort(),
    [...used].sort().map((id) => [id, jobLinks[id]?.workshop ?? null, jobLinks[id]?.site ?? null]),
  ])
  return createHash('sha256').update(body).digest('base64url').slice(0, 22)
}

const mac = (payload: string, secret: string) => createHmac('sha256', secret).update(payload).digest('base64url')

/** Serialise a state for the browser to hold. Signed, so what comes back is what was sent. */
export function signPushState(state: PushState, secret: string): string {
  const payload = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url')
  return `${payload}.${mac(payload, secret)}`
}

/** The state inside a token, or null when it was altered, is malformed or belongs to another push. */
export function readPushState(token: unknown, secret: string, scope: string): PushState | null {
  if (typeof token !== 'string' || !secret) return null
  const dot = token.lastIndexOf('.')
  if (dot < 1) return null
  const payload = token.slice(0, dot)
  const given = Buffer.from(token.slice(dot + 1))
  const wanted = Buffer.from(mac(payload, secret))
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null
  try {
    const s = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (s?.v !== 1 || s.scope !== scope) return null
    if (![s.done, s.leaveDone, s.results, s.leaveResults].every(Array.isArray)) return null
    if (typeof s.digest !== 'string') s.digest = ''
    return s as PushState
  } catch {
    return null
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const LEAVE_TITLES: Record<string, string> = {
  annual: 'Annual Leave', sick: 'Sick / Personal Leave', personal: 'Personal Leave', unpaid: 'Unpaid Leave',
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** Flatten a Xero error body to a readable message. */
export function xeroErrorText(body: any): string {
  const v = body?.Elements?.[0]?.ValidationErrors
  if (Array.isArray(v) && v.length) return v.map((e: any) => e?.Message ?? String(e)).join('; ')
  if (body?.Message) return String(body.Message)
  return typeof body === 'string' ? body : JSON.stringify(body)
}

/** Number of days (inclusive) between two ISO dates. */
function daysInPeriod(from: string, to: string): number {
  const a = new Date(from + 'T00:00:00Z').getTime()
  const b = new Date(to + 'T00:00:00Z').getTime()
  return Math.round((b - a) / 86_400_000) + 1
}

function addDays(date: string, days: number): string {
  return new Date(new Date(date + 'T00:00:00Z').getTime() + days * 86_400_000).toISOString().slice(0, 10)
}

const leaveDates = (l: PushLeave) => (l.startDate === l.endDate ? l.startDate : `${l.startDate} – ${l.endDate}`)

/** Where a part of a day goes: a Xero tracking option id, or null for a line without a job. */
type JobOf = (part: PushPart) => string | null

/**
 * The timesheet lines for one person, each day's hours on its own day.
 *
 * Without `jobOf`: one line per band that has hours and a matching Xero rate,
 * no job on it. With `jobOf`: one line per band AND job — each part of a day
 * (one project at one place) brings its own share of the day's bands, decided
 * in the order the parts were worked (labour-cost allocateDay: the break off
 * the earliest hours, then regular, then overtime), the same split the
 * Timesheets export and the cost reports show.
 */
function buildLines(
  emp: PushEmployee, rates: XeroEarningsRate[], xeroFrom: string, xeroTo: string, jobOf: JobOf | null,
  jobName: (id: string) => string = (id) => id,
): { lines: XeroTimesheetLine[]; unmapped: string[]; jobs: { name: string; hours: number }[] } {
  const nDays = daysInPeriod(xeroFrom, xeroTo)
  const startMs = new Date(xeroFrom + 'T00:00:00Z').getTime()
  const dayIndex = (date: string) => Math.round((new Date(date + 'T00:00:00Z').getTime() - startMs) / 86_400_000)
  const lines: XeroTimesheetLine[] = []
  const unmapped: string[] = []
  const jobCents = new Map<string, number>() // '' = no job
  for (const band of PAY_BANDS) {
    const perDay = emp.byBand[band] ?? {}
    const bandTotal = Object.values(perDay).reduce((a, b) => a + b, 0)
    if (bandTotal <= 0) continue
    const rateId = matchEarningsRateId(band, rates)
    if (!rateId) { unmapped.push(band); continue }
    // NumberOfUnits is a per-day array over the aligned period. Counted in
    // hundredths of an hour so nothing is lost or invented by rounding.
    const byJob = new Map<string, number[]>()
    const add = (job: string, i: number, cents: number) => {
      if (cents <= 0) return
      const units = byJob.get(job) ?? new Array(nDays).fill(0)
      units[i] += cents
      byJob.set(job, units)
      jobCents.set(job, (jobCents.get(job) ?? 0) + cents)
    }
    for (const [date, h] of Object.entries(perDay)) {
      // Hours whose date fell outside the aligned window go on the last day, so
      // the total is never lost (run period vs. pay calendar mismatch).
      const at = dayIndex(date)
      const i = at >= 0 && at < nDays ? at : nDays - 1
      const cents = Math.round(h * 100)
      const parts = jobOf ? (emp.parts?.[date] ?? []) : []
      if (!jobOf || parts.length === 0) { add('', i, cents); continue }
      // The parts' shares of this band add up to the band's hours (allocateDay); a hundredth of
      // rounding either way lands on the last part so the timesheet still equals the pay run.
      const shares = parts.map((p) => Math.round((p.bands?.[band] ?? 0) * 100))
      shares[shares.length - 1] += cents - shares.reduce((a, b) => a + b, 0)
      parts.forEach((p, k) => add(jobOf(p) ?? '', i, shares[k]))
    }
    // A fixed order: by job name, the line without a job last.
    const ordered = [...byJob.entries()].sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : jobName(a).localeCompare(jobName(b)) || a.localeCompare(b)))
    for (const [job, units] of ordered) {
      lines.push({ earningsRateId: rateId, numberOfUnits: units.map((c) => c / 100), trackingItemId: job || null })
    }
  }
  const jobs = [...jobCents.entries()]
    .map(([job, cents]) => ({ name: job ? jobName(job) : 'No job', hours: cents / 100 }))
    .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name))
  return { lines, unmapped, jobs }
}

/** "Cotham Rd (workshop and site hours)" — the projects of one person that have no usable job, for the reason shown. */
function describeUnlinked(items: { project: string; place: WorkPlace; gone?: string }[]): string {
  const byProject = new Map<string, { places: Set<WorkPlace>; gone: Set<string> }>()
  for (const it of items) {
    const e = byProject.get(it.project) ?? { places: new Set<WorkPlace>(), gone: new Set<string>() }
    e.places.add(it.place)
    if (it.gone) e.gone.add(it.gone)
    byProject.set(it.project, e)
  }
  return [...byProject.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project, e]) => {
      const places = [...e.places].sort().reverse().join(' and ') // workshop before site
      const gone = e.gone.size ? `; "${[...e.gone].join('", "')}" is no longer a job in Xero` : ''
      return `${project} (${places} hours${gone})`
    })
    .join(', ')
}

/** The row for a timesheet Xero already holds as approved or paid: never changed by a push. */
function keptResult(
  emp: PushEmployee, decision: Extract<ExistingTimesheetDecision, { action: 'keep' }>, ourHours: number, unmapped: string[],
): PushResult {
  const label = decision.status === 'PROCESSED' ? 'already paid in Xero' : 'already approved in Xero'
  const un = unmapped.length ? unmapped : undefined
  if (decision.status === 'PROCESSED') {
    // Paid: Xero will not change it, so it never blocks the run. A difference
    // is shown as a warning for the next Xero pay run.
    return {
      employee: emp.name, ok: true, action: 'paid', unmapped: un,
      note: `${label} (${decision.xeroHours} h) — not changed.`,
      warning: decision.mismatch ? `This run has ${ourHours} h but Xero paid ${decision.xeroHours} h — adjust the difference in the next Xero pay run.` : undefined,
    }
  }
  if (decision.mismatch) {
    // Approved but not yet paid: the client can still revert it to draft in Xero.
    return {
      employee: emp.name, ok: false, action: 'mismatch', status: decision.status,
      reason: `${label} with ${decision.xeroHours} h, but this run has ${ourHours} h. Revert it to draft in Xero and push again, or accept the Xero figure.`,
    }
  }
  return { employee: emp.name, ok: true, action: 'approved', note: `${label} (${decision.xeroHours} h) — not changed.`, unmapped: un }
}

const RATE_LIMITED = 'Xero is limiting requests for this organisation — wait a minute, then push again.'
/**
 * The longest pause the browser is asked to sit through. Xero's per-minute and
 * concurrency limits clear within a minute; a longer Retry-After is the daily
 * limit, and holding a dialog open for hours helps nobody.
 */
const MAX_WAIT_SECONDS = 90
const limitText = (seconds: number) => `Xero is not accepting more requests for this organisation for about ${Math.ceil(seconds / 60)} minutes (its request limit was reached). Push again after that — what was already sent is kept, not duplicated.`

/** A unit of work either finished (with a row for the result) or must wait for Xero's rate limit. */
type Outcome<R> = { result: R; period?: { from: string; to: string } } | { wait: number }

// ── The push ─────────────────────────────────────────────────────────────────

export interface PushChunkInput {
  entityName: string
  from: string
  to: string
  employees: PushEmployee[]
  /** Profile ids of people not paid through Xero payroll: listed as skipped, never sent. */
  notOnXero: Set<string>
  leaves: PushLeave[]
  /** project id → the Xero job chosen for it in THIS company's Xero (Xero → Project jobs). */
  jobLinks?: Record<string, JobLink>
  /** project id → name, for the reasons shown. */
  projectNames?: Record<string, string>
  /** Read and decide, write nothing. */
  dryRun: boolean
  state: PushState
  /** Start no new work after this moment (ms since epoch). Infinity = finish in this call. */
  deadline: number
  /** false = the caller cannot come back for more: a rate limit becomes a failed row, not a wait. */
  resumable: boolean
  /** Timesheets sent at once. Xero allows five concurrent calls per organisation. */
  concurrency?: number
  now?: () => number
  xero: XeroPort
}

export interface PushChunkOutput {
  state: PushState
  finished: boolean
  /** Xero asked for a pause: call again after this many seconds. */
  waitSeconds?: number
}

/**
 * Do as much of the push as fits before `deadline`, starting from `state`.
 * Always makes progress when there is work left (at least one group is
 * handled), so repeated calls end.
 */
export async function pushChunk(input: PushChunkInput): Promise<PushChunkOutput> {
  const now = input.now ?? Date.now
  const concurrency = Math.max(1, input.concurrency ?? 3)
  const x = input.xero
  const { from, to, dryRun } = input
  const state: PushState = JSON.parse(JSON.stringify(input.state))

  const pending = input.employees.filter((e) => !state.done.includes(e.profileId))
  // The same leave listed twice (same person, type and dates) is one leave: filed once.
  const leaveKeys = new Set<string>()
  const pendingLeave = input.leaves.filter((l) => !state.leaveDone.includes(l.key) && !leaveKeys.has(l.key) && !!leaveKeys.add(l.key))
  if (pending.length === 0 && pendingLeave.length === 0) return { state, finished: true }

  // People not paid through Xero need no Xero call at all.
  const toSend: PushEmployee[] = []
  for (const emp of pending) {
    if (input.notOnXero.has(emp.profileId)) {
      state.results.push({ employee: emp.name, ok: true, action: 'skipped', note: 'Not paid through Xero payroll (Employees → Edit → "Paid through Xero payroll").' })
      state.done.push(emp.profileId)
    } else toSend.push(emp)
  }

  // ── Read what the push needs, all at once ──────────────────────────────────
  let xeroEmployees: XeroEmployee[]
  let rates: XeroEarningsRate[] = []
  let leaveTypes: XeroLeaveType[] = []
  let tracking: XeroTimesheetTracking | null = null
  let calendars: XeroPayCalendar[] = []
  let bulk: XeroExistingTimesheet[] | null = null
  try {
    const sending = toSend.length > 0
    // Xero allows five calls at once per organisation (a sixth is answered
    // 429). Four reads here, then tracking, which is two reads of its own.
    const [emps, items, cals, sheets] = await Promise.all([
      x.employees(),
      x.payItems(),
      sending ? x.calendars() : [],
      // An aligned pay period starts at most a pay period before `from`; 31
      // days covers weekly, fortnightly and monthly calendars. If Xero refuses
      // the filter, each employee is looked up separately instead (as before).
      sending
        ? x.timesheetsSince(addDays(from, -31)).catch((e) => { if (isXeroRateLimit(e)) throw e; return null })
        : null,
    ])
    xeroEmployees = emps; rates = items.rates; leaveTypes = items.leaveTypes
    calendars = cals; bulk = sheets
    tracking = sending ? await x.tracking() : null
  } catch (e) {
    if (isXeroRateLimit(e)) {
      if (e.retryAfter > MAX_WAIT_SECONDS) throw new Error(limitText(e.retryAfter))
      if (input.resumable) return { state, finished: false, waitSeconds: e.retryAfter }
    }
    throw e
  }

  const byEmail = new Map(xeroEmployees.filter((e) => e.email).map((e) => [e.email!.toLowerCase(), e]))
  const byName = new Map(xeroEmployees.map((e) => [e.name.toLowerCase(), e]))
  const findXero = (name: string, email: string | null) => (email && byEmail.get(email.toLowerCase())) || byName.get(name.toLowerCase())

  // Xero only accepts a timesheet whose dates line up exactly with the
  // employee's pay-calendar period. The pay run's period may not (it can start
  // mid-week), so the window is snapped to that calendar per employee.
  const calendarById = new Map(calendars.map((c) => [c.id, c]))
  const soleCalendar = calendars.length === 1 ? calendars[0] : null
  const calIdCache = new Map<string, string | null>()

  // Jobs. When payroll Settings names a timesheet category, every line says
  // which job it is for, from the project links. When it names none, lines
  // are sent without a job, and only if Xero then insists on one are they
  // split by the links (against the organisation's first tracking category).
  // A job is never guessed: until 7 Nov 2026 the first option in Xero's list
  // was attached to every line, which put all hours on one job.
  // A named category with no active option at all counts as none named
  // (lines go without a job, as before), so nothing is refused over a job
  // that cannot be chosen (jobsOf).
  const { options: jobOptions, upFront: jobsUpFront } = jobsOf(tracking)
  const jobIds = new Set(jobOptions.map((o) => o.id))
  const jobNames = new Map(jobOptions.map((o) => [o.id, o.name]))
  const jobName = (id: string) => jobNames.get(id) ?? id
  const projectName = (id: string | null) => (id ? (input.projectNames?.[id] ?? 'a project that no longer exists') : 'hours with no project')
  /** Attendance rows always carry a project (timesheets.project_id is not null): hours without one are a fault, not a choice to make. */
  const noProject = (emp: PushEmployee, date: string) => new Error(`${emp.name}'s hours on ${date} have no project behind them, so no Xero job can be chosen for them. This should not happen — tell the developer (the attendance rows must carry a project).`)
  /** For one person: where each part of each day goes, or the projects that have no usable job. */
  const planJobs = (emp: PushEmployee): { jobOf: JobOf; unlinked: string; noJob: string[] } => {
    const missing: { project: string; place: WorkPlace; gone?: string }[] = []
    const noJob = new Set<string>()
    const dates = new Set<string>()
    for (const band of PAY_BANDS) for (const [d, h] of Object.entries(emp.byBand[band] ?? {})) if (h > 0) dates.add(d)
    for (const date of dates) {
      const parts = emp.parts[date] ?? []
      if (parts.length === 0 || parts.some((p) => !p.projectId)) throw noProject(emp, date)
      for (const p of parts) {
        const t = resolveJob(input.jobLinks, jobIds, p.projectId, p.place)
        if (t.kind === 'unlinked') missing.push({ project: projectName(p.projectId), place: p.place, gone: t.gone })
        else if (t.kind === 'none') noJob.add(projectName(p.projectId))
      }
    }
    const jobOf: JobOf = (p) => {
      const t = resolveJob(input.jobLinks, jobIds, p.projectId, p.place)
      return t.kind === 'job' ? t.id : null
    }
    return { jobOf, unlinked: describeUnlinked(missing), noJob: [...noJob].sort() }
  }
  const CHOOSE = 'Choose it on Xero → Project jobs, then push again.'

  const existingBy = bulk ? new Map<string, XeroExistingTimesheet[]>() : null
  if (bulk && existingBy) for (const t of bulk) existingBy.set(t.employeeId, [...(existingBy.get(t.employeeId) ?? []), t])
  // Xero employees a timesheet was sent for in THIS request. The read above no
  // longer describes them, so a second app profile of the same person (two
  // "Dylan Bell" profiles matching one Xero employee) reads Xero afresh, finds
  // the first one's draft and updates it — as the old one-by-one push did.
  const written = new Set<string>()

  const sendOne = async (emp: PushEmployee, xe: XeroEmployee): Promise<Outcome<PushResult>> => {
    let calId = xe.payrollCalendarId
    if (!calId && !soleCalendar) {
      if (!calIdCache.has(xe.id)) calIdCache.set(xe.id, await x.employeeCalendarId(xe.id))
      calId = calIdCache.get(xe.id) ?? null
    }
    const cal = (calId && calendarById.get(calId)) || soleCalendar
    const aligned = cal ? alignToOneCalendar(from, to, cal) : null
    const xeroFrom = aligned?.from ?? from
    const xeroTo = aligned?.to ?? to
    const period = { from: xeroFrom, to: xeroTo }

    // The hours and pay rates first: they do not depend on jobs.
    const plain = buildLines(emp, rates, xeroFrom, xeroTo, null)
    const { unmapped } = plain
    let lines = plain.lines
    const un = unmapped.length ? unmapped : undefined
    if (lines.length === 0) {
      return { period, result: { employee: emp.name, ok: false, reason: `No mappable earnings rates (unmapped: ${unmapped.join(', ') || 'none'}).` } }
    }

    // Idempotent push: a draft from an earlier (partly failed) push is UPDATED
    // in place; a timesheet the client has already approved or paid is left
    // alone and counts as done when the hours agree.
    const ourHours = round2(lines.reduce((a, l) => a + l.numberOfUnits.reduce((p, q) => p + q, 0), 0))
    const span = { startDate: xeroFrom, endDate: xeroTo }
    const held = existingBy && !written.has(xe.id) ? (existingBy.get(xe.id) ?? []) : await x.timesheetsFor(xe.id)
    let decision = decideExistingTimesheet(held, span, ourHours)
    if (decision.action === 'keep') return { period, result: keptResult(emp, decision, ourHours, unmapped) }
    let timesheetId = decision.action === 'update' ? decision.timesheetId : null

    // Jobs: split the lines by project. Decided after the check above, so a
    // timesheet already approved or paid in Xero is never held up by a link.
    let jobs: { name: string; hours: number }[] | undefined
    let withJobs = false
    /** Projects of this person set to "No job" (known once the lines are split by job). */
    let noJob: string[] = []
    /**
     * Switch to lines split by job; the reason when a project has no usable
     * job. Only called when jobs are used, so a company whose Xero has none
     * is never held up by anything here.
     */
    const useJobs = (): string | null => {
      const plan = planJobs(emp)
      if (plan.unlinked) return `No Xero job is chosen for: ${plan.unlinked}. ${CHOOSE}`
      const built = buildLines(emp, rates, xeroFrom, xeroTo, plan.jobOf, jobName)
      lines = built.lines; jobs = built.jobs; noJob = plan.noJob; withJobs = true
      return null
    }
    if (jobsUpFront) {
      const reason = useJobs()
      if (reason) return { period, result: { employee: emp.name, ok: false, reason, code: 'jobs' } }
    }
    if (dryRun) {
      return { period, result: { employee: emp.name, ok: true, action: `would be ${timesheetId ? 'updated' : 'created'}`, note: `${ourHours} h, ${xeroFrom} – ${xeroTo}`, unmapped: un, jobs } }
    }

    const post = () => x.postTimesheet({ employeeId: xe.id, startDate: xeroFrom, endDate: xeroTo, timesheetId, lines })
    written.add(xe.id)
    /** Set when Xero's answer about jobs can only be fixed on Xero → Project jobs. */
    let jobReason: string | null = null
    // Send, and act on what Xero says about jobs:
    //  - it wants a job on every line and none was sent (payroll Settings
    //    names no category, the employee's pay template does) → send again,
    //    split by the project links;
    //  - it wants a job on a line whose project is set to "No job", or does
    //    not accept a job that was sent → stop with the reason. Sending again
    //    without jobs, as was done before, would lose the allocation silently.
    const send = async (): Promise<XeroPostResult> => {
      let r = await post()
      if (r.ok || r.status === 429) return r
      let msg = xeroErrorText(r.body)
      // Sent without jobs and Xero wants them: once more, split by the links.
      if (!withJobs && jobOptions.length > 0 && /TrackingItemID is required/i.test(msg)) {
        jobReason = useJobs()
        if (jobReason) return r
        r = await post()
        if (r.ok || r.status === 429) return r
        msg = xeroErrorText(r.body)
      }
      // Sent with jobs (from the start, or just now) and Xero still objects.
      if (withJobs) {
        if (/TrackingItemID is required/i.test(msg)) {
          jobReason = `Xero wants a job on every line of this timesheet, and ${noJob.length ? noJob.map((n) => `"${n}"`).join(', ') + ' is set to "No job"' : 'one line has none'}. ${CHOOSE}`
        } else if (/Tracking Option .* does not exist/i.test(msg)) {
          jobReason = `Xero did not accept one of the jobs on this timesheet (${msg}). Open Xero → Project jobs, choose the jobs for this person's projects again and save, then push again.`
        }
      }
      return r
    }
    let res = await send()
    if (jobReason) return { period, result: { employee: emp.name, ok: false, reason: jobReason, status: res.status, code: 'jobs' } }
    // Xero says a timesheet exists that the read did not show (it was created
    // in the meantime): look this employee up directly and update it.
    if (!res.ok && res.status !== 429 && !timesheetId && /already exists/i.test(xeroErrorText(res.body))) {
      decision = decideExistingTimesheet(await x.timesheetsFor(xe.id), span, ourHours)
      if (decision.action === 'keep') return { period, result: keptResult(emp, decision, ourHours, unmapped) }
      if (decision.action === 'update') {
        timesheetId = decision.timesheetId
        res = await send()
        if (jobReason) return { period, result: { employee: emp.name, ok: false, reason: jobReason, status: res.status, code: 'jobs' } }
      }
    }
    if (res.status === 429) return { wait: res.retryAfter ?? 5 }
    return {
      period,
      result: {
        employee: emp.name,
        ok: res.ok,
        action: res.ok ? (timesheetId ? 'updated' : 'created') : undefined,
        note: res.ok ? `${ourHours} h as a draft, ${xeroFrom} – ${xeroTo}` : undefined,
        status: res.status,
        unmapped: un,
        jobs: res.ok ? jobs : undefined,
        error: res.ok ? undefined : xeroErrorText(res.body),
      },
    }
  }

  const fileLeave = async (l: PushLeave): Promise<Outcome<LeaveResult>> => {
    const xe = findXero(l.name, l.email)
    if (!xe) return { result: { employee: l.name, ok: false, reason: 'No matching Xero employee.' } }
    const leaveTypeId = matchLeaveTypeId(l.leaveType, leaveTypes)
    if (!leaveTypeId) return { result: { employee: l.name, ok: false, reason: `No Xero leave type for "${l.leaveType}".` } }
    const row = { employee: l.name, leaveType: l.leaveType, dates: leaveDates(l) }
    // Already filed by an earlier push → do not file it twice.
    const filed = await x.leaveApplications(xe.id)
    if (filed.some((f) => f.leaveTypeId === leaveTypeId && f.startDate === l.startDate && f.endDate === l.endDate)) {
      return { result: { ...row, ok: true, action: 'already in Xero' } }
    }
    if (dryRun) return { result: { ...row, ok: true, action: 'would be filed' } }
    const res = await x.postLeave({ employeeId: xe.id, leaveTypeId, title: LEAVE_TITLES[l.leaveType] ?? 'Leave', startDate: l.startDate, endDate: l.endDate })
    if (res.status === 429) return { wait: res.retryAfter ?? 5 }
    return { result: { ...row, ok: res.ok, error: res.ok ? undefined : xeroErrorText(res.body) } }
  }

  /** A rate limit is a pause when the caller can come back, a failed row when it cannot. One Xero error fails one row. */
  const guarded = async <R extends { employee: string; ok: boolean; error?: string }>(
    name: string, work: () => Promise<Outcome<R>>,
  ): Promise<Outcome<R>> => {
    let out: Outcome<R>
    try {
      out = await work()
    } catch (e) {
      if (isXeroRateLimit(e)) out = { wait: e.retryAfter }
      else return { result: { employee: name, ok: false, error: e instanceof Error ? e.message : 'Unexpected error while talking to Xero.' } as R }
    }
    if ('wait' in out) {
      if (out.wait > MAX_WAIT_SECONDS) return { result: { employee: name, ok: false, error: limitText(out.wait) } as R }
      if (!input.resumable) return { result: { employee: name, ok: false, error: RATE_LIMITED } as R }
    }
    return out
  }

  let worked = false
  let waitSeconds: number | undefined

  // ── Timesheets, a few at a time ────────────────────────────────────────────
  const queue: { emp: PushEmployee; xe: XeroEmployee }[] = []
  for (const emp of toSend) {
    const xe = findXero(emp.name, emp.email)
    if (xe) { queue.push({ emp, xe }); continue }
    state.results.push({ employee: emp.name, ok: false, reason: `Not in ${input.entityName}'s Xero payroll — add them in Xero with the same name or email, or untick "Paid through Xero payroll" on their profile if they are paid another way.` })
    state.done.push(emp.profileId)
  }
  let rest = queue
  while (rest.length > 0) {
    if (worked && now() >= input.deadline) return { state, finished: false }
    // A group never holds two profiles of the same Xero employee: sent at the
    // same moment, both would try to create that person's timesheet.
    const group: typeof queue = []
    const later: typeof queue = []
    for (const item of rest) {
      if (group.length < concurrency && !group.some((g) => g.xe.id === item.xe.id)) group.push(item)
      else later.push(item)
    }
    rest = later
    const outs = await Promise.all(group.map(({ emp, xe }) => guarded(emp.name, () => sendOne(emp, xe))))
    worked = true
    outs.forEach((o, k) => {
      if ('wait' in o) { waitSeconds = Math.max(waitSeconds ?? 0, o.wait); return }
      state.results.push(o.result)
      state.done.push(group[k].emp.profileId)
      if (o.period) { state.xeroFrom = o.period.from; state.xeroTo = o.period.to }
    })
    if (waitSeconds !== undefined) return { state, finished: false, waitSeconds }
  }

  // ── Approved leave overlapping the period ──────────────────────────────────
  for (let i = 0; i < pendingLeave.length; i += concurrency) {
    if (worked && now() >= input.deadline) return { state, finished: false }
    const group = pendingLeave.slice(i, i + concurrency)
    const outs = await Promise.all(group.map((l) => guarded(l.name, () => fileLeave(l))))
    worked = true
    outs.forEach((o, k) => {
      if ('wait' in o) { waitSeconds = Math.max(waitSeconds ?? 0, o.wait); return }
      state.leaveResults.push(o.result)
      state.leaveDone.push(group[k].key)
    })
    if (waitSeconds !== undefined) return { state, finished: false, waitSeconds }
  }

  return { state, finished: true }
}

// ── Outcome ──────────────────────────────────────────────────────────────────

export interface PushSummary {
  /** What to record on the pay run. 'dry' = a dry run, record nothing. */
  outcome: 'dry' | 'success' | 'partial' | 'failed'
  /** The sentence stored on the run (xero_sync_note) and sent in the admin alert. */
  runNote: string
  /** The sentence shown at the top of the result dialog. */
  note: string
  pushed: number
  total: number
  leavePushed: number
  leaveTotal: number
  results: PushResult[]
  leaveResults: LeaveResult[]
}

/** True when at least one timesheet was created or updated in Xero by this push. */
export function anythingSent(state: PushState): boolean {
  return state.results.some((r) => r.ok && (r.action === 'created' || r.action === 'updated'))
}

/** Turn a finished state into what the run records and what the dialog shows. */
export function summarisePush(state: PushState, dryRun: boolean): PushSummary {
  const results = [...state.results].sort((a, b) => a.employee.localeCompare(b.employee))
  const leaveResults = [...state.leaveResults].sort((a, b) => a.employee.localeCompare(b.employee))
  const pushed = results.filter((r) => r.ok).length
  const leavePushed = leaveResults.filter((r) => r.ok).length
  const failed = results.filter((r) => !r.ok).map((r) => `${r.employee}: ${r.reason ?? (typeof r.error === 'string' ? r.error : 'error')}`)
  const sent = results.filter((r) => r.ok && (r.action === 'created' || r.action === 'updated')).length
  // Plain-English summary stored on the run: what happened to whom.
  const countBy = (a: string) => results.filter((r) => r.ok && r.action === a).length
  const paidWithDifference = results.filter((r) => r.action === 'paid' && r.warning).length
  const parts = [
    countBy('created') && `${countBy('created')} sent`,
    countBy('updated') && `${countBy('updated')} updated`,
    countBy('approved') && `${countBy('approved')} already approved in Xero`,
    countBy('paid') && `${countBy('paid')} already paid in Xero${paidWithDifference ? ` (${paidWithDifference} with different hours — see the push result)` : ''}`,
    countBy('skipped') && `${countBy('skipped')} not paid through Xero`,
  ].filter(Boolean) as string[]
  const summary = parts.length ? parts.join(', ') : 'nothing to send'
  const allThrough = results.length > 0 && pushed === results.length

  let outcome: PushSummary['outcome']
  let runNote: string
  if (dryRun) {
    outcome = 'dry'
    runNote = ''
  } else if (allThrough) {
    // Every employee went through → the run becomes "exported".
    outcome = 'success'
    runNote = `${pushed} of ${results.length} employees: ${summary}.`
  } else if (pushed > 0) {
    // Some went through and some did not: the run keeps its draft status.
    outcome = 'partial'
    runNote = `${failed.length} of ${results.length} employees failed — ${failed.join('; ')}. Went through: ${summary}.`
  } else {
    outcome = 'failed'
    runNote = results.length === 0 ? 'No employees with approved hours to push.' : `${failed.length} of ${results.length} employees failed — ${failed.join('; ')}`
  }

  const note = dryRun
    ? 'Dry run — nothing was sent to Xero. This is what a push would do.'
    : allThrough
      ? (sent > 0
          ? 'Done. New or updated timesheets are drafts in Xero — review and approve them there, then run payroll. Timesheets already approved or paid in Xero were left as they are.'
          : 'Done. Every timesheet for this period was already approved or paid in Xero, so nothing needed sending.')
      : `${failed.length} of ${results.length} employees could not be pushed — see the reasons below, fix them, then push again (what already went through is kept, not duplicated).`

  return { outcome, runNote, note, pushed, total: results.length, leavePushed, leaveTotal: leaveResults.length, results, leaveResults }
}
