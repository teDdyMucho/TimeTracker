/**
 * Which Xero job each project's hours go to.
 *
 * Xero payroll timesheets carry a "tracking item" per line: an option of the
 * tracking category the organisation chose for timesheets ("Job" in Build
 * One's Xero, "Location" in ARKO's, where every job has a "Factory" and an
 * "Off-site" option). Until 7 Nov 2026 the push sent every line with the
 * FIRST option of that category, so all hours landed on one job — "Armin
 * Street" for ARKO — and the office re-allocated them by hand in Xero.
 *
 * Now each project is linked to an option, separately for workshop hours and
 * site hours, and separately for each company's Xero (an ARKO employee who
 * works on a Build One project is paid through ARKO's Xero, so that project
 * needs a job in ARKO's Xero too). The push splits each person's hours by
 * project and place and sends one line per pay band and job.
 *
 * The links live in one `settings` row (key `xero_job_links`), edited on
 * Xero → Project jobs. Only saved links are used by a push: a suggestion by
 * name is never sent to Xero until someone saves it.
 *
 * Nothing here imports Next or Supabase, so it runs in tests as it is.
 */

export type WorkPlace = 'workshop' | 'site'
export const WORK_PLACES: WorkPlace[] = ['workshop', 'site']

/** The settings row that holds every link. */
export const JOB_LINKS_KEY = 'xero_job_links'
/** A saved choice of "send these hours without a job". */
export const NO_JOB = 'none'

export interface JobOption { id: string; name: string }

/**
 * Which jobs a company's Xero offers for timesheets, and whether every line
 * must carry one from the first send. The named payroll category's active
 * options when it has any; otherwise the first Accounting category's, used
 * only if Xero asks for a job. One rule, shared by the push, the Project jobs
 * page and its save action.
 */
export function jobsOf(t: { options: JobOption[]; fallbackOptions: JobOption[]; required: boolean } | null | undefined): { options: JobOption[]; upFront: boolean } {
  if (!t) return { options: [], upFront: false }
  if (t.options.length > 0) return { options: t.options, upFront: t.required }
  return { options: t.fallbackOptions, upFront: false }
}

/** One project's link in one company's Xero. A missing side has not been chosen yet. */
export interface JobLink {
  workshop?: string
  site?: string
  /** The option's name when it was saved: shown if Xero cannot be read, and to spot a renamed or removed option. */
  workshopName?: string
  siteName?: string
}

export interface EntityJobLinks {
  /** project id → link */
  projects: Record<string, JobLink>
  /**
   * The tracking category the jobs come from, as Xero last reported it.
   * `tracked`: payroll names a category, so every line carries a job.
   * `hasJobs`: there are options to choose from at all (false = this Xero
   * has no tracking category with active options; lines go without a job
   * and nothing needs choosing).
   */
  category?: { id: string | null; name: string | null; tracked: boolean; hasJobs: boolean; at: string }
}

/** entity id → that company's links */
export type JobLinksValue = Record<string, EntityJobLinks>

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

/** Read the stored row, whatever shape it is in: anything unreadable counts as "not chosen". */
export function readJobLinks(value: unknown): JobLinksValue {
  const out: JobLinksValue = {}
  if (!isObject(value)) return out
  for (const [entityId, raw] of Object.entries(value)) {
    if (!isObject(raw)) continue
    const projects: Record<string, JobLink> = {}
    if (isObject(raw.projects)) {
      for (const [projectId, l] of Object.entries(raw.projects)) {
        if (!isObject(l)) continue
        const link: JobLink = {}
        const w = text(l.workshop); const s = text(l.site)
        if (w) { link.workshop = w; link.workshopName = text(l.workshopName) }
        if (s) { link.site = s; link.siteName = text(l.siteName) }
        if (link.workshop || link.site) projects[projectId] = link
      }
    }
    const c = isObject(raw.category) ? raw.category : null
    out[entityId] = {
      projects,
      category: c ? { id: text(c.id) ?? null, name: text(c.name) ?? null, tracked: c.tracked === true, hasJobs: c.hasJobs === true, at: text(c.at) ?? '' } : undefined,
    }
  }
  return out
}

/** Where one part of a day's hours goes in Xero. */
export type JobTarget =
  | { kind: 'job'; id: string }
  /** Chosen on purpose: send without a job. */
  | { kind: 'none' }
  /** Nothing chosen, or the chosen option is no longer one Xero offers. */
  | { kind: 'unlinked'; gone?: string }

/**
 * Resolve a project and place against the saved links and the options Xero
 * offers NOW. An option that was saved and has since been archived or removed
 * in Xero counts as unlinked, with its old name, so the office is told to
 * choose again instead of Xero rejecting the timesheet.
 */
