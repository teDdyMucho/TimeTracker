import ScrollX from '@/components/scroll-x'
import Link from 'next/link'
import { createClient, createAdminClient } from '@/lib/server'
import { Card, PageHeader, Badge } from '@/components/ui'
import { updatePayrollStatusAction } from './actions'
import NewPayrollRunForm from './new-run-form'
import { formatHours } from '@/lib/format'
import { PAY_BANDS } from '@/lib/payroll'
import { Eye, Download, FileSpreadsheet } from 'lucide-react'
import PayrollDownload from './payroll-download'
import ProjectTotalsFilter from './project-totals-filter'
import ProjectTotals from './project-totals'
import PayrollTabs from './payroll-tabs'
import PushToXeroButton from './push-to-xero'
import DeleteRunButton from './delete-run-button'
import RecalculateRunButton from './recalculate-run-button'
import type { BusinessEntity } from '@/lib/types'
import { normalizePayCycle, lastCompletedPeriod } from '@/lib/pay-cycle'

export const dynamic = 'force-dynamic'

/** Paid hours on the run: sums the pay bands only (band_hours also carries the deducted unpaid break). */
function bandTotal(band_hours: Record<string, number> | null): number {
  if (!band_hours) return 0
  return PAY_BANDS.reduce((s, b) => s + Number(band_hours[b] || 0), 0)
}

/** YYYY-MM-DD `days` before/after today (server local date). */
function isoDay(offsetDays: number): string {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  return d.toLocaleDateString('en-CA')
}

