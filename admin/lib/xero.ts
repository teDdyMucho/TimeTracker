export const XERO_AUTH_URL  = 'https://login.xero.com/identity/connect/authorize'
export const XERO_TOKEN_URL = 'https://identity.xero.com/connect/token'
export const XERO_CONN_URL  = 'https://api.xero.com/connections'

/**
 * A Xero Custom Connection is bound to ONE organisation, so each company that
 * pushes to Xero needs its own Xero app. Apps are read from env:
 *   XERO_CLIENT_ID / XERO_CLIENT_SECRET                 → the default app (Build One)
 *   XERO_CLIENT_ID_<NAME> / XERO_CLIENT_SECRET_<NAME>   → any further app, e.g. _ARKO
 */
export interface XeroApp { key: string; clientId: string; clientSecret: string }

export function xeroApps(env: Record<string, string | undefined> = process.env): XeroApp[] {
  const apps: XeroApp[] = []
  for (const [k, v] of Object.entries(env)) {
    const m = k.match(/^XERO_CLIENT_ID(?:_([A-Z0-9_]+))?$/)
    if (!m || !v) continue
    const suffix = m[1] ? `_${m[1]}` : ''
    const secret = env[`XERO_CLIENT_SECRET${suffix}`]
    if (secret) apps.push({ key: m[1] ?? 'DEFAULT', clientId: v.trim(), clientSecret: secret.trim() })
  }
  return apps
}

export function xeroBasicAuth(app: XeroApp = xeroApps()[0]): string {
  return Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')
}

interface XeroTokenResponse {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type: string
  scope: string
}

/**
 * Custom Connection token (machine-to-machine, client_credentials grant).
 * The app is a Xero *Custom Connection*, so there is no user login / redirect:
 * once an admin (Robbie) has authorised it once in Xero, the app fetches a
 * fresh access token on demand with its client id + secret. No refresh token.
 */
