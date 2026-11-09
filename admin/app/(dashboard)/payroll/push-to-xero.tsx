'use client'
import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Upload, Loader2, CheckCircle, XCircle } from 'lucide-react'

/** The host answers one of these when a request ran out of time or the server was briefly unavailable. */
const RETRY_STATUSES = new Set([502, 503, 504])
/** How many times in a row one step is tried again before the push is reported as failed. */
const MAX_RETRIES = 4
/** How many times in a row Xero may ask us to wait without anything getting done. */
const MAX_STALLS = 5
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * What the host said about a request it failed, when it says anything readable
 * (for example "Task timed out after 10.00 seconds"). Shown only if the
 * retries run out, so the reason is on screen instead of in a log nobody opens.
 */
async function hostMessage(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim()
    if (!text || text.startsWith('<')) return '' // an HTML error page says nothing useful here
    try {
      const j = JSON.parse(text)
      return String(j?.errorMessage ?? j?.error ?? j?.message ?? '').slice(0, 160)
    } catch {
      return text.slice(0, 160)
    }
  } catch {
    return ''
  }
}

interface Progress { processed: number; total: number; note?: string }

/** "Cotham Road, Kew Factory 39.05 h · Tekton Factory 3.5 h" — where one person's hours went in Xero. */
const jobsText = (jobs: { name: string; hours: number }[]) => jobs.map((j) => `${j.name} ${j.hours} h`).join(' · ')

/**
 * Push a pay run's approved hours to Xero as draft timesheets.
 * Writes to Xero, so it confirms first and shows a per-employee result.
 *
 * The push runs as a series of short requests (lib/xero-push.ts): each answer
 * is either the final result or `{ done: false, state }`, and the state is
 * posted back to continue. A request the host cut off (502/503/504) or that
 * never arrived is sent again by itself — a push is safe to repeat, because
 * drafts already in Xero are updated, not duplicated.
 */
