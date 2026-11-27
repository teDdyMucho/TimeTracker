import ScrollX from '@/components/scroll-x'
import { createAdminClient } from '@/lib/server'
import { Card, PageHeader } from '@/components/ui'
import { CheckCircle2, XCircle } from 'lucide-react'
import AutoRefresh from './auto-refresh'
import PhotoPreview from './photo-preview'
import AttendanceFilter from './attendance-filter'
import AttendanceForm from './attendance-form'
import EditAttendanceButton from './edit-attendance-button'
import ByHandRowView, { type ByHandRow } from './by-hand-row'
import { approveAttendanceAction, rejectAttendanceAction } from './actions'
import { getViewer, NO_ROWS_ID } from '@/lib/viewer'

export const dynamic = 'force-dynamic'

function formatTime(iso: string) {
  return new Date(iso).toLocaleTimeString('en-AU', {
    timeZone: 'Australia/Melbourne', hour: '2-digit', minute: '2-digit', hour12: true,
  })
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-AU', {
    timeZone: 'Australia/Melbourne', day: 'numeric', month: 'short', year: 'numeric',
  })
}

function elapsed(since: string) {
  const ms = Date.now() - new Date(since).getTime()
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

function formatDuration(inAt: string, outAt: string): string {
  const ms = new Date(outAt).getTime() - new Date(inAt).getTime()
  const totalMins = Math.round(ms / 60_000)
  if (totalMins < 60) return `${totalMins} min`
  const h = Math.floor(totalMins / 60)
  const m = totalMins % 60
  return m > 0 ? `${h}h ${m}m` : `${h}h`
}

async function reverseGeocode(lat: number, lng: number): Promise<string | null> {
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json`,
      { headers: { 'User-Agent': 'BuildOne-Admin/1.0' }, next: { revalidate: 86400 } },
    )
    if (!res.ok) return null
    const data = await res.json()
    const a = data.address ?? {}
    const parts = [
      a.house_number && a.road ? `${a.house_number} ${a.road}` : a.road,
      a.suburb ?? a.neighbourhood,
      a.city ?? a.town ?? a.village,
      a.state,
    ].filter(Boolean)
    return parts.length > 0 ? parts.join(', ') : (data.display_name ?? null)
  } catch {
    return null
  }
}

export default async function AttendancePage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string; from?: string; to?: string; employee?: string; entity?: string }>
}) {
  const admin = createAdminClient()
  const viewer = await getViewer()
  const teamIds = viewer.teamIds // null = admin (everyone); [] = supervisor with no team yet
  const isAdmin = viewer.role === 'admin'
  const params = await searchParams
  // "Today" on site (Australia/Melbourne, follows daylight saving) — the server runs in UTC on Netlify, so
  // without a timezone the date could be a day off for Australian users.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' })
  // Date range takes priority when both from & to are set (client request:
  // filter attendance by a selected period + generate a timesheet report).
  const fromDate = params.from ?? ''
  const toDate = params.to ?? ''
  const hasRange = !!(fromDate && toDate)
  // Single-date mode: default to TODAY when no param is given. ?date=all = every day.
  // `selection` is what the filter UI reflects ('all' or a specific date);
  // `date` is the actual SQL filter ('' = no filter).
  const selection = params.date ?? today
  const date = selection === 'all' ? '' : selection
  const employeeId = params.employee ?? ''
  const entityId = params.entity ?? ''

  // Dropdown options for the filters (all employees + entities, alphabetical).
  let empQuery = admin.from('profiles').select('id, name').eq('status', 'active').neq('role', 'admin').order('name')
  if (teamIds) empQuery = empQuery.in('id', teamIds.length ? teamIds : [NO_ROWS_ID])
  const [empRes, entRes, projRes] = await Promise.all([
    empQuery,
    admin.from('business_entities').select('id, name').eq('status', 'active').order('name'),
    admin.from('projects').select('id, name, business_entity_id').eq('status', 'active').order('name'),
  ])
  const employees = (empRes.data ?? []) as { id: string; name: string }[]
  const companies = (entRes.data ?? []) as { id: string; name: string }[]
  const projects = (projRes.data ?? []) as { id: string; name: string; business_entity_id: string }[]

  let query = admin
    .from('clock_sessions')
    .select(`
      id, profile_id, work_date, work_location, clocked_in_at, clocked_out_at,
      clock_in_lat, clock_in_lng, clock_in_address, selfie_url, review_status, auto_closed,
      project_id,
      profiles ( name, email ),
      projects ( name ),
      business_entities ( name )
    `)
    .order('clocked_in_at', { ascending: false })
    .limit(200)

  if (hasRange) {
    query = query.gte('work_date', fromDate).lte('work_date', toDate)
  } else if (date) {
    query = query.eq('work_date', date)
  }
  if (employeeId) query = query.eq('profile_id', employeeId)
  if (entityId) query = query.eq('business_entity_id', entityId)
  if (teamIds) query = query.in('profile_id', teamIds.length ? teamIds : [NO_ROWS_ID])

  const { data: sessions } = await query

  const raw = (sessions ?? []) as any[]

  // Reverse geocode + back-fill missing addresses
  const rows = await Promise.all(
    raw.map(async (s) => {
      if (s.clock_in_address || !s.clock_in_lat || !s.clock_in_lng) return s
      const address = await reverseGeocode(s.clock_in_lat, s.clock_in_lng)
      if (address) {
        await admin.from('clock_sessions').update({ clock_in_address: address }).eq('id', s.id)
      }
      return { ...s, clock_in_address: address }
    }),
  )

  // Active first, then completed by date desc
  const active = rows.filter((r) => !r.clocked_out_at)
  const history = rows.filter((r) => r.clocked_out_at)
  const sorted = [...active, ...history]

  // Hours logged by hand on the phone ("Log hours"): timesheet rows with no
  // clock session. They are attendance too — unpaid until approved — and
  // until 28 Nov 2026 they were not listed anywhere, so nobody could approve
  // or reject them. Same filters as the sessions.
  let byHandQuery = admin
    .from('timesheets')
    .select('id, profile_id, work_date, work_location, hours, status, overtime_status, created_at, profiles!timesheets_profile_id_fkey(name, email), projects(name), business_entities(name)')
    .is('clock_session_id', null)
    .order('work_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(200)
  if (hasRange) byHandQuery = byHandQuery.gte('work_date', fromDate).lte('work_date', toDate)
  else if (date) byHandQuery = byHandQuery.eq('work_date', date)
  if (employeeId) byHandQuery = byHandQuery.eq('profile_id', employeeId)
  if (entityId) byHandQuery = byHandQuery.eq('business_entity_id', entityId)
  if (teamIds) byHandQuery = byHandQuery.in('profile_id', teamIds.length ? teamIds : [NO_ROWS_ID])
  const { data: byHandData } = await byHandQuery
  const byHand = (byHandData ?? []) as unknown as ByHandRow[]
  // The overtime request on a by-hand row, if any.
  const otByHand = new Map<string, { status: string; approver: string | null; decidedAt: string | null }>()
  if (byHand.length) {
    const { data: ots } = await admin.from('overtime_requests').select('timesheet_id, status, supervisor_id, decided_by, decided_at').in('timesheet_id', byHand.map((r) => r.id))
    const who = [...new Set((ots ?? []).flatMap((o: any) => [o.decided_by, o.supervisor_id]).filter(Boolean))]
    const { data: names } = who.length ? await admin.from('profiles').select('id, name').in('id', who) : { data: [] }
    const nm = new Map((names ?? []).map((p: any) => [p.id, p.name as string]))
    for (const o of (ots ?? []) as any[]) {
      const person = o.decided_by ?? o.supervisor_id
      if (!otByHand.has(o.timesheet_id)) otByHand.set(o.timesheet_id, { status: o.status, approver: person ? (nm.get(person) ?? null) : null, decidedAt: o.decided_at })
    }
  }
  // Clock sessions of the same person on the same day, to point out a shift recorded twice.
  const clockedSameDay = (r: ByHandRow) => rows
    .filter((x) => x.profile_id === r.profile_id && x.work_date === r.work_date && x.clocked_out_at)
    .map((x) => `${formatTime(x.clocked_in_at)} – ${formatTime(x.clocked_out_at)}`)
  // One list, newest day first: sessions on the clock first, then everything by day and time.
  type Item = { kind: 'session'; s: any; at: string } | { kind: 'byhand'; r: ByHandRow; at: string }
  const items: Item[] = [
    ...active.map((s): Item => ({ kind: 'session', s, at: '9999' })),
    ...[
      ...history.map((s): Item => ({ kind: 'session', s, at: `${s.work_date}|${s.clocked_in_at}` })),
      ...byHand.map((r): Item => ({ kind: 'byhand', r, at: `${r.work_date}|${r.created_at}` })),
    ].sort((a, b) => b.at.localeCompare(a.at)),
  ]
  const total = sorted.length + byHand.length

  // TV3: the overtime request behind each session — who it went to, who decided, when.
  const otBySession = new Map<string, { status: string; approver: string | null; decidedAt: string | null }>()
  if (sorted.length) {
    const sessionIds = sorted.map((s) => s.id)
    const [{ data: tsLinks }, { data: otDirect }] = await Promise.all([
      admin.from('timesheets').select('id, clock_session_id').in('clock_session_id', sessionIds),
      admin.from('overtime_requests').select('id, status, supervisor_id, decided_by, decided_at, clock_session_id, timesheet_id').in('clock_session_id', sessionIds),
    ])
    const tsIds = (tsLinks ?? []).map((t: any) => t.id)
    const { data: otByTs } = tsIds.length
      ? await admin.from('overtime_requests').select('id, status, supervisor_id, decided_by, decided_at, clock_session_id, timesheet_id').in('timesheet_id', tsIds)
      : { data: [] }
    const tsToSession = new Map((tsLinks ?? []).map((t: any) => [t.id, t.clock_session_id]))
    const all = [...(otDirect ?? []), ...(otByTs ?? [])] as any[]
    const who = [...new Set(all.flatMap((o) => [o.decided_by, o.supervisor_id]).filter(Boolean))]
    const { data: names } = who.length ? await admin.from('profiles').select('id, name').in('id', who) : { data: [] }
    const nm = new Map((names ?? []).map((p: any) => [p.id, p.name as string]))
    for (const o of all) {
      const sid = o.clock_session_id ?? tsToSession.get(o.timesheet_id)
      if (!sid || otBySession.has(sid)) continue
      const person = o.decided_by ?? o.supervisor_id
      otBySession.set(sid, { status: o.status, approver: person ? (nm.get(person) ?? null) : null, decidedAt: o.decided_at })
    }
  }
  const fmtWhen = (iso: string) => new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })
  // TV10: download the timesheets behind the current filter.
  const expFrom = hasRange ? fromDate : date || today
  const expTo = hasRange ? toDate : date || today
  const expQuery = (format: string) => {
    const q = new URLSearchParams({ format, from: selection === 'all' && !hasRange ? new Date(Date.now() - 13 * 86400_000).toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' }) : expFrom, to: expTo })
    if (employeeId) q.set('employee', employeeId)
    if (entityId) q.set('entity', entityId)
    return `/api/timesheets/export?${q}`
  }

  return (
    <div>
      <AutoRefresh intervalSeconds={30} />
      <PageHeader
        title="Attendance"
        subtitle={
          hasRange
            ? `${total} record${total !== 1 ? 's' : ''}${byHand.length ? ` (${byHand.length} logged by hand)` : ''} · ${formatDate(fromDate)} – ${formatDate(toDate)}`
            : selection === 'all'
            ? `${active.length} currently on the clock · auto-refreshes every 30s`
            : `${total} record${total !== 1 ? 's' : ''}${byHand.length ? ` (${byHand.length} logged by hand)` : ''} on ${formatDate(date)}`
        }
        action={
          isAdmin ? <AttendanceForm employees={employees} projects={projects} companies={companies} /> : undefined
        }
      />

      <AttendanceFilter
        date={selection}
        today={today}
        from={fromDate}
        to={toDate}
        employees={employees}
        companies={companies}
        employeeId={employeeId}
        entityId={entityId}
      />

      {/* TV10: any employee or all, any period, as Excel / PDF */}
      <div className="flex flex-wrap items-center gap-2 mb-5 text-sm">
        <span className="text-muted">Download timesheets ({employeeId ? employees.find((e) => e.id === employeeId)?.name ?? 'employee' : 'all employees'}{selection === 'all' && !hasRange ? ', last 14 days' : ''}):</span>
        {[['xlsx', 'Excel'], ['pdf', 'PDF'], ['csv', 'CSV']].map(([f, label]) => (
          <a key={f} href={expQuery(f)} className="inline-flex items-center h-8 px-3 rounded-lg text-xs font-semibold border hover:bg-stone transition-colors" style={{ borderColor: 'rgba(28,26,22,0.35)', color: '#000' }}>
            {label}
          </a>
        ))}
        <span className="text-xs text-muted">Pick a date range above for a pay period.</span>
      </div>

      <Card>
        {items.length === 0 ? (
          <p className="text-muted text-sm py-8 text-center">
            {date ? `No attendance on ${formatDate(date)}.` : 'No attendance records yet.'}
          </p>
        ) : (
          <ScrollX>
            <table className="w-full text-sm min-w-[1080px]">
              <thead>
                <tr className="text-left border-b border-slate-200">
                  {[
                    'Photo', 'Employee', 'Company', 'Date',
                    'Project', 'Type', 'Status',
                    'Clock In', 'Clock Out', 'Duration',
                    'Clock-in Address', 'Actions',
                  ].map((h) => (
                    <th
                      key={h}
                      className={`pb-3 pr-4 text-[10px] font-semibold text-muted uppercase tracking-widest whitespace-nowrap ${h === 'Actions' ? 'text-right' : ''}`}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {items.map((item) => {
                  if (item.kind === 'byhand') {
                    return <ByHandRowView key={item.r.id} row={item.r} isAdmin={isAdmin} formatDate={formatDate} clockedSameDay={clockedSameDay(item.r)} ot={otByHand.get(item.r.id) ?? null} fmtWhen={fmtWhen} />
                  }
                  const s = item.s
                  const isActive = !s.clocked_out_at
                  const review = (s.review_status ?? 'pending') as 'pending' | 'approved' | 'rejected'
                  return (
                    <tr
                      key={s.id}
                      className={`transition-colors ${isActive ? 'bg-brand/5 hover:bg-brand/10' : 'hover:bg-slate-50/60'}`}
                    >
                      {/* Photo */}
                      <td className="py-3 pr-3">
                        {s.selfie_url ? (
                          <PhotoPreview src={s.selfie_url} name={s.profiles?.name ?? 'Employee'} />
                        ) : (
                          <div className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center text-slate-400 text-xs font-bold">
                            {(s.profiles?.name || 'E').charAt(0).toUpperCase()}
                          </div>
                        )}
                      </td>

                      {/* Employee */}
                      <td className="py-3 pr-4">
                        <p className="font-semibold text-ink">{s.profiles?.name ?? '—'}</p>
                        <p className="text-muted text-xs">{s.profiles?.email ?? ''}</p>
                      </td>

                      {/* Company */}
                      <td className="py-3 pr-4 text-xs text-muted whitespace-nowrap">
                        {s.business_entities?.name ?? '—'}
                      </td>

                      {/* Date */}
                      <td className="py-3 pr-4 text-muted whitespace-nowrap text-xs">
                        {formatDate(s.work_date)}
                      </td>

                      {/* Project */}
                      <td className="py-3 pr-4 font-medium text-ink">
                        {s.projects?.name ?? '—'}
                      </td>

                      {/* Work type */}
                      <td className="py-3 pr-4 whitespace-nowrap text-xs text-muted">
                        {s.work_location === 'site' ? 'Site' : 'Factory'}
                      </td>

                      {/* Status — live timer if active, else the review decision */}
                      <td className="py-3 pr-4 whitespace-nowrap">
                        {isActive ? (
                          <span className="inline-flex items-center gap-1.5 text-brand text-xs font-semibold">
                            <span className="w-2 h-2 rounded-full bg-brand animate-pulse" />
                            {elapsed(s.clocked_in_at)}
                          </span>
                        ) : review === 'approved' ? (
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: '#15803D' }}>
                            <span className="w-2 h-2 rounded-full" style={{ background: '#16A34A' }} />
                            Approved
                          </span>
                        ) : review === 'rejected' ? (
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: '#DC2626' }}>
                            <span className="w-2 h-2 rounded-full" style={{ background: '#DC2626' }} />
                            Rejected
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: '#B45309' }}>
                            <span className="w-2 h-2 rounded-full" style={{ background: '#D97706' }} />
                            Pending
                          </span>
                        )}
                      </td>

                      {/* Clock In */}
                      <td className="py-3 pr-4 text-muted whitespace-nowrap text-xs">
                        {formatTime(s.clocked_in_at)}
                      </td>

                      {/* Clock Out */}
                      <td className="py-3 pr-4 text-muted whitespace-nowrap text-xs">
                        {s.clocked_out_at ? formatTime(s.clocked_out_at) : (
                          <span className="text-slate-300">&mdash;</span>
                        )}
                      </td>

                      {/* Duration + overtime approval (TV3) + auto clock-out marker (TV9) */}
                      <td className="py-3 pr-4 font-semibold text-ink whitespace-nowrap text-xs">
                        {s.clocked_out_at
                          ? formatDuration(s.clocked_in_at, s.clocked_out_at)
                          : <span className="text-slate-300">&mdash;</span>}
                        {s.auto_closed && (
                          <span title="Clocked out automatically at 3:06 pm (no overtime request). The clock-in is the worker's own." className="ml-2 inline-block rounded-full bg-amber-50 text-amber-700 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide align-middle">
                            auto
                          </span>
                        )}
                        {(() => {
                          const ot = otBySession.get(s.id)
                          if (!ot) return null
                          return (
                            <div className="font-normal text-muted mt-1">
                              OT {ot.status}{ot.approver ? ` · ${ot.approver}` : ''}{ot.decidedAt ? ` · ${fmtWhen(ot.decidedAt)}` : ot.status === 'pending' ? ' · awaiting' : ''}
                            </div>
                          )
                        })()}
                      </td>

                      {/* Address — clicking opens Google Maps */}
                      <td className="py-3 max-w-[200px]">
                        {s.clock_in_lat && s.clock_in_lng ? (
                          <a
                            href={`https://maps.google.com/?q=${s.clock_in_lat},${s.clock_in_lng}`}
                            target="_blank"
                            rel="noreferrer"
                            className="text-xs text-brand hover:underline underline-offset-2 leading-tight block"
                          >
                            {s.clock_in_address ?? `${s.clock_in_lat}, ${s.clock_in_lng}`}
                          </a>
                        ) : s.clock_in_address ? (
                          <span className="text-xs text-muted leading-tight block">{s.clock_in_address}</span>
                        ) : (
                          <span className="text-slate-300 text-xs">&mdash;</span>
                        )}
                      </td>

                      {/* Actions — edit times, then accept/reject after checking photo + location */}
                      <td className="py-3">
                        <div className="flex gap-1.5 items-center justify-end flex-nowrap">
                          {isAdmin && (
                          <EditAttendanceButton
                            session={{
                              id: s.id,
                              profileName: s.profiles?.name ?? 'Employee',
                              project_id: s.project_id ?? null,
                              work_location: s.work_location ?? 'site',
                              clocked_in_at: s.clocked_in_at,
                              clocked_out_at: s.clocked_out_at ?? null,
                              review_status: s.review_status ?? 'pending',
                            }}
                            employees={employees}
                            projects={projects}
                            companies={companies}
                          />
                          )}
                          {isActive ? (
                            <span className="text-slate-300 text-xs">On the clock</span>
                          ) : review === 'pending' ? (
                            <>
                              <form action={approveAttendanceAction}>
                                <input type="hidden" name="id" value={s.id} />
                                <button
                                  type="submit"
                                  className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-semibold text-white transition-colors whitespace-nowrap"
                                  style={{ background: '#1C1A16' }}
                                >
                                  <CheckCircle2 size={13} /> Approve
                                </button>
                              </form>
                              <form action={rejectAttendanceAction}>
                                <input type="hidden" name="id" value={s.id} />
                                <button
                                  type="submit"
                                  className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-semibold text-white bg-red-500 hover:bg-red-600 transition-colors whitespace-nowrap"
                                >
                                  <XCircle size={13} /> Reject
                                </button>
                              </form>
                            </>
                          ) : (
                            // Already decided — allow flipping the decision
                            <form action={review === 'approved' ? rejectAttendanceAction : approveAttendanceAction}>
                              <input type="hidden" name="id" value={s.id} />
                              <button
                                type="submit"
                                className="inline-flex items-center h-7 px-3 rounded-lg text-xs font-medium border text-muted hover:bg-slate-50 transition-colors whitespace-nowrap"
                                style={{ borderColor: '#ECEAE4' }}
                              >
                                {review === 'approved' ? 'Reject instead' : 'Approve instead'}
                              </button>
                            </form>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </ScrollX>
        )}
      </Card>
    </div>
  )
}