export default async function PayrollPage({
  searchParams,
}: {
  searchParams: Promise<{ ppEntity?: string; ppProject?: string; ppFrom?: string; ppTo?: string }>
}) {
  const supabase = await createClient()
  const adminClient = createAdminClient()
  const sp = await searchParams

  // Per-project scope (defaults to the last 14 days).
  const ppEntity = sp.ppEntity ?? ''
  const ppProject = sp.ppProject ?? ''
  const ppFrom = sp.ppFrom || isoDay(-13)
  const ppTo = sp.ppTo || isoDay(0)

  const [runsRes, entitiesRes, employeesRes, projectsRes, cycleRes] = await Promise.all([
    adminClient
      .from('payroll_runs')
      .select(
        'id, period_start, period_end, status, xero_sync_status, xero_sync_note, xero_synced_at, created_at, business_entity_id, payroll_entries(profile_id, band_hours, gross_pay)',
      )
      .order('period_end', { ascending: false }),
    supabase
      .from('business_entities')
      .select('id, name, xero_tenant_id')
      .eq('status', 'active')
      .order('name'),
    adminClient
      .from('profiles')
      .select('id, name')
      .eq('status', 'active')
      .neq('role', 'admin')
      .order('name'),
    adminClient
      .from('projects')
      .select('id, name, business_entity_id')
      .order('name'),
    adminClient.from('settings').select('value').eq('key', 'pay_cycle').maybeSingle(),
  ])

  // Default "New pay run" period = the last completed pay period (PRD §15 pay cycle).
  const payCycle = normalizePayCycle(cycleRes.data?.value)
  const defaultPeriod = lastCompletedPeriod(payCycle, isoDay(0), true)

  const runs = (runsRes.data ?? []) as any[]
  const entities = (entitiesRes.data ?? []) as (BusinessEntity & { xero_tenant_id: string | null })[]
  const employees = (employeesRes.data ?? []) as { id: string; name: string }[]
  const projects = (projectsRes.data ?? []) as { id: string; name: string; business_entity_id: string }[]
  const entityMap = Object.fromEntries(entities.map((e) => [e.id, e]))
  const anyConnected = entities.some((e) => e.xero_tenant_id)

  const runsTable =
    runs.length === 0 ? (
      <Card>
        <p className="text-muted text-sm py-8 text-center">
          No payroll runs yet. Use &ldquo;New pay run&rdquo; to create one.
        </p>
      </Card>
    ) : (
      <Card>
        <ScrollX><table className="w-full text-sm min-w-[760px]">
          <thead>
            <tr className="text-left border-b border-slate-100">
              {['Entity', 'Period', 'Employees', 'Total Hours', 'Gross Pay', 'Status', 'Xero', 'Actions'].map((h) => (
                <th
                  key={h}
                  className={`pb-3 pr-4 font-medium text-muted whitespace-nowrap ${h === 'Actions' ? 'text-right' : ''}`}
                >
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50">
            {runs.map((r) => {
              const entries = (r.payroll_entries ?? []) as { profile_id: string; band_hours: Record<string, number>; gross_pay: number }[]
              const empCount = entries.length
              const totalHours = entries.reduce((s, e) => s + bandTotal(e.band_hours), 0)
              const totalGross = entries.reduce((s, e) => s + Number(e.gross_pay || 0), 0)
              const ent = entityMap[r.business_entity_id]
              // Pushed to Xero → figures are final (enum value is 'success', not 'synced').
              const exported = r.xero_sync_status === 'success' || r.status === 'exported'
              return (
                <tr key={r.id} className="hover:bg-slate-50 transition-colors">
                  <td className="py-3 pr-4 font-medium">
                    <Link href={`/payroll/${r.id}`} className="hover:underline" style={{ color: '#1C1A16' }}>
                      {ent?.name ?? '—'}
                    </Link>
                  </td>
                  <td className="py-3 pr-4 text-muted whitespace-nowrap">{r.period_start} – {r.period_end}</td>
                  <td className="py-3 pr-4 text-center">{empCount}</td>
                  <td className="py-3 pr-4 font-semibold tabular-nums">{formatHours(totalHours)}</td>
                  <td className="py-3 pr-4 font-bold tabular-nums">
                    {totalGross > 0 ? `$${totalGross.toLocaleString('en-AU', { minimumFractionDigits: 2 })}` : <span className="text-muted font-normal">—</span>}
                  </td>
                  <td className="py-3 pr-4"><Badge status={r.status} /></td>
                  <td className="py-3 pr-4 align-top">
                    <Badge status={r.xero_sync_status} />
                    {/* The real outcome of the last push (0033): who was left out and why, or what went through. */}
                    {r.xero_sync_note && (
                      <p
                        title={r.xero_sync_note}
                        className={`mt-1 max-w-[260px] text-[11px] leading-snug ${r.xero_sync_status === 'success' ? 'text-muted' : 'text-amber-700'}`}
                      >
                        {r.xero_sync_note.length > 140 ? r.xero_sync_note.slice(0, 137) + '…' : r.xero_sync_note}
                      </p>
                    )}
                  </td>
                  <td className="py-3">
                    <div className="flex gap-1.5 items-center justify-end flex-nowrap">
                      <Link
                        href={`/payroll/${r.id}`}
                        className="inline-flex items-center h-7 px-3 rounded-lg text-xs font-semibold bg-slate-800 text-white hover:bg-slate-700 transition-colors whitespace-nowrap"
                      >
                        View salaries
                      </Link>

                      {/* Open this run's PDF in the browser */}
                      <a
                        href={`/api/payroll/pdf?run=${r.id}&view=1`}
                        target="_blank"
                        rel="noreferrer"
                        title="View PDF"
                        className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-medium transition-colors whitespace-nowrap"
                        style={{ background: 'rgba(28,26,22,0.10)', color: '#000000' }}
                      >
                        <Eye size={12} /> View PDF
                      </a>

                      {/* Download PDF for this run */}
                      <a
                        href={`/api/payroll/pdf?run=${r.id}`}
                        title="Download PDF"
                        className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-medium text-white hover:opacity-90 transition-colors whitespace-nowrap"
                        style={{ background: '#1C1A16' }}
                      >
                        <Download size={12} /> PDF
                      </a>

                      {/* CSV fallback (PRD task "Complete CSV payroll/report fallback") */}
                      <a
                        href={`/api/payroll/csv?run=${r.id}`}
                        title="Download CSV"
                        className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-medium transition-colors whitespace-nowrap border"
                        style={{ borderColor: 'rgba(28,26,22,0.35)', color: '#000000' }}
                      >
                        <FileSpreadsheet size={12} /> CSV
                      </a>

                      {/* Refresh the snapshot with attendance approved since it was generated */}
                      <RecalculateRunButton
                        runId={r.id}
                        entityName={ent?.name ?? 'This entity'}
                        period={`${r.period_start} – ${r.period_end}`}
                        status={r.status}
                        synced={exported}
                      />

                      {/* Push approved timesheets to Xero */}
                      <PushToXeroButton runId={r.id} />

                      {/* PRD §15: Draft → Reviewed → Approved → Exported */}
                      {r.status === 'draft' && (
                        <form action={updatePayrollStatusAction}>
                          <input type="hidden" name="id" value={r.id} />
                          <input type="hidden" name="status" value="reviewed" />
                          <button
                            type="submit"
                            className="inline-flex items-center h-7 px-3 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap"
                            style={{ borderColor: 'rgba(28,26,22,0.35)', color: '#000000' }}
                          >
                            Mark reviewed
                          </button>
                        </form>
                      )}
                      {(r.status === 'draft' || r.status === 'reviewed') && (
                        <form action={updatePayrollStatusAction}>
                          <input type="hidden" name="id" value={r.id} />
                          <input type="hidden" name="status" value="approved" />
                          <button
                            type="submit"
                            className="inline-flex items-center h-7 px-3 rounded-lg text-xs font-semibold border transition-colors whitespace-nowrap"
                            style={{ borderColor: 'rgba(28,26,22,0.35)', color: '#000000' }}
                          >
                            Approve
                          </button>
                        </form>
                      )}

                      <DeleteRunButton
                        runId={r.id}
                        entityName={ent?.name ?? 'This entity'}
                        period={`${r.period_start} – ${r.period_end}`}
                        employeeCount={empCount}
                        status={r.status}
                        synced={exported}
                      />
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table></ScrollX>
      </Card>
    )

  return (
    <div>
      <PageHeader
        title="Payroll"
        subtitle="Fortnightly pay runs — hours export to Xero"
        action={<NewPayrollRunForm entities={entities} defaultStart={defaultPeriod.start} defaultEnd={defaultPeriod.end} cycleLabel={payCycle.frequency} />}
      />

      {/* Xero status notice */}
      {anyConnected ? (
        <div className="rounded-2xl px-5 py-3.5 text-sm mb-6" style={{ background: 'rgba(28,26,22,0.10)', border: '1px solid rgba(28,26,22,0.22)', color: '#000000' }}>
          <strong>Xero is connected.</strong> Create a pay run to aggregate each employee&rsquo;s hours
          into pay bands, then use <em>View PDF</em> to check the figures before sending them to Xero.
          Approved more attendance after creating a run? Click <em>Recalculate</em> on it to pull in the new hours.
        </div>
      ) : (
        <div className="rounded-2xl px-5 py-3.5 text-sm mb-6" style={{ background: '#FFFBEB', border: '1px solid #FDE68A', color: '#92400E' }}>
          <strong>No entity connected to Xero yet.</strong> Connect an entity in <em>Entities → Connect Xero</em> to enable payroll export.
        </div>
      )}

      {/* Two tabs: Pay runs (PDF export + list) · Payroll per project */}
      <PayrollTabs
        runsPanel={
          <>
            {runs.length > 0 && <PayrollDownload entities={entities} employees={employees} />}
            {runsTable}
          </>
        }
        perProjectPanel={
          <>
            <ProjectTotalsFilter
              entities={entities}
              projects={projects}
              entityId={ppEntity}
              projectId={ppProject}
              from={ppFrom}
              to={ppTo}
            />
            <ProjectTotals
              projects={projects}
              entityId={ppEntity}
              projectId={ppProject}
              from={ppFrom}
              to={ppTo}
            />
          </>
        }
      />
    </div>
  )
}
