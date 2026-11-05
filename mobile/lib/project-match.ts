/**
 * Duplicate check for projects added from the app (Chanelle, 30 Oct 2026):
 * "checks whether a project with a similar name or address already exists".
 * Pure module (no React Native imports) so it is unit tested with plain Node.
 *
 * The server refuses only an EXACT duplicate (same `projectKey`, migration
 * 0038 `guard_project_insert`); everything below that is a warning the worker
 * reviews before choosing an existing project or adding anyway.
 */

export interface MatchableProject {
  id: string;
  name: string;
  client?: string | null;
  address?: string | null;
  status?: string;
}

export type MatchReason =
  | 'same_name'
  | 'similar_name'
  | 'same_address'
  | 'similar_address'
  | 'name_matches_address';

export interface ProjectMatch<T extends MatchableProject> {
  project: T;
  reason: MatchReason;
  /** 0–1; 1 = identical after normalisation. */
  score: number;
}

export const SIMILAR_NAME_THRESHOLD = 0.6;
export const SIMILAR_ADDRESS_THRESHOLD = 0.7;
export const CROSS_THRESHOLD = 0.75;
/** Names shorter than this are not checked (nothing sensible to compare). */
export const MIN_NAME_LENGTH = 3;

/**
 * Same rule as the database's `project_key` (0038): lower case, and any run of
 * spaces or punctuation counts as ONE separator. Separators are not deleted, so
 * "1/2 Smith St" and "12 Smith St" stay different. Two names with the same key
 * are the same project and the server refuses the second.
 */
export function projectKey(s: string | null | undefined): string {
  const k = (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return k || (s ?? '').trim().toLowerCase();
}

/**
 * Letters and digits only. For measuring how ALIKE two strings are, where
 * "1/2 Smith St" and "12 Smith St" should count as very close (a warning the
 * worker looks at) — not for deciding they are the same.
 */
function compactKey(s: string | null | undefined): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

const ABBREVIATIONS: Record<string, string> = {
  st: 'street', rd: 'road', ave: 'avenue', av: 'avenue', dr: 'drive', ct: 'court', pl: 'place',
  cres: 'crescent', cr: 'crescent', hwy: 'highway', ln: 'lane', tce: 'terrace', pde: 'parade',
  blvd: 'boulevard', bvd: 'boulevard', cct: 'circuit', gr: 'grove', sq: 'square', esp: 'esplanade',
};

/** Lower-case words, with common street abbreviations expanded so "St" and "Street" agree. */
export function tokens(s: string | null | undefined): string[] {
  return (s ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((t) => ABBREVIATIONS[t] ?? t);
}

function bigrams(key: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < key.length - 1; i++) {
    const b = key.slice(i, i + 2);
    m.set(b, (m.get(b) ?? 0) + 1);
  }
  return m;
}

/** Dice coefficient over character bigrams of the normalised keys (0–1). */
export function bigramSimilarity(a: string, b: string): number {
  const ka = compactKey(a);
  const kb = compactKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  if (ka.length < 2 || kb.length < 2) return 0;
  const ba = bigrams(ka);
  const bb = bigrams(kb);
  let common = 0;
  for (const [g, n] of ba) common += Math.min(n, bb.get(g) ?? 0);
  return (2 * common) / (ka.length - 1 + kb.length - 1);
}

/** Jaccard overlap of the word sets (0–1). */
export function tokenSimilarity(a: string, b: string): number {
  const ta = new Set(tokens(a));
  const tb = new Set(tokens(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common / (ta.size + tb.size - common);
}

/**
 * How alike two strings are (0–1): the better of bigram and word overlap, and
 * at least 0.8 when one normalised key contains the other and is a fair part
 * of it (so "14 Raleigh St Windsor" matches "14 Raleigh St Windsor
 * (Carpentry)", but "Admin" does not match "Project Management/ Admin").
 */
export function similarity(a: string, b: string): number {
  const ka = compactKey(a);
  const kb = compactKey(b);
  if (!ka || !kb) return 0;
  if (ka === kb) return 1;
  let s = Math.max(bigramSimilarity(a, b), tokenSimilarity(a, b));
  const shorter = ka.length <= kb.length ? ka : kb;
  const longer = ka.length <= kb.length ? kb : ka;
  if (shorter.length >= 5 && longer.includes(shorter) && shorter.length / longer.length >= 0.4) s = Math.max(s, 0.8);
  return s;
}

const REASON_RANK: Record<MatchReason, number> = {
  same_name: 5,
  same_address: 4,
  name_matches_address: 3,
  similar_name: 2,
  similar_address: 1,
};

/**
 * Existing projects that look like the one being typed. One entry per project
 * (its strongest reason), strongest first. Empty name = no matches.
 */
export function findSimilarProjects<T extends MatchableProject>(
  projects: T[],
  name: string,
  address?: string | null,
): ProjectMatch<T>[] {
  const nameKey = projectKey(name);
  if (compactKey(name).length < MIN_NAME_LENGTH) return [];
  const addr = (address ?? '').trim();
  const addrKey = projectKey(addr);

  const out: ProjectMatch<T>[] = [];
  for (const p of projects) {
    const candidates: ProjectMatch<T>[] = [];
    const add = (reason: MatchReason, score: number) => candidates.push({ project: p, reason, score });

    // name vs name
    const pKey = projectKey(p.name);
    if (pKey && pKey === nameKey) add('same_name', 1);
    else {
      const s = similarity(name, p.name);
      if (s >= SIMILAR_NAME_THRESHOLD) add('similar_name', s);
    }

    // address vs address
    const pAddrKey = projectKey(p.address);
    if (addrKey && pAddrKey) {
      if (addrKey === pAddrKey) add('same_address', 1);
      else {
        const s = similarity(addr, p.address ?? '');
        if (s >= SIMILAR_ADDRESS_THRESHOLD) add('similar_address', s);
      }
    }

    // typed name vs existing address, typed address vs existing name
    // (people often name a job by its street address)
    if (pAddrKey) {
      const s = similarity(name, p.address ?? '');
      if (s >= CROSS_THRESHOLD) add('name_matches_address', s);
    }
    if (addrKey) {
      const s = similarity(addr, p.name);
      if (s >= CROSS_THRESHOLD) add('name_matches_address', s);
    }

    if (candidates.length) {
      candidates.sort((a, b) => b.score - a.score || REASON_RANK[b.reason] - REASON_RANK[a.reason]);
      out.push(candidates[0]);
    }
  }
  out.sort((a, b) => b.score - a.score || REASON_RANK[b.reason] - REASON_RANK[a.reason]);
  return out;
}

export function describeReason(reason: MatchReason): string {
  switch (reason) {
    case 'same_name': return 'Same name';
    case 'similar_name': return 'Similar name';
    case 'same_address': return 'Same address';
    case 'similar_address': return 'Similar address';
    case 'name_matches_address': return 'Matches an address';
  }
}
