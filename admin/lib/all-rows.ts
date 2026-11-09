/**
 * Read every row of a query, a page at a time. Supabase's API answers at most
 * 1,000 rows per request; a pay period's attendance is well under that today
 * (about 70 rows a fortnight, 7 Nov 2026) but a query that silently stopped at
 * 1,000 would underpay without a word, so the reads that feed payroll page.
 *
 * `make(from, to)` builds the query for one page; it must order by a stable
 * column (id) so pages do not overlap.
 */
export async function allRows<T>(
  make: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; from < 1_000_000; from += pageSize) {
    const { data, error } = await make(from, from + pageSize - 1)
    if (error) throw new Error(error.message)
    rows.push(...(data ?? []))
    if ((data ?? []).length < pageSize) break
  }
  return rows
}
