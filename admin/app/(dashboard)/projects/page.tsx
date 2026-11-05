import { createClient, createAdminClient } from '@/lib/server'
import { PageHeader } from '@/components/ui'
import { labourCost } from '@/lib/labour-cost'
import NewProjectForm from './new-project-form'
import ProjectsClient from './projects-client'
import type { BusinessEntity } from '@/lib/types'

export const dynamic = 'force-dynamic'

export default async function ProjectsPage() {
  const supabase = await createClient()
  const adminClient = createAdminClient()
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' })

  const [projectsRes, entitiesRes, finRes, cost, alertRes] = await Promise.all([
    adminClient
      .from('projects')
      .select('id, name, client, code, address, source, created_by, business_entity_id, status, created_at, budget_hours, start_date, end_date')
      // Active projects first, then by name (secondary sort applied below too).
      .order('status', { ascending: true })
      .order('name'),
    supabase.from('business_entities').select('id, name').eq('status', 'active').order('name'),
    adminClient.from('project_financials').select('project_id, budget_labour_cost'),
    // Actual hours + loaded labour cost per project from approved timesheets
    // (PRD §13 "Actual Labour Cost / Actual Hours"), computed live so it always
    // matches payroll.
    labourCost(adminClient, { from: '2000-01-01', to: today }),
    adminClient.from('settings').select('value').eq('key', 'labour_cost_alert').maybeSingle(),
  ])

  // Projects without their own labour budget fall back to the default from Settings.
  const defaultBudgetRaw = (alertRes.data?.value as any)?.defaultBudget
  const defaultBudget = typeof defaultBudgetRaw === 'number' && defaultBudgetRaw > 0 ? defaultBudgetRaw : null
  const budgetCost = new Map((finRes.data ?? []).map((f: any) => [f.project_id, f.budget_labour_cost == null ? null : Number(f.budget_labour_cost)]))
  const actual = new Map(cost.byProject.map((p) => [p.id, p]))

  // Projects added from the app (0038) show who added them, for review.
  const creatorIds = [...new Set((projectsRes.data ?? []).map((p: any) => p.created_by).filter(Boolean))] as string[]
  const { data: creators } = creatorIds.length
    ? await adminClient.from('profiles').select('id, name').in('id', creatorIds)
    : { data: [] as { id: string; name: string }[] }
  const creatorName = new Map((creators ?? []).map((c: any) => [c.id, c.name as string]))

  // Ensure active projects sort ahead of everything else regardless of the raw
  // status string ordering ('active' < 'archived' happens to hold, but be explicit).
  const projects = (projectsRes.data ?? [])
    .map((p: any) => ({
      ...p,
      budget_hours: p.budget_hours == null ? null : Number(p.budget_hours),
      budget_labour_cost: budgetCost.get(p.id) ?? defaultBudget,
      budget_is_default: budgetCost.get(p.id) == null && defaultBudget != null,
      actual_hours: actual.get(p.id)?.hours ?? 0,
      actual_labour_cost: actual.get(p.id)?.cost ?? 0,
      added_by: p.source === 'app' ? (creatorName.get(p.created_by) ?? 'a worker') : null,
    }))
    .sort((a: any, b: any) => {
      const rank = (s: string) => (s === 'active' ? 0 : 1)
      return rank(a.status) - rank(b.status) || String(a.name).localeCompare(String(b.name))
    })
  const entities = (entitiesRes.data ?? []) as BusinessEntity[]
  const activeCount = projects.filter((p: any) => p.status === 'active').length

  return (
    <div>
      <PageHeader
        title="Projects"
        subtitle={`${activeCount} active`}
        action={<NewProjectForm entities={entities} />}
      />

      <ProjectsClient entities={entities} projects={projects as any} />
    </div>
  )
}
