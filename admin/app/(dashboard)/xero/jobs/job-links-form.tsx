'use client'
import { useEffect, useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { AlertTriangle, CheckCircle2 } from 'lucide-react'
import ScrollX from '@/components/scroll-x'
import { Button, Card } from '@/components/ui'
import { NO_JOB, WORK_PLACES, jobWords, optionPlace, type JobOption, type WorkPlace } from '@/lib/xero-jobs'
import { saveJobLinksAction } from './actions'

export interface JobRow {
  projectId: string
  name: string
  /** The company the project belongs to. */
  company: string
  /** The project belongs to the company whose Xero this is. */
  own: boolean
  archived: boolean
  /** Hours logged in the last few weeks by people this company pays through Xero. */
  hours: Record<WorkPlace, number>
  /** What is saved: a Xero option id, "none", or "". */
  saved: Record<WorkPlace, string>
  savedName: Record<WorkPlace, string>
  /** An option that fits the project's name, where nothing is saved yet. */
  suggested: Record<WorkPlace, string>
}

export interface JobOrg {
  entityId: string
  entityName: string
  options: JobOption[]
  /** Xero payroll names a tracking category for timesheets: every line needs a job. */
  tracked: boolean
  categoryName: string | null
  /** Xero could not be read. */
  error?: string
  rows: JobRow[]
}

interface Cell { value: string; suggested: boolean }
type Cells = Record<string, Record<WorkPlace, Cell>>

const PLACE_HEADING: Record<WorkPlace, string> = { workshop: 'Workshop hours go to', site: 'Site hours go to' }
const hoursText = (h: number) => `${h % 1 === 0 ? h : h.toFixed(1)} h`

/**
 * The links of one company's Xero: a row per project, a job for workshop
 * hours and a job for site hours. Nothing is used by a push until it is saved.
 */
export default function JobLinksForm({ org, recentDays }: { org: JobOrg; recentDays: number }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [touched, setTouched] = useState(false)
  // What is saved, as this page last knew it. Updated after a save, so the
  // form does not have to be rebuilt to know what is still unsaved.
  const [baseline, setBaseline] = useState<Record<string, Record<WorkPlace, string>>>(
    () => Object.fromEntries(org.rows.map((r) => [r.projectId, { ...r.saved }])),
  )
  const [cells, setCells] = useState<Cells>(() => Object.fromEntries(org.rows.map((r) => [r.projectId, {
    workshop: r.saved.workshop ? { value: r.saved.workshop, suggested: false } : { value: r.suggested.workshop, suggested: !!r.suggested.workshop },
    site: r.saved.site ? { value: r.saved.site, suggested: false } : { value: r.suggested.site, suggested: !!r.suggested.site },
  }])))

  const optionIds = useMemo(() => new Set(org.options.map((o) => o.id)), [org.options])
  const readOnly = !!org.error

  const cellOf = (projectId: string, place: WorkPlace): Cell => cells[projectId]?.[place] ?? { value: '', suggested: false }
  const isGone = (value: string) => !!value && value !== NO_JOB && !optionIds.has(value)
  const rowNeeds = (r: JobRow) => WORK_PLACES.some((p) => r.hours[p] > 0 && (!cellOf(r.projectId, p).value || isGone(cellOf(r.projectId, p).value)))

  const suggestedCount = org.rows.reduce((n, r) => n + WORK_PLACES.filter((p) => cellOf(r.projectId, p).suggested).length, 0)
  const needCount = org.rows.filter(rowNeeds).length
  const unsavedNeeded = org.rows.filter((r) => WORK_PLACES.some((p) => r.hours[p] > 0 && !baseline[r.projectId]?.[p])).length
  const dirty = org.rows.some((r) => WORK_PLACES.some((p) => cellOf(r.projectId, p).value !== (baseline[r.projectId]?.[p] ?? '')))

  // Leaving with choices that were made here and not saved: ask first.
  useEffect(() => {
    if (!(touched && dirty)) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [touched, dirty])

  /** The same job for the other place: "Tekton Factory" ↔ "Tekton Off-site"; a job with no place in its name serves both. */
  const counterpart = (id: string, place: WorkPlace): string => {
    if (id === NO_JOB) return NO_JOB
    const chosen = org.options.find((o) => o.id === id)
    if (!chosen) return ''
    const words = jobWords(chosen.name).sort().join(' ')
    const twin = org.options.find((o) => o.id !== id && optionPlace(o.name) === place && jobWords(o.name).sort().join(' ') === words)
    return twin?.id ?? id
  }

  const choose = (projectId: string, place: WorkPlace, value: string) => {
    setTouched(true)
    setMessage(null)
    setCells((prev) => {
      const other: WorkPlace = place === 'workshop' ? 'site' : 'workshop'
      const row = { ...(prev[projectId] ?? { workshop: { value: '', suggested: false }, site: { value: '', suggested: false } }) }
      row[place] = { value, suggested: false }
      // Fill the other place when it is still empty, marked as a suggestion to check.
      if (value && !row[other].value) row[other] = { value: counterpart(value, other), suggested: true }
      return { ...prev, [projectId]: row }
    })
  }

  const save = () => {
    setMessage(null)
    const choices = Object.fromEntries(org.rows.map((r) => [r.projectId, { workshop: cellOf(r.projectId, 'workshop').value, site: cellOf(r.projectId, 'site').value }]))
    startTransition(async () => {
      let res
      try {
        res = await saveJobLinksAction(org.entityId, choices)
      } catch {
        res = { error: 'The save did not get through. Check your connection and try again.' }
      }
      if (res.error) { setMessage({ ok: false, text: res.error }); return }
      setBaseline(choices)
      setCells((prev) => Object.fromEntries(Object.entries(prev).map(([id, row]) => [id, {
        workshop: { value: row.workshop.value, suggested: false },
        site: { value: row.site.value, suggested: false },
      }])))
      setTouched(false)
      setMessage({ ok: true, text: 'Saved. The next push uses these jobs.' })
      router.refresh()
    })
  }

  const category = org.categoryName ? `the “${org.categoryName}” tracking category` : 'the tracking category'

  return (
    <section data-testid={`job-links-${org.entityId}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mb-3">
        <h2 className="text-lg font-bold text-ink">{org.entityName}&rsquo;s Xero</h2>
        {!org.error && org.options.length > 0 && (
          needCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700" data-testid="job-links-need">
              <AlertTriangle size={14} /> {needCount} project{needCount === 1 ? '' : 's'} with recent hours need{needCount === 1 ? 's' : ''} a job
            </span>
          ) : unsavedNeeded > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-700" data-testid="job-links-unsaved">
              <AlertTriangle size={14} /> Not saved yet
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: '#15803D' }} data-testid="job-links-ok">
              <CheckCircle2 size={14} /> Every project with recent hours has a job
            </span>
          )
        )}
      </div>

      <Card>
        {org.error ? (
          <p className="text-sm text-red-600 mb-4 break-words">
            Xero could not be read for this company, so the jobs cannot be changed right now ({org.error}). What is saved
            is shown below. Reload the page in a minute; if it keeps failing, reconnect the company in Entities.
          </p>
        ) : org.options.length === 0 ? (
          <p className="text-sm text-muted">
            This company&rsquo;s Xero has no tracking category with active options, so hours are sent without a job.
            There is nothing to choose here.
          </p>
        ) : (
          <div className="mb-4 space-y-2">
            <p className="text-sm text-muted max-w-3xl">
              The jobs in these lists are the options of {category} in {org.entityName}&rsquo;s Xero. A job missing from
              the list? Add it to that category in Xero, then reload this page.
              {!org.tracked && ' Xero payroll does not name a tracking category for timesheets in this organisation, so hours are sent without a job; these choices are used only if Xero asks for one.'}
            </p>
            {suggestedCount > 0 && (
              <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-2.5 max-w-3xl" data-testid="job-links-suggested">
                <strong>{suggestedCount} job{suggestedCount === 1 ? ' was' : 's were'} filled in from the project names</strong> and{' '}
                {suggestedCount === 1 ? 'is' : 'are'} marked &ldquo;Suggested&rdquo;. Check each one, change any that are wrong, then
                save. Nothing is used until it is saved.
              </p>
            )}
          </div>
        )}

        {(org.options.length > 0 || org.error) && org.rows.length > 0 && (
          <>
            <ScrollX>
              <table className="w-full text-sm min-w-[860px]">
                <thead>
                  <tr className="border-b border-line">
                    <th className="pb-3 pr-4 text-left text-[10px] font-semibold text-muted uppercase tracking-widest">Project</th>
                    <th className="pb-3 pr-4 text-left text-[10px] font-semibold text-muted uppercase tracking-widest whitespace-nowrap">Hours, last {recentDays} days</th>
                    {WORK_PLACES.map((p) => (
                      <th key={p} className="pb-3 pr-4 text-left text-[10px] font-semibold text-muted uppercase tracking-widest whitespace-nowrap">{PLACE_HEADING[p]}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone">
                  {org.rows.map((r) => (
                    <tr key={r.projectId} data-testid="job-row" data-project={r.name}>
                      <td className="py-3 pr-4 align-top">
                        <div className="font-semibold text-ink">{r.name}</div>
                        <div className="text-xs text-muted">
                          {[!r.own && `${r.company} project`, r.archived && 'Archived'].filter(Boolean).join(' · ')}
                        </div>
                      </td>
                      <td className="py-3 pr-4 align-top text-xs text-muted whitespace-nowrap tabular-nums">
                        {r.hours.workshop + r.hours.site > 0 ? (
                          <>
                            {r.hours.workshop > 0 && <div>Workshop {hoursText(r.hours.workshop)}</div>}
                            {r.hours.site > 0 && <div>Site {hoursText(r.hours.site)}</div>}
                          </>
                        ) : '—'}
                      </td>
                      {WORK_PLACES.map((p) => {
                        const cell = cellOf(r.projectId, p)
                        const gone = isGone(cell.value)
                        const needs = r.hours[p] > 0 && !cell.value
                        const tone = gone || needs ? 'border-red-300 bg-red-50/40' : cell.suggested ? 'border-amber-300 bg-amber-50/50' : 'border-line bg-white'
                        return (
                          <td key={p} className="py-3 pr-4 align-top">
                            <select
                              aria-label={`${r.name}: ${PLACE_HEADING[p].toLowerCase()}`}
                              data-place={p}
                              value={cell.value}
                              disabled={readOnly || pending}
                              onChange={(e) => choose(r.projectId, p, e.target.value)}
                              className={`w-full min-w-[230px] h-10 border rounded-xl px-3 text-sm text-ink focus:outline-none focus:ring-2 focus:ring-brand/25 disabled:opacity-60 ${tone}`}
                            >
                              <option value="">— Choose a job —</option>
                              {gone && <option value={cell.value}>{r.savedName[p] || 'Saved job'} (no longer in Xero)</option>}
                              {org.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                              <option value={NO_JOB}>No job (send without one)</option>
                            </select>
                            {gone ? (
                              <p className="text-xs text-red-600 mt-1">No longer a job in Xero. Choose again.</p>
                            ) : needs ? (
                              <p className="text-xs text-red-600 mt-1">Needs a job: {hoursText(r.hours[p])} logged here.</p>
                            ) : cell.suggested ? (
                              <p className="text-xs text-amber-700 mt-1">Suggested. Check it.</p>
                            ) : null}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollX>

            {!readOnly && (
              <div className="flex flex-wrap items-center gap-3 mt-5">
                <Button
                  label={suggestedCount > 0 ? `Save ${org.entityName}, including ${suggestedCount} suggested` : `Save ${org.entityName}`}
                  onClick={save}
                  disabled={!dirty}
                  loading={pending}
                />
                {message && (
                  <span role="status" className={`text-sm font-medium ${message.ok ? 'text-ink' : 'text-red-600'}`} data-testid="job-links-message">
                    {message.text}
                  </span>
                )}
                {!message && dirty && <span className="text-sm text-muted">Not saved yet.</span>}
              </div>
            )}
          </>
        )}
      </Card>
    </section>
  )
}