export async function getCustomConnectionToken(app: XeroApp = xeroApps()[0]): Promise<XeroTokenResponse> {
  if (!app) throw new Error('No Xero app configured (set XERO_CLIENT_ID / XERO_CLIENT_SECRET).')
  // For a Xero Custom Connection the granted scopes are fixed at authorisation
  // time and come back with the token automatically. Passing an explicit `scope`
  // param makes Xero reject it ("invalid_scope") unless it matches exactly — so
  // we deliberately do NOT send one.
  const res = await fetch(XERO_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${xeroBasicAuth(app)}`,
    },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
    }),
  })
  if (!res.ok) throw new Error(`Xero token request failed (${res.status}): ${await res.text()}`)
  return res.json()
}

/**
 * Xero answered 429. Each organisation allows 60 calls a minute; `retryAfter`
 * is how many seconds Xero says to wait.
 */
export class XeroRateLimitError extends Error {
  retryAfter: number
  constructor(retryAfter: number) {
    super(`Xero is limiting requests for this organisation — try again in ${retryAfter > 120 ? `about ${Math.ceil(retryAfter / 60)} minutes` : `${retryAfter} seconds`}.`)
    this.name = 'XeroRateLimitError'
    this.retryAfter = retryAfter
  }
}

/** A read Xero answered with an error. `status` is the HTTP status. */
export class XeroHttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'XeroHttpError'
    this.status = status
  }
}

/**
 * True when Xero refused a read because the connection is not allowed to make
 * it (401 / 403: the scope was not granted). That is a fact about the
 * connection, not a fault to retry — unlike a 5xx or a timeout.
 */
export function isXeroScopeError(e: unknown): boolean {
  return e instanceof Error && e.name === 'XeroHttpError' && [401, 403].includes((e as XeroHttpError).status)
}

/** True for a XeroRateLimitError, whichever copy of this module threw it. */
export function isXeroRateLimit(e: unknown): e is XeroRateLimitError {
  return e instanceof Error && e.name === 'XeroRateLimitError' && typeof (e as XeroRateLimitError).retryAfter === 'number'
}

/**
 * No single Xero call may hang a request: the host (Netlify) ends a request
 * that runs too long, and the browser then sees a bare 502.
 */
export const XERO_TIMEOUT_MS = 8000

/**
 * Seconds Xero asks us to wait after a 429 (Retry-After header). A few seconds
 * to a minute for the per-minute and concurrency limits; it can be hours for
 * the daily limit, which the push reports instead of waiting out.
 */
export function retryAfterSeconds(res: { headers: { get(name: string): string | null } }): number {
  const n = parseInt(res.headers.get('retry-after') ?? '', 10)
  return Math.min(86_400, Math.max(1, Number.isFinite(n) ? n : 5))
}

/** fetch() with the timeout above; a timeout reads as a sentence, not "The operation was aborted". */
async function xeroFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(XERO_TIMEOUT_MS) })
    // A token Xero no longer accepts must not be reused from the cache below.
    if (res.status === 401) tokenCache.clear()
    return res
  } catch (e) {
    if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error(`Xero did not answer within ${XERO_TIMEOUT_MS / 1000} seconds (${init.method ?? 'GET'} ${url.replace(/\?.*$/, '')}).`)
    }
    throw e
  }
}

/** GET a Xero API endpoint with a valid token for the given tenant. */
export async function xeroApiGet(url: string, token: string, tenantId: string): Promise<any> {
  const res = await xeroFetch(url, {
    headers: { Authorization: `Bearer ${token}`, 'Xero-tenant-id': tenantId, Accept: 'application/json' },
  })
  if (res.status === 429) throw new XeroRateLimitError(retryAfterSeconds(res))
  if (!res.ok) throw new XeroHttpError(res.status, `Xero GET ${url} failed (${res.status}): ${(await res.text()).slice(0, 200)}`)
  return res.json()
}

export interface XeroEmployee {
  id: string
  name: string
  email: string | null
  status: string | null
  payrollCalendarId: string | null   // which pay calendar this employee is on
}
export interface XeroEarningsRate { id: string; name: string; earningsType: string | null; rateType: string | null }

/** Read the payroll employees for a tenant (payroll.employees.read). */
export async function fetchXeroEmployees(token: string, tenantId: string): Promise<XeroEmployee[]> {
  const body = await xeroApiGet('https://api.xero.com/payroll.xro/1.0/Employees', token, tenantId)
  return (body?.Employees ?? []).map((e: any) => ({
    id: e.EmployeeID,
    name: `${e.FirstName ?? ''} ${e.LastName ?? ''}`.trim(),
    email: e.Email ?? null,
    status: e.Status ?? null,
    // The list endpoint may omit PayrollCalendarID; callers can fall back to the
    // single active calendar. Present on the detail endpoint if needed.
    payrollCalendarId: e.PayrollCalendarID ?? null,
  }))
}

/** Read one employee's full record (includes PayrollCalendarID). */
export async function fetchXeroEmployeeCalendarId(token: string, tenantId: string, employeeId: string): Promise<string | null> {
  try {
    const body = await xeroApiGet(`https://api.xero.com/payroll.xro/1.0/Employees/${employeeId}`, token, tenantId)
    return body?.Employees?.[0]?.PayrollCalendarID ?? null
  } catch (e) {
    // Only "not allowed to read it" means "no calendar known". A rate limit, a
    // 5xx or a timeout must not: the timesheet would go out for the wrong period.
    if (isXeroScopeError(e)) return null
    throw e
  }
}

/** Read the payroll earnings rates for a tenant (payroll.settings.read). */
export async function fetchXeroEarningsRates(token: string, tenantId: string): Promise<XeroEarningsRate[]> {
  const body = await xeroApiGet('https://api.xero.com/payroll.xro/1.0/PayItems', token, tenantId)
  return (body?.PayItems?.EarningsRates ?? []).map((r: any) => ({
    id: r.EarningsRateID,
    name: r.Name,
    earningsType: r.EarningsType ?? null,
    rateType: r.RateType ?? null,
  }))
}

