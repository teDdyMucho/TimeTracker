/**
 * "Which projects with hours have no Xero job chosen?" — read from the
 * database only (no call to Xero), for the warning on a pay run and the
 * Project jobs page. The push itself decides against what Xero offers at that
 * moment (lib/xero-push.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { allRows } from './all-rows'
import { JOB_LINKS_KEY, jobsOf, readJobLinks, type EntityJobLinks, type JobLinksValue, type JobOption, type WorkPlace } from './xero-jobs'

export interface HoursRow {
  project_id: string | null
  work_location: string | null
  hours: number | string
  business_entity_id: string | null
  profiles?: { employer_entity_id?: string | null; xero_payroll?: boolean | null } | null
}

/** The company that pays a row's hours: the employee's employer, whichever company's project it was (TV6). */
export const payingCompany = (r: HoursRow): string | null => r.profiles?.employer_entity_id ?? r.business_entity_id ?? null

/** project id → hours by place, for the rows one company pays. */
export function hoursByProject(rows: HoursRow[], entityId: string): Map<string, Record<WorkPlace, number>> {
  const out = new Map<string, Record<WorkPlace, number>>()
  for (const r of rows) {
    if (!r.project_id || payingCompany(r) !== entityId) continue
    const h = Number(r.hours) || 0
    if (h <= 0) continue
    const e = out.get(r.project_id) ?? { workshop: 0, site: 0 }
    e[r.work_location === 'workshop' ? 'workshop' : 'site'] += h
    out.set(r.project_id, e)
  }
  return out
}

/** All saved links. */
export async function loadJobLinks(admin: SupabaseClient): Promise<JobLinksValue> {
  const { data } = await admin.from('settings').select('value').eq('key', JOB_LINKS_KEY).maybeSingle()
  return readJobLinks(data?.value)
}

/**
 * Change the stored links: read, apply `change`, write back — and write back
 * only if nobody else wrote in between (the row's `updated_at` is compared),
 * otherwise read again and reapply, after a short random pause, up to ten
 * times. Two administrators saving different companies' sections at the same
 * moment both get their save; a loser is told, never silently overwritten.
 * Returns what was stored, or null when `change` returned null (nothing to do).
 */
export async function updateJobLinks(
  admin: SupabaseClient,
  change: (all: JobLinksValue) => JobLinksValue | null,
): Promise<{ value: JobLinksValue | null; error?: string }> {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 15 + Math.random() * 60 * attempt))
    const { data: cur, error: readError } = await admin.from('settings').select('value, updated_at').eq('key', JOB_LINKS_KEY).maybeSingle()
    if (readError) return { value: null, error: readError.message }
    const next = change(readJobLinks(cur?.value))
    if (next === null) return { value: null }
    if (cur) {
      const { data: written, error } = await admin.from('settings').update({ value: next }).eq('key', JOB_LINKS_KEY).eq('updated_at', cur.updated_at).select('key')
      if (error) return { value: null, error: error.message }
      if ((written ?? []).length > 0) return { value: next }
    } else {
      const { error } = await admin.from('settings').insert({ key: JOB_LINKS_KEY, value: next })
      if (!error) return { value: next }
      if (error.code !== '23505') return { value: null, error: error.message }
    }
    // Someone else wrote first: read again and reapply.
  }
  return { value: null, error: 'The links were being changed by someone else at the same moment. Reload the page and try again.' }
}

/** What Xero said about a company's jobs, as the Project jobs page and its save action record it (same rule as the push: jobsOf). */
export const categoryMeta = (t: { categoryId: string | null; categoryName?: string | null; required: boolean; options: JobOption[]; fallbackOptions: JobOption[] }): NonNullable<EntityJobLinks['category']> => {
  const { options, upFront } = jobsOf(t)
  return { id: t.categoryId, name: t.categoryName ?? null, tracked: upFront, hasJobs: options.length > 0, at: new Date().toISOString() }
}

/**
 * Names of the projects with approved hours in a period, paid by `entityId`
 * through Xero, that have no job chosen for the place the hours were logged
 * at — the ones a push would stop people over. Empty when this company's
 * Xero is known (from the Project jobs page) not to demand a job on every
 * line: then the push sends without one and stops nobody. Until that page
 * has been opened once, nothing is known and the warning errs on showing.
 */
export async function projectsWithoutJob(admin: SupabaseClient, entityId: string, from: string, to: string): Promise<string[]> {
  const links = (await loadJobLinks(admin))[entityId]
  if (links?.category && !(links.category.hasJobs && links.category.tracked)) return []
  const data = await allRows((a, b) => admin
    .from('timesheets')
    .select('id, project_id, work_location, hours, business_entity_id, profiles!timesheets_profile_id_fkey!inner(employer_entity_id, xero_payroll, status)')
    .eq('profiles.status', 'active')
    .eq('status', 'approved')
    .gte('work_date', from).lte('work_date', to)
    .order('id').range(a, b))
  // People not paid through Xero payroll are never sent, so their projects need no job.
  const rows = (data as any[]).filter((r) => r.profiles?.xero_payroll !== false) as HoursRow[]
  const missing = new Set<string>()
  for (const [projectId, h] of hoursByProject(rows, entityId)) {
    const link = links?.projects?.[projectId]
    if ((h.workshop > 0 && !link?.workshop) || (h.site > 0 && !link?.site)) missing.add(projectId)
  }
  if (missing.size === 0) return []
  const { data: projects } = await admin.from('projects').select('id, name').in('id', [...missing])
  return ((projects ?? []) as any[]).map((p) => p.name as string).sort((a, b) => a.localeCompare(b))
}
