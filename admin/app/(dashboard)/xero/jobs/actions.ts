'use server'
import { revalidatePath } from 'next/cache'
import { createClient, createAdminClient } from '@/lib/server'
import { getValidXeroToken, fetchTimesheetTracking } from '@/lib/xero'
import { NO_JOB, WORK_PLACES, jobsOf, type JobLink } from '@/lib/xero-jobs'
import { categoryMeta, updateJobLinks } from '@/lib/xero-job-check'

export interface SaveJobLinksResult { error?: string; saved?: number }

/**
 * Save which Xero job each project's hours go to, for one company's Xero.
 * `choices` is project id → { workshop, site }, each a Xero option id, "none"
 * (send without a job) or "" (not chosen).
 *
 * The options are read from Xero again here, so only a job Xero offers right
 * now can be saved, and its name is stored next to it.
 */
export async function saveJobLinksAction(
  entityId: string,
  choices: Record<string, { workshop?: string; site?: string }>,
): Promise<SaveJobLinksResult> {
  // The middleware keeps everyone but administrators off this page; an action
  // can be called without opening the page, so it is checked here as well.
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Please sign in again.' }
  const admin = createAdminClient()
  const { data: me } = await admin.from('profiles').select('role, portal_admin').eq('id', user.id).maybeSingle()
  if (!(me?.role === 'admin' || me?.portal_admin === true)) return { error: 'Only an administrator can change the Xero jobs.' }

  if (typeof entityId !== 'string' || !choices || typeof choices !== 'object') return { error: 'Nothing to save.' }
  const { data: entity } = await admin.from('business_entities').select('id, name, xero_tenant_id').eq('id', entityId).maybeSingle()
  if (!entity?.xero_tenant_id) return { error: 'This company is not connected to Xero.' }

  let tracking
  try {
    const token = await getValidXeroToken(entity.xero_tenant_id)
    tracking = await fetchTimesheetTracking(token, entity.xero_tenant_id)
  } catch (e) {
    return { error: `Xero could not be read, so nothing was saved (${e instanceof Error ? e.message.slice(0, 160) : 'no answer'}). Try again in a minute.` }
  }
  const { options } = jobsOf(tracking) // the same rule as the push
  const names = new Map(options.map((o) => [o.id, o.name]))

  const { data: projectRows } = await admin.from('projects').select('id, name')
  const projectNames = new Map(((projectRows ?? []) as any[]).map((p) => [p.id as string, p.name as string]))

  // Merge into the stored row: the other company's links, and this company's
  // links for projects that were not on the page, stay as they are. Written
  // only if nobody else wrote in between (updateJobLinks), else merged again.
  let saved = 0
  let problem: string | null = null
  const { error } = await updateJobLinks(admin, (all) => {
    const mine: Record<string, JobLink> = { ...(all[entityId]?.projects ?? {}) }
    saved = 0
    for (const [projectId, choice] of Object.entries(choices)) {
      if (!projectNames.has(projectId)) continue
      const before = mine[projectId]
      const link: JobLink = {}
      for (const place of WORK_PLACES) {
        const raw = choice?.[place]
        const id = typeof raw === 'string' ? raw.trim() : ''
        if (!id) continue
        let name: string | undefined
        if (id === NO_JOB) name = undefined
        else if (names.has(id)) name = names.get(id)
        else if (before?.[place] === id) name = place === 'workshop' ? before.workshopName : before.siteName // left as it was
        else { problem = `One of the jobs chosen for "${projectNames.get(projectId)}" is not in Xero any more. Reload this page and choose again.`; return null }
        if (place === 'workshop') { link.workshop = id; link.workshopName = name } else { link.site = id; link.siteName = name }
      }
      if (link.workshop !== before?.workshop || link.site !== before?.site) saved++
      if (link.workshop || link.site) mine[projectId] = link
      else delete mine[projectId]
    }
    all[entityId] = { projects: mine, category: categoryMeta(tracking) }
    return all
  })
  if (problem) return { error: problem }
  if (error) return { error }
  revalidatePath('/xero/jobs')
  revalidatePath('/payroll')
  return { saved }
}