export interface XeroLeaveType { id: string; name: string; isPaidLeave: boolean; categoryCode: string | null }

/** Earnings rates and leave types in one request (both live on PayItems). */
export async function fetchXeroPayItems(token: string, tenantId: string): Promise<{ rates: XeroEarningsRate[]; leaveTypes: XeroLeaveType[] }> {
  const body = await xeroApiGet('https://api.xero.com/payroll.xro/1.0/PayItems', token, tenantId)
  return {
    rates: (body?.PayItems?.EarningsRates ?? []).map((r: any) => ({
      id: r.EarningsRateID, name: r.Name, earningsType: r.EarningsType ?? null, rateType: r.RateType ?? null,
    })),
    leaveTypes: (body?.PayItems?.LeaveTypes ?? []).map((l: any) => ({
      id: l.LeaveTypeID, name: l.Name, isPaidLeave: l.IsPaidLeave !== false, categoryCode: l.LeaveCategoryCode ?? null,
    })),
  }
}

/** Read the org's leave types (payroll.settings.read), for mapping leave. */
export async function fetchXeroLeaveTypes(token: string, tenantId: string): Promise<XeroLeaveType[]> {
  const body = await xeroApiGet('https://api.xero.com/payroll.xro/1.0/PayItems', token, tenantId)
  return (body?.PayItems?.LeaveTypes ?? []).map((l: any) => ({
    id: l.LeaveTypeID,
    name: l.Name,
    isPaidLeave: l.IsPaidLeave !== false,
    categoryCode: l.LeaveCategoryCode ?? null,
  }))
}

/**
 * Match a Timevera leave type (annual/sick/personal/unpaid) to a Xero LeaveType.
 * Prefers the STP Phase 2 category code, falls back to name + paid/unpaid flag.
 */
export function matchLeaveTypeId(leaveType: string, types: XeroLeaveType[]): string | null {
  const byCode = (code: string) => types.find((t) => t.categoryCode === code)
  const byName = (hint: string) => types.find((t) => t.name.toLowerCase().includes(hint))
  switch (leaveType) {
    case 'annual':   return (byCode('ANNUALLEAVE') ?? byName('annual'))?.id ?? null
    case 'sick':
    case 'personal': return (byCode('PERSONALSICKCARERSLEAVE') ?? byName('personal') ?? byName('sick') ?? byName('carer'))?.id ?? null
    case 'unpaid':   return (types.find((t) => !t.isPaidLeave && t.name.toLowerCase().includes('unpaid')) ?? byName('unpaid'))?.id ?? null
    default:         return null
  }
}

/** What a POST to Xero came back with. `retryAfter` (seconds) is set on a 429. */
export interface XeroPostResult { ok: boolean; status: number; body: any; retryAfter?: number }