export default function PushToXeroButton({ runId }: { runId: string }) {
  const router = useRouter()
  const [state, setState] = useState<'idle' | 'confirm' | 'pushing'>('idle')
  const [result, setResult] = useState<any | null>(null)
  const [progress, setProgress] = useState<Progress | null>(null)

  const push = async () => {
    setState('pushing')
    setProgress(null)
    let carried: string | null = null
    let failures = 0
    let hostDetail = ''
    let stalls = 0
    let lastProcessed = -1
    try {
      // Bounded so a server that never finishes cannot keep the dialog open for ever.
      for (let round = 0; round < 200; round++) {
        let res: Response | null = null
        try {
          res = await fetch(`/api/xero/push-timesheet?run=${runId}&resume=1`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ state: carried }),
          })
        } catch {
          res = null // no connection
        }

        if (!res || RETRY_STATUSES.has(res.status)) {
          failures++
          if (res) hostDetail = (await hostMessage(res)) || hostDetail
          if (failures > MAX_RETRIES) {
            setResult({
              error: `The server did not answer in time (${res ? res.status : 'no connection'}${hostDetail ? `: ${hostDetail}` : ''}) after ${MAX_RETRIES} more tries. Nothing is lost: what was sent so far is kept in Xero as drafts. Wait a minute, then press Push to Xero again to finish.`,
            })
            return
          }
          const attempt = failures
          setProgress((p) => ({
            processed: p?.processed ?? 0,
            total: p?.total ?? 0,
            note: res
              ? `The server did not answer in time — trying again (${attempt} of ${MAX_RETRIES})…`
              : `The connection dropped — waiting a moment, then trying again (${attempt} of ${MAX_RETRIES})…`,
          }))
          // After a 502/503/504 the host has given the request up: try again
          // soon. After a dropped connection the server may still be working
          // on it, so wait until that request is surely over — two at once
          // would both try to create the same timesheets.
          await sleep(res ? 2000 * attempt : 8000 + 2000 * (attempt - 1))
          continue
        }
        failures = 0

        // Parse defensively: a crashed route can return an empty or non-JSON body.
        const text = await res.text()
        let data: any
        try {
          data = text ? JSON.parse(text) : {}
        } catch {
          data = { error: `Server returned an unexpected response (${res.status}). ${text.slice(0, 300)}` }
        }
        if (!res.ok) {
          if (!data.error) data.error = data.hint ?? `Push failed (${res.status}).`
          setResult(data)
          return
        }

        if (data.done === false) {
          carried = data.state
          const wait = Number(data.waitSeconds) || 0
          // Xero asking us to wait is fine while the push still moves. If it
          // keeps asking and nothing gets done, stop rather than sit here.
          const processed = Number(data.progress?.processed ?? 0)
          stalls = wait > 0 && processed === lastProcessed ? stalls + 1 : 0
          lastProcessed = processed
          if (stalls > MAX_STALLS) {
            setResult({ error: 'Xero keeps asking us to wait and nothing more is going through. Nothing is lost: what was sent so far is kept in Xero as drafts. Try Push to Xero again in a few minutes.' })
            return
          }
          setProgress({
            processed: data.progress?.processed ?? 0,
            total: data.progress?.total ?? 0,
            note: wait > 0 ? `Xero asked us to slow down — continuing in ${wait} seconds…` : undefined,
          })
          if (wait > 0) await sleep(wait * 1000)
          continue
        }

        setResult(data)
        return
      }
      setResult({ error: 'The push did not finish. Press Push to Xero again to continue — what was already sent is kept, not duplicated.' })
    } catch (e) {
      setResult({ error: e instanceof Error ? e.message : 'Push failed.' })
    } finally {
      setState('idle')
      setProgress(null)
    }
  }

  // The pay-run list shows the Xero status of each run: reload it once the result is read.
  const closeResult = () => {
    setResult(null)
    router.refresh()
  }

  const percent = progress && progress.total > 0 ? Math.round((progress.processed / progress.total) * 100) : 0

  return (
    <>
      <button
        type="button"
        onClick={() => setState('confirm')}
        disabled={state === 'pushing'}
        title="Send approved timesheets to Xero"
        className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-semibold text-white transition-colors whitespace-nowrap disabled:opacity-50"
        style={{ background: '#13B5EA' /* Xero blue */ }}
      >
        {state === 'pushing' ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
        Push to Xero
      </button>

      {/* Confirm modal */}
      {state === 'confirm' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm" onClick={() => setState('idle')}>
          <div className="glass-panel rounded-2xl p-6 w-full max-w-sm" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold text-ink mb-2">Push timesheets to Xero?</h3>
            <p className="text-sm text-muted mb-5">
              This sends each employee&rsquo;s <strong>worked hours</strong> and any approved <strong>leave</strong> to Xero
              for this period. The timesheets arrive as <strong>drafts</strong> — your team reviews and approves them in Xero,
              then runs payroll and the hours &amp; leave appear on the payslips. Nothing is approved or posted automatically.
              Pushing again is safe: drafts already in Xero are updated, and timesheets you have approved or paid there are left alone.
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={push}
                className="flex-1 bg-brand text-white font-semibold rounded-xl py-2.5 text-sm hover:bg-brand-dark transition-colors"
              >
                Push now
              </button>
              <button
                type="button"
                onClick={() => setState('idle')}
                className="flex-1 border border-line text-muted font-semibold rounded-xl py-2.5 text-sm hover:bg-stone transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Progress modal — a push can take several short requests */}
      {state === 'pushing' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
          <div className="glass-panel rounded-2xl p-6 w-full max-w-sm" role="status" aria-live="polite" data-testid="xero-push-progress">
            <div className="flex items-center gap-2 mb-2">
              <Loader2 size={20} className="animate-spin" style={{ color: '#13B5EA' }} />
              <h3 className="text-lg font-bold text-ink">Sending to Xero…</h3>
            </div>
            <p className="text-sm text-muted mb-3">
              {progress && progress.total > 0
                ? `${progress.processed} of ${progress.total} done.`
                : 'Reading the pay run and Xero…'}{' '}
              Keep this window open.
            </p>
            <div className="h-2 rounded-full overflow-hidden" style={{ background: '#F2F0EA' }}>
              <div className="h-full rounded-full transition-all duration-300" style={{ width: `${Math.max(percent, 4)}%`, background: '#13B5EA' }} />
            </div>
            {progress?.note && <p className="text-xs text-amber-700 mt-3">{progress.note}</p>}
          </div>
        </div>
      )}

      {/* Result modal */}
      {result && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm" onClick={closeResult}>
          <div className="glass-panel rounded-2xl p-6 w-full max-w-md max-h-[80vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            {result.error ? (
              <>
                <div className="flex items-center gap-2 mb-3">
                  <XCircle className="text-red-500" size={22} />
                  <h3 className="text-lg font-bold text-ink">Push failed</h3>
                </div>
                <p className="text-sm text-red-600 break-words">{String(result.error)}</p>
              </>
            ) : (
              <>
                <div className="flex items-center gap-2 mb-1">
                  {(result.total > 0 && result.pushed === result.total) ? <CheckCircle className="text-brand" size={22} /> : <XCircle className="text-amber-500" size={22} />}
                  <h3 className="text-lg font-bold text-ink">
                    {result.dryRun ? 'Xero push — dry run' : (result.total > 0 && result.pushed === result.total) ? 'Pushed to Xero' : 'Push incomplete'}
                  </h3>
                </div>
                <p className="text-xs text-muted mb-4">{result.note}</p>

                <h4 className="text-xs font-bold text-muted uppercase tracking-wide mb-1.5">
                  Timesheets ({result.pushed}/{result.total})
                </h4>
                <div className="space-y-1.5 mb-4">
                  {(result.results ?? []).map((r: any, i: number) => (
                    <div key={i} className="flex items-start gap-2 text-sm">
                      {r.ok
                        ? <CheckCircle size={14} className="text-brand mt-0.5 shrink-0" />
                        : <XCircle size={14} className="text-red-400 mt-0.5 shrink-0" />}
                      <div className="min-w-0">
                        <span className="font-medium text-ink">{r.employee}</span>
                        {r.ok && r.action && (
                          <span className={`ml-2 inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide align-middle ${r.action === 'skipped' ? 'bg-stone text-muted' : 'bg-brand/10 text-brand'}`}>
                            {r.action}
                          </span>
                        )}
                        {!r.ok && <span className="text-muted"> — {r.reason ?? (typeof r.error === 'string' ? r.error : 'error')}</span>}
                        {r.ok && r.note && <span className="block text-xs text-muted">{r.note}</span>}
                        {r.ok && Array.isArray(r.jobs) && r.jobs.length > 0 && (
                          <span className="block text-xs text-muted" data-testid="xero-push-jobs">Jobs: {jobsText(r.jobs)}</span>
                        )}
                        {r.ok && r.warning && <span className="block text-xs text-amber-700">{r.warning}</span>}
                        {r.ok && r.unmapped && <span className="text-amber-600 text-xs"> (no Xero rate for: {r.unmapped.join(', ')})</span>}
                      </div>
                    </div>
                  ))}
                  {(result.results ?? []).length === 0 && <p className="text-xs text-muted">No worked hours in this period.</p>}
                </div>
                {(result.results ?? []).some((r: any) => !r.ok && r.code === 'jobs') && (
                  <p className="text-sm mb-4">
                    <Link href="/xero/jobs" className="font-semibold text-ink underline underline-offset-2" data-testid="xero-push-open-jobs">
                      Open Xero → Project jobs
                    </Link>
                  </p>
                )}

                {(result.leaveTotal ?? 0) > 0 && (
                  <>
                    <h4 className="text-xs font-bold text-muted uppercase tracking-wide mb-1.5">
                      Leave ({result.leavePushed}/{result.leaveTotal})
                    </h4>
                    <div className="space-y-1.5">
                      {(result.leaveResults ?? []).map((r: any, i: number) => (
                        <div key={i} className="flex items-start gap-2 text-sm">
                          {r.ok
                            ? <CheckCircle size={14} className="text-brand mt-0.5 shrink-0" />
                            : <XCircle size={14} className="text-red-400 mt-0.5 shrink-0" />}
                          <div className="min-w-0">
                            <span className="font-medium text-ink">{r.employee}</span>
                            {r.ok && r.leaveType && <span className="text-muted text-xs"> — {r.leaveType} ({r.dates}){r.action ? `, ${r.action}` : ''}</span>}
                            {!r.ok && <span className="text-muted"> — {r.reason ?? (typeof r.error === 'string' ? r.error : 'error')}</span>}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
            <button
              type="button"
              onClick={closeResult}
              className="w-full mt-5 bg-ink text-white font-semibold rounded-xl py-2.5 text-sm hover:opacity-90 transition-colors"
              style={{ background: '#1C1A16' }}
            >
              Done
            </button>
          </div>
        </div>
      )}
    </>
  )
}