export function resolveJob(
  links: Record<string, JobLink> | undefined,
  optionIds: Set<string>,
  projectId: string | null,
  place: WorkPlace,
): JobTarget {
  const link = projectId ? links?.[projectId] : undefined
  const id = link?.[place]
  if (!id) return { kind: 'unlinked' }
  if (id === NO_JOB) return { kind: 'none' }
  if (!optionIds.has(id)) return { kind: 'unlinked', gone: (place === 'workshop' ? link?.workshopName : link?.siteName) ?? 'a job that is no longer in Xero' }
  return { kind: 'job', id }
}

// ── Splitting hours ──────────────────────────────────────────────────────────

/**
 * Share `totalCents` between weights so the shares add up to exactly the
 * total (largest remainder). Hours are sent to Xero to two decimals; rounding
 * each share by itself would lose or invent a hundredth of an hour, and the
 * timesheet total would no longer equal the pay run's.
 */
export function splitCents(totalCents: number, weights: number[]): number[] {
  const n = weights.length
  if (n === 0) return []
  const total = Math.max(0, Math.round(totalCents))
  const w = weights.map((x) => Math.max(0, Math.round(x * 100)))
  const sum = w.reduce((a, b) => a + b, 0)
  if (sum === 0) return w.map((_, i) => (i === 0 ? total : 0))
  const shares = w.map((x) => Math.floor((total * x) / sum))
  let rest = total - shares.reduce((a, b) => a + b, 0)
  const order = w
    .map((x, i) => ({ i, rem: (total * x) % sum }))
    .sort((a, b) => b.rem - a.rem || a.i - b.i)
  for (let k = 0; rest > 0 && k < order.length; k++, rest--) shares[order[k].i]++
  return shares
}

// ── Suggestions by name ──────────────────────────────────────────────────────

const ABBREVIATIONS: Record<string, string> = {
  rd: 'road', st: 'street', ave: 'avenue', av: 'avenue', cres: 'crescent', cr: 'crescent',
  ct: 'court', dr: 'drive', pl: 'place', hwy: 'highway', pde: 'parade', mgmt: 'management',
}
/** Words that say nothing about WHICH job it is: street types, the two places, the company names. */
const GENERIC = new Set([
  'road', 'street', 'avenue', 'crescent', 'court', 'drive', 'place', 'highway', 'parade',
  'house', 'the', 'at', 'and', 'of', 'for', 'project', 'projects',
  'factory', 'workshop', 'offsite', 'off', 'site', 'onsite',
  'arko', 'joinery', 'build', 'one', 'pty', 'ltd',
])

/** The words of a project or option name that identify the job. */
export function jobWords(name: string): string[] {
  const words = name
    .toLowerCase()
    .replace(/['’`]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => ABBREVIATIONS[w] ?? w)
    .filter((w) => !GENERIC.has(w))
  return [...new Set(words)]
}

/** Which place an option is for, going by its name ("… Factory", "… Off-site"). */
export function optionPlace(name: string): WorkPlace | 'any' {
  if (/off[\s-]?site/i.test(name)) return 'site'
  if (/\b(factory|workshop)\b/i.test(name)) return 'workshop'
  return 'any'
}

/**
 * The option a project most likely belongs to, or null when nothing fits or
 * two different jobs fit equally well. A suggestion only: it is shown for the
 * office to check and is not used by a push until it is saved.
 *
 * A job fits when every identifying word of the option is in the project
 * name, or the other way round ("14 Raleigh St Windsor" ↔ "Raleigh St Windsor
 * Factory", "Cotham Rd" ↔ "Cotham Road, Kew Factory").
 */
export function suggestOption(projectName: string, place: WorkPlace, options: JobOption[]): JobOption | null {
  const p = jobWords(projectName)
  if (p.length === 0) return null
  const scored: { option: JobOption; words: string; score: number }[] = []
  for (const option of options) {
    const o = jobWords(option.name)
    if (o.length === 0) continue
    const common = o.filter((w) => p.includes(w)).length
    if (common === 0) continue
    if (common !== o.length && common !== p.length) continue
    scored.push({ option, words: [...o].sort().join(' '), score: (2 * common) / (o.length + p.length) })
  }
  if (scored.length === 0) return null
  const best = Math.max(...scored.map((s) => s.score))
  const top = scored.filter((s) => s.score === best)
  // Two different jobs fit equally well ("4 Dinsdale Road" and "4A Dinsdale Road"): say nothing.
  if (new Set(top.map((s) => s.words)).size > 1) return null
  const rank = (s: { option: JobOption }) => {
    const k = optionPlace(s.option.name)
    return k === place ? 0 : k === 'any' ? 1 : 2
  }
  return [...top].sort((a, b) => rank(a) - rank(b) || a.option.name.localeCompare(b.option.name))[0].option
}

/** "workshop" → "workshop hours", for messages. */
export const placeLabel = (place: WorkPlace) => (place === 'workshop' ? 'workshop' : 'site')
