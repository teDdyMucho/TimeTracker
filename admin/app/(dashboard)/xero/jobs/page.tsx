import Link from 'next/link'
import { ArrowLeft } from 'lucide-react'
import { createAdminClient } from '@/lib/server'
import { allRows } from '@/lib/all-rows'
import { Card, PageHeader } from '@/components/ui'
import { getValidXeroToken, fetchTimesheetTracking } from '@/lib/xero'
import { jobsOf, suggestOption, type EntityJobLinks, type JobOption } from '@/lib/xero-jobs'
import { categoryMeta, hoursByProject, loadJobLinks, updateJobLinks, type HoursRow } from '@/lib/xero-job-check'
import JobLinksForm, { type JobOrg, type JobRow } from './job-links-form'

export const dynamic = 'force-dynamic'

/** Projects with hours in this many days are the ones that need a job now. */
const RECENT_DAYS = 90

/** Every approved or submitted attendance row of active people since `since`, read page by page. Submitted rows count: they are about to be approved. */
async function recentHours(admin: ReturnType<typeof createAdminClient>, since: string): Promise<HoursRow[]> {
  return allRows<HoursRow>((a, b) => admin
    .from('timesheets')
    .select('id, project_id, work_location, hours, business_entity_id, profiles!timesheets_profile_id_fkey!inner(employer_entity_id, xero_payroll, status)')
    .eq('profiles.status', 'active')
    .in('status', ['approved', 'submitted'])
    .gte('work_date', since)
    .order('id')
    .range(a, b) as any)
}

/**
 * Xero → Project jobs: which job in Xero each project's hours go to when a
 * pay run is pushed (lib/xero-jobs.ts). One section per company connected to
 * Xero, because each company's Xero has its own list of jobs, and people are
 * paid by their employer whichever company's project they worked on.
 */
export default async function XeroJobsPage() {
  const admin = createAdminClient()
  const since = new Date(Date.now() - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10)

  const [{ data: entities }, { data: projectRows }, links, hourRows] = await Promise.all([
    admin.from('business_entities').select('id, name, xero_tenant_id').eq('status', 'active').order('name'),
    admin.from('projects').select('id, name, status, business_entity_id').order('name'),
    loadJobLinks(admin),
    recentHours(admin, since),
  ])
  const connected = ((entities ?? []) as any[]).filter((e) => e.xero_tenant_id)
  const entityName = new Map(((entities ?? []) as any[]).map((e) => [e.id as string, e.name as string]))
  const projects = (projectRows ?? []) as { id: string; name: string; status: string; business_entity_id: string }[]
  // People not paid through Xero payroll are never sent, so their projects need no job.
  const sentRows = hourRows.filter((r) => r.profiles?.xero_payroll !== false)

  const metaToRecord = new Map<string, NonNullable<EntityJobLinks['category']>>()
  const orgs: JobOrg[] = await Promise.all(connected.map(async (e): Promise<JobOrg> => {
    let options: JobOption[] = []
    let tracked = false
    let categoryName: string | null = null
    let error: string | undefined
    try {
      const token = await getValidXeroToken(e.xero_tenant_id)
      const t = await fetchTimesheetTracking(token, e.xero_tenant_id)
      const jobs = jobsOf(t) // the same rule as the push
      tracked = jobs.upFront
      categoryName = t.categoryName ?? null
      options = [...jobs.options].sort((a, b) => a.name.localeCompare(b.name))
      // Remember what Xero said (below, in one write), so the pay run page knows whether this company's Xero demands a job on every line.
      const known = links[e.id]?.category
      const meta = categoryMeta(t)
      if (!known || known.hasJobs !== meta.hasJobs || known.tracked !== meta.tracked || known.id !== meta.id) metaToRecord.set(e.id, meta)
    } catch (err) {
      error = err instanceof Error ? err.message : 'Xero did not answer.'
    }
    const hours = hoursByProject(sentRows, e.id)
    const saved = links[e.id]?.projects ?? {}
    const rows: JobRow[] = projects
      .filter((p) => hours.has(p.id) || !!saved[p.id] || (p.business_entity_id === e.id && p.status === 'active'))
      .map((p) => {
        const h = hours.get(p.id) ?? { workshop: 0, site: 0 }
        const s = saved[p.id] ?? {}
        return {
          projectId: p.id,
          name: p.name,
          company: entityName.get(p.business_entity_id) ?? '',
          own: p.business_entity_id === e.id,
          archived: p.status !== 'active',
          hours: { workshop: Math.round(h.workshop * 10) / 10, site: Math.round(h.site * 10) / 10 },
          saved: { workshop: s.workshop ?? '', site: s.site ?? '' },
          savedName: { workshop: s.workshopName ?? '', site: s.siteName ?? '' },
          // A suggestion is only offered where nothing has been chosen yet.
          suggested: {
            workshop: s.workshop ? '' : (suggestOption(p.name, 'workshop', options)?.id ?? ''),
            site: s.site ? '' : (suggestOption(p.name, 'site', options)?.id ?? ''),
          },
        }
      })
      // Projects with recent hours first: those are the ones a push needs.
      .sort((a, b) => Number(b.hours.workshop + b.hours.site > 0) - Number(a.hours.workshop + a.hours.site > 0) || a.name.localeCompare(b.name))
    return { entityId: e.id, entityName: e.name, options, tracked, categoryName, error, rows }
  }))

  if (metaToRecord.size > 0) {
    await updateJobLinks(admin, (all) => {
      const next = { ...all }
      for (const [id, category] of metaToRecord) next[id] = { projects: all[id]?.projects ?? {}, category }
      return next
    })
  }

  return (
    <div>
      <Link href="/xero" className="inline-flex items-center gap-1.5 text-sm font-semibold mb-4" style={{ color: '#1C1A16' }}>
        <ArrowLeft size={14} /> Back to Xero
      </Link>
      <PageHeader
        title="Project jobs"
        subtitle="Which job in Xero each project's hours go to when a pay run is pushed."
      />

      <Card className="mb-6">
        <p className="text-sm text-ink leading-relaxed max-w-3xl">
          When a pay run is pushed, each person&rsquo;s hours are split by the project they were logged on and sent to
          Xero under the job chosen here. Workshop hours and site hours can go to different jobs.
        </p>
        <p className="text-sm text-muted leading-relaxed max-w-3xl mt-2">
          A project that has hours but no job stops that person&rsquo;s timesheet, with the reason, until a job is chosen
          here. Hours are never put on a guessed job. Each company has its own list, because people are paid through
          their employer&rsquo;s Xero whichever company&rsquo;s project they worked on.
        </p>
      </Card>

      {orgs.length === 0 ? (
        <Card>
          <p className="text-muted text-sm py-6 text-center">
            No company is connected to Xero yet. Connect one in <strong className="text-ink">Entities</strong> first.
          </p>
        </Card>
      ) : (
        <div className="space-y-8">
          {orgs.map((org) => <JobLinksForm key={org.entityId} org={org} recentDays={RECENT_DAYS} />)}
        </div>
      )}
    </div>
  )
}