/** POST a leave application to Xero (payroll.employees write scope). */
export async function postXeroLeave(
  token: string,
  tenantId: string,
  input: { employeeId: string; leaveTypeId: string; title: string; startDate: string; endDate: string },
): Promise<XeroPostResult> {
  const payload = [
    {
      EmployeeID: input.employeeId,
      LeaveTypeID: input.leaveTypeId,
      Title: input.title,
      StartDate: input.startDate,
      EndDate: input.endDate,
    },
  ]
  const res = await xeroFetch('https://api.xero.com/payroll.xro/1.0/LeaveApplications', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Xero-tenant-id': tenantId,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* keep text */ }
  return { ok: res.ok, status: res.status, body, retryAfter: res.status === 429 ? retryAfterSeconds(res) : undefined }
}

export interface XeroTrackingOption { id: string; name: string }
export interface XeroTimesheetTracking {
  categoryId: string | null             // payroll's timesheet tracking category (null = payroll names none)
  options: XeroTrackingOption[]          // that category's active options
  required: boolean                      // payroll Settings names a timesheet category → every line carries a job
  fallbackOptions: XeroTrackingOption[]  // first active Accounting category's options, used only if Xero asks for a job
  /** Name of the category the jobs come from ("Job", "Location"), for the Project jobs page. */
  categoryName?: string | null
}

const activeOptions = (cat: any): XeroTrackingOption[] =>
  (cat?.Options ?? [])
    .filter((o: any) => o.Status === 'ACTIVE')
    .map((o: any) => ({ id: o.TrackingOptionID, name: o.Name }))

/**
 * Find out which tracking category ("Job") payroll timesheets use, and its options.
 *
 * Payroll `Settings.TrackingCategories.TimesheetCategories` is the source of truth
 * when it names a category: lines carry options of THAT category. Picking an
 * arbitrary Accounting category instead made ARKO's push fail with "Tracking
 * Option … does not exist".
 *
 * It is not always set, though: an org can name no category there yet reject
 * lines without a job ("TrackingItemID is required for each timesheet line")
 * because employees' pay templates carry one (Build One, Oct 2026). For that
 * case the first active Accounting category's options are returned as
 * `fallbackOptions`, which the push uses only when Xero asks for a job.
 *
 * WHICH option a line gets is decided per project (lib/xero-jobs.ts), never
 * here: attaching the first option to every line put all hours on one job.
 */
export async function fetchTimesheetTracking(token: string, tenantId: string): Promise<XeroTimesheetTracking> {
  // A missing scope (401 / 403) means "nothing to offer". Anything else — a
  // rate limit, a 5xx, a timeout — must stop the push instead, or timesheets
  // would go out without the job tracking this organisation uses.
  const orNull = (e: unknown) => { if (isXeroScopeError(e)) return null; throw e }
  const [s, acct] = await Promise.all([
    xeroApiGet('https://api.xero.com/payroll.xro/1.0/Settings', token, tenantId).catch(orNull),          // payroll.settings.read
    xeroApiGet('https://api.xero.com/api.xro/2.0/TrackingCategories', token, tenantId).catch(orNull),    // accounting.settings.read
  ])
  const payrollCategoryId: string | null = s?.Settings?.TrackingCategories?.TimesheetCategories?.TrackingCategoryID ?? null
  const categories: any[] = (acct?.TrackingCategories ?? []).filter((c: any) => c.Status === 'ACTIVE')

  const fallbackOptions = activeOptions(categories[0])
  const payrollCat = payrollCategoryId ? categories.find((c) => c.TrackingCategoryID === payrollCategoryId) : null
  if (payrollCat) {
    return { categoryId: payrollCategoryId, options: activeOptions(payrollCat), required: true, fallbackOptions, categoryName: payrollCat.Name ?? null }
  }
  return { categoryId: null, options: [], required: false, fallbackOptions, categoryName: categories[0]?.Name ?? null }
}

export interface XeroPayCalendar {
  id: string
  name: string
  type: string          // e.g. "FORTNIGHTLY", "WEEKLY", "MONTHLY"
  startDate: string     // ISO date of a period start (anchor)
}

const DAY_MS = 86_400_000
function periodLengthDays(type: string): number | null {
  switch (type) {
    case 'WEEKLY': return 7
    case 'FORTNIGHTLY': return 14
    default: return null   // monthly/quarterly handled separately (not aligned here)
  }
}

/** Align a date range to ONE known calendar's fixed-length period. */
export function alignToOneCalendar(
  from: string,
  to: string,
  cal: XeroPayCalendar,
): { from: string; to: string } | null {
  const len = periodLengthDays(cal.type)
  if (!len) return null
  const anchor = new Date(cal.startDate + 'T00:00:00Z').getTime()
  const fromMs = new Date(from + 'T00:00:00Z').getTime()
  const periodsBefore = Math.floor((fromMs - anchor) / (len * DAY_MS))
  const startMs = anchor + periodsBefore * len * DAY_MS
  const endMs = startMs + (len - 1) * DAY_MS
  return { from: new Date(startMs).toISOString().slice(0, 10), to: new Date(endMs).toISOString().slice(0, 10) }
}

/** Parse a Xero "/Date(1234567890000+0000)/" string to an ISO date (YYYY-MM-DD). */
export function parseXeroDate(s: string | null | undefined): string | null {
  if (!s) return null
  const m = s.match(/\/Date\((\d+)/)
  if (!m) return null
  return new Date(parseInt(m[1], 10)).toISOString().slice(0, 10)
}

/** Read the org's pay calendars (payroll.settings.read) — used to align periods. */
export async function fetchXeroPayCalendars(token: string, tenantId: string): Promise<XeroPayCalendar[]> {
  const body = await xeroApiGet('https://api.xero.com/payroll.xro/1.0/PayrollCalendars', token, tenantId)
  return (body?.PayrollCalendars ?? []).map((c: any) => ({
    id: c.PayrollCalendarID,
    name: c.Name,
    type: c.CalendarType,
    startDate: parseXeroDate(c.StartDate) ?? '',
  })).filter((c: XeroPayCalendar) => c.startDate)
}

/**
 * Snap a payroll period to the Xero pay calendar it best matches, so Xero
 * accepts the timesheet. Xero rejects a timesheet ("validation exception" /
 * "Provided period doesn't correspond with a pay period") unless its dates line
 * up exactly with one of the org's pay-calendar periods.
 *
 * We take the calendar whose fixed-length period (weekly/fortnightly) contains
 * the given `from` date and return that period's exact start/end. If no
 * fixed-length calendar matches, we return the original dates unchanged.
 */
export function alignPeriodToCalendar(
  from: string,
  to: string,
  calendars: XeroPayCalendar[],
): { from: string; to: string; calendar: XeroPayCalendar | null } {
  const fromMs = new Date(from + 'T00:00:00Z').getTime()
  let best: { from: string; to: string; calendar: XeroPayCalendar; overlap: number } | null = null

  for (const cal of calendars) {
    const len = periodLengthDays(cal.type)
    if (!len) continue
    const anchor = new Date(cal.startDate + 'T00:00:00Z').getTime()
    // Find the period start on/just before `from`.
    const periodsBefore = Math.floor((fromMs - anchor) / (len * DAY_MS))
    const startMs = anchor + periodsBefore * len * DAY_MS
    const endMs = startMs + (len - 1) * DAY_MS
    const pStart = new Date(startMs).toISOString().slice(0, 10)
    const pEnd = new Date(endMs).toISOString().slice(0, 10)
    // Prefer the calendar whose period overlaps the requested [from,to] the most.
    const toMs = new Date(to + 'T00:00:00Z').getTime()
    const overlap = Math.min(endMs, toMs) - Math.max(startMs, fromMs)
    if (!best || overlap > best.overlap) best = { from: pStart, to: pEnd, calendar: cal, overlap }
  }

  if (!best) return { from, to, calendar: null }
  return { from: best.from, to: best.to, calendar: best.calendar }
}

/** Match a Timevera project name to a Xero tracking option ("Job") by name. */
export function matchTrackingOptionId(projectName: string, options: XeroTrackingOption[]): string | null {
  if (options.length === 0) return null
  const n = projectName.trim().toLowerCase()
  const exact = options.find((o) => o.name.trim().toLowerCase() === n)
  if (exact) return exact.id
  const partial = options.find((o) => o.name.toLowerCase().includes(n) || n.includes(o.name.toLowerCase()))
  return partial?.id ?? null
}

/**
 * Match a Timevera pay band to a Xero earnings rate by name (rate names differ
 * per org). Returns the EarningsRateID or null if no reasonable match is found.
 * Keys are the Timevera PayBand labels; each has candidate substrings to look
 * for (case-insensitive) in the Xero rate names.
 */
const BAND_RATE_HINTS: Record<string, string[]> = {
  regular: ['ordinary'],
  overtime_t1: ['overtime first', 'overtime 1.5', 'overtime x1.5', 'overtime first 2'],
  overtime_t2: ['overtime after', 'overtime 2.0', 'overtime x2', 'double'],
  saturday: ['saturday'],
  sunday: ['sunday'],
  public_holiday: ['public holiday'],
}

export function matchEarningsRateId(band: string, rates: XeroEarningsRate[]): string | null {
  const hints = BAND_RATE_HINTS[band] ?? []
  for (const hint of hints) {
    const found = rates.find((r) => r.name.toLowerCase().includes(hint))
    if (found) return found.id
  }
  return null
}

/**
 * POST a DRAFT timesheet to Xero (payroll.timesheets scope).
 * It appears in Xero as a draft for the client to review & approve; once THEY
 * approve it there, Xero auto-populates the matching pay run's payslips.
 */
export interface XeroTimesheetLine { earningsRateId: string; numberOfUnits: number[]; trackingItemId?: string | null }
export async function postXeroTimesheet(
  token: string,
  tenantId: string,
  input: { employeeId: string; startDate: string; endDate: string; lines: XeroTimesheetLine[]; timesheetId?: string | null },
): Promise<XeroPostResult> {
  // Xero AU Timesheets expects a JSON ARRAY at the top level, not an object.
  const payload = [
    {
      // With a TimesheetID Xero UPDATES that timesheet (replacing its lines)
      // instead of creating a second one — a re-push after a partial failure
      // used to fail with "This timesheet already exists".
      ...(input.timesheetId ? { TimesheetID: input.timesheetId } : {}),
      EmployeeID: input.employeeId,
      StartDate: input.startDate,
      EndDate: input.endDate,
      // DRAFT so the client reviews & approves the timesheet in Xero before it
      // flows into a pay run (they explicitly wanted the approval step in Xero).
      Status: 'DRAFT',
      TimesheetLines: input.lines.map((l) => ({
        EarningsRateID: l.earningsRateId,
        NumberOfUnits: l.numberOfUnits,
        // Only include TrackingItemID when the org's payroll requires job tracking.
        ...(l.trackingItemId ? { TrackingItemID: l.trackingItemId } : {}),
      })),
    },
  ]
  const res = await xeroFetch('https://api.xero.com/payroll.xro/1.0/Timesheets', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Xero-tenant-id': tenantId,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  let body: any = text
  try { body = JSON.parse(text) } catch { /* keep text */ }
  return { ok: res.ok, status: res.status, body, retryAfter: res.status === 429 ? retryAfterSeconds(res) : undefined }
}

export interface XeroExistingTimesheet {
  id: string
  employeeId: string
  startDate: string
  endDate: string
  /** DRAFT | REQUESTED | REJECTED | APPROVED | PROCESSED */
  status: string
  hours: number
}

/**
 * Timesheets already in Xero for one employee (any period). Used to make the
 * push idempotent: a re-push updates the existing draft instead of creating a
 * duplicate, and an already-approved or already-paid timesheet is left alone.
 */
export async function fetchXeroTimesheets(token: string, tenantId: string, employeeId: string): Promise<XeroExistingTimesheet[]> {
  const out: XeroExistingTimesheet[] = []
  const pageOf = async (page: number, filtered: boolean) => {
    const where = filtered ? `&where=${encodeURIComponent(`EmployeeID==Guid("${employeeId}")`)}` : ''
    const body = await xeroApiGet(`https://api.xero.com/payroll.xro/1.0/Timesheets?page=${page}${where}`, token, tenantId)
    return (body?.Timesheets ?? []) as any[]
  }
  // Filter server-side when Xero accepts it; otherwise page through everything
  // and keep this employee's rows (same result, a few more requests).
  let filtered = true
  for (let page = 1; page <= 20; page++) {
    let rows: any[]
    try {
      rows = await pageOf(page, filtered)
    } catch (e) {
      // A rate limit is not "Xero refuses the filter": paging through
      // everything instead would only make it worse.
      if (isXeroRateLimit(e) || !filtered || page > 1) throw e
      filtered = false
      rows = await pageOf(page, false)
    }
    for (const t of rows) {
      if (t.EmployeeID !== employeeId) continue
      out.push(toExistingTimesheet(t))
    }
    if (rows.length < 100) break
  }
  return out
}

const toExistingTimesheet = (t: any): XeroExistingTimesheet => ({
  id: t.TimesheetID,
  employeeId: t.EmployeeID,
  startDate: parseXeroDate(t.StartDate) ?? '',
  endDate: parseXeroDate(t.EndDate) ?? '',
  status: String(t.Status ?? '').toUpperCase(),
  hours: Number(t.Hours ?? 0),
})

/**
 * Every timesheet in the organisation that starts on or after `since`
 * (YYYY-MM-DD), for all employees: one request per 100 rows. The push used to
 * ask Xero once per employee instead, which cost a round trip (about half a
 * second) for each person on the run.
 */
export async function fetchXeroTimesheetsSince(token: string, tenantId: string, since: string): Promise<XeroExistingTimesheet[]> {
  const [y, m, d] = since.split('-')
  const where = encodeURIComponent(`StartDate >= DateTime(${y}, ${m}, ${d})`)
  const out: XeroExistingTimesheet[] = []
  for (let page = 1; page <= 20; page++) {
    const body = await xeroApiGet(`https://api.xero.com/payroll.xro/1.0/Timesheets?page=${page}&where=${where}`, token, tenantId)
    const rows = (body?.Timesheets ?? []) as any[]
    for (const t of rows) out.push(toExistingTimesheet(t))
    if (rows.length < 100) break
  }
  return out
}

export type ExistingTimesheetDecision =
  | { action: 'create' }
  | { action: 'update'; timesheetId: string }
  | { action: 'keep'; timesheetId: string; status: string; xeroHours: number; mismatch: boolean }

/**
 * What to do when Xero may already hold a timesheet for this employee and
 * period. Drafts (and requested / rejected ones) are updated in place;
 * approved or processed (paid) ones are never touched — they count as done
 * when the hours agree, and are reported as a mismatch otherwise.
 */
export function decideExistingTimesheet(
  existing: XeroExistingTimesheet[],
  period: { startDate: string; endDate: string },
  ourHours: number,
): ExistingTimesheetDecision {
  const hit = existing.find((t) => t.startDate === period.startDate && t.endDate === period.endDate)
  if (!hit) return { action: 'create' }
  if (hit.status === 'APPROVED' || hit.status === 'PROCESSED') {
    return { action: 'keep', timesheetId: hit.id, status: hit.status, xeroHours: hit.hours, mismatch: Math.abs(hit.hours - ourHours) > 0.011 }
  }
  return { action: 'update', timesheetId: hit.id }
}

/**
 * Leave applications already in Xero for one employee, so a re-push does not
 * file the same leave twice.
 */
export async function fetchXeroLeaveApplications(token: string, tenantId: string, employeeId: string): Promise<{ id: string; leaveTypeId: string; startDate: string; endDate: string }[]> {
  const url = `https://api.xero.com/payroll.xro/1.0/LeaveApplications?where=${encodeURIComponent(`EmployeeID==Guid("${employeeId}")`)}`
  const body = await xeroApiGet(url, token, tenantId)
  return ((body?.LeaveApplications ?? []) as any[]).map((l) => ({
    id: l.LeaveApplicationID,
    leaveTypeId: l.LeaveTypeID,
    startDate: parseXeroDate(l.StartDate) ?? '',
    endDate: parseXeroDate(l.EndDate) ?? '',
  }))
}

/** Get the list of orgs (tenants) this token can access. */
export async function fetchXeroConnections(accessToken: string) {
  const res = await fetch(XERO_CONN_URL, {
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
  })
  if (!res.ok) throw new Error(`Xero connections failed (${res.status}): ${await res.text()}`)
  return res.json() as Promise<Array<{ id: string; tenantId: string; tenantType: string; tenantName: string }>>
}

export interface XeroOrgConnection { app: XeroApp; tenantId: string; tenantName: string; token: string }

/** Every organisation authorised on any configured Xero app, with a fresh token for it. */
export async function listXeroConnections(apps: XeroApp[] = xeroApps()): Promise<XeroOrgConnection[]> {
  // All apps at once: each costs a token request plus a connections request.
  const perApp = await Promise.all(apps.map(async (app): Promise<XeroOrgConnection[]> => {
    try {
      const { access_token } = await getCustomConnectionToken(app)
      const conns = await fetchXeroConnections(access_token)
      return conns.map((c) => ({ app, tenantId: c.tenantId, tenantName: c.tenantName, token: access_token }))
    } catch (e) {
      console.warn(`[xero] app ${app.key} unavailable:`, e instanceof Error ? e.message : e)
      return []
    }
  }))
  return perApp.flat()
}

/**
 * Tokens last about 30 minutes. Keeping one for 10 lets the short requests of
 * one push (see lib/xero-push.ts) skip the token round trips. Cleared on a 401.
 */
const TOKEN_CACHE_MS = 10 * 60_000
const tokenCache = new Map<string, { token: string; until: number }>()

/**
 * A valid access token for the given organisation, from whichever Xero app is
 * authorised on it. Tokens last ~30 min; one is reused for up to 10.
 */
export async function getValidXeroToken(tenantId: string): Promise<string> {
  const cached = tokenCache.get(tenantId)
  if (cached && cached.until > Date.now()) return cached.token
  const conns = await listXeroConnections()
  // First app wins when two apps are authorised on one organisation, the same one `find` returns below.
  for (const c of [...conns].reverse()) tokenCache.set(c.tenantId, { token: c.token, until: Date.now() + TOKEN_CACHE_MS })
  const hit = conns.find((c) => c.tenantId === tenantId)
  if (hit) return hit.token
  const available = conns.map((c) => c.tenantName).join(', ') || 'none'
  throw new Error(
    `No authorised Xero app is connected to this organisation (tenant ${tenantId}). ` +
    `Organisations currently authorised: ${available}. Re-authorise the app in Xero, then Reconnect this entity.`,
  )
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/**
 * Pick the authorised Xero organisation that belongs to a company, by name
 * ("ARKO Joinery" ↔ "ARKO Joinery Pty Ltd", "Build One" ↔ "Build One Design and
 * Construction"). Refuses to guess: no match or several matches is an error,
 * because linking a company to the wrong org would push its payroll there.
 */
export function matchOrgForEntity(entityName: string, conns: XeroOrgConnection[]): XeroOrgConnection {
  const e = norm(entityName)
  const hits = conns.filter((c) => {
    const t = norm(c.tenantName)
    return t === e || t.startsWith(e + ' ') || e.startsWith(t + ' ')
  })
  const unique = [...new Map(hits.map((h) => [h.tenantId, h])).values()]
  if (unique.length === 1) return unique[0]
  const available = conns.map((c) => c.tenantName).join(', ') || 'none'
  if (unique.length === 0) {
    throw new Error(`No authorised Xero organisation matches "${entityName}". Authorised: ${available}.`)
  }
  throw new Error(`Several Xero organisations match "${entityName}": ${unique.map((u) => u.tenantName).join(', ')}.`)
}
