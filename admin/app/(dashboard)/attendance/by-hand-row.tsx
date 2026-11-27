import { CheckCircle2, XCircle } from 'lucide-react'
import { approveByHandHoursAction, rejectByHandHoursAction } from './actions'
import DeleteByHandButton from './delete-by-hand-button'

export interface ByHandRow {
  id: string
  profile_id: string
  work_date: string
  work_location: string
  hours: number
  status: 'submitted' | 'approved' | 'rejected' | 'locked' | string
  created_at: string
  profiles?: { name?: string | null; email?: string | null } | null
  projects?: { name?: string | null } | null
  business_entities?: { name?: string | null } | null
}

const hrs = (n: number) => {
  const total = Math.round(n * 60)
  if (total < 60) return `${total} min`
  const h = Math.floor(total / 60), m = total % 60
  return m > 0 ? `${h}h ${m}m` : `${h}h`
}

/**
 * One row of the Attendance table for hours logged by hand on the phone
 * ("Log hours": no clock-in, no photo, no location). Reviewed like a clock
 * session — approve, reject, or delete a duplicate — so the hours reach the
 * pay run, or are rejected, instead of staying "submitted" unseen.
 */
export default function ByHandRowView({
  row, isAdmin, formatDate, clockedSameDay, ot, fmtWhen,
}: {
  row: ByHandRow
  isAdmin: boolean
  formatDate: (iso: string) => string
  /** "06:41 am – 03:06 pm" of the clock sessions the same person has that day, when there are any. */
  clockedSameDay: string[]
  ot: { status: string; approver: string | null; decidedAt: string | null } | null
  fmtWhen: (iso: string) => string
}) {
  const status = row.status === 'locked' ? 'approved' : row.status
  const what = `${hrs(Number(row.hours))} logged by ${row.profiles?.name ?? 'the worker'} for ${formatDate(row.work_date)}`
  return (
    <tr className="hover:bg-slate-50/60 transition-colors" data-testid="by-hand-row" data-id={row.id}>
      <td className="py-3 pr-3">
        <div className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center text-slate-400 text-xs font-bold" title="Logged by hand: no photo">
          {(row.profiles?.name || 'E').charAt(0).toUpperCase()}
        </div>
      </td>
      <td className="py-3 pr-4">
        <p className="font-semibold text-ink">{row.profiles?.name ?? '—'}</p>
        <p className="text-muted text-xs">{row.profiles?.email ?? ''}</p>
      </td>
      <td className="py-3 pr-4 text-xs text-muted whitespace-nowrap">{row.business_entities?.name ?? '—'}</td>
      <td className="py-3 pr-4 text-muted whitespace-nowrap text-xs">{formatDate(row.work_date)}</td>
      <td className="py-3 pr-4 font-medium text-ink">{row.projects?.name ?? '—'}</td>
      <td className="py-3 pr-4 whitespace-nowrap text-xs text-muted">{row.work_location === 'site' ? 'Site' : 'Factory'}</td>
      <td className="py-3 pr-4 whitespace-nowrap">
        {status === 'approved' ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: '#15803D' }}>
            <span className="w-2 h-2 rounded-full" style={{ background: '#16A34A' }} /> Approved
          </span>
        ) : status === 'rejected' ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: '#DC2626' }}>
            <span className="w-2 h-2 rounded-full" style={{ background: '#DC2626' }} /> Rejected
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: '#B45309' }}>
            <span className="w-2 h-2 rounded-full" style={{ background: '#D97706' }} /> Pending
          </span>
        )}
      </td>
      <td className="py-3 pr-4 text-xs text-muted whitespace-nowrap" colSpan={2}>
        No clock-in: logged by hand on the phone
      </td>
      <td className="py-3 pr-4 font-semibold text-ink whitespace-nowrap text-xs">
        {hrs(Number(row.hours))}
        <span title="Entered through “Log hours” on the phone, without clocking in" className="ml-2 inline-block rounded-full bg-amber-50 text-amber-700 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide align-middle">
          by hand
        </span>
        {clockedSameDay.length > 0 && (
          <div className="font-normal text-amber-700 mt-1 whitespace-normal" data-testid="by-hand-duplicate">
            Also clocked {clockedSameDay.join(' and ')} that day — check it is not the same shift twice.
          </div>
        )}
        {ot && (
          <div className="font-normal text-muted mt-1">
            OT {ot.status}{ot.approver ? ` · ${ot.approver}` : ''}{ot.decidedAt ? ` · ${fmtWhen(ot.decidedAt)}` : ot.status === 'pending' ? ' · awaiting' : ''}
          </div>
        )}
      </td>
      <td className="py-3 max-w-[200px]"><span className="text-slate-300 text-xs">&mdash;</span></td>
      <td className="py-3">
        <div className="flex gap-1.5 items-center justify-end flex-nowrap">
          {isAdmin && row.status !== 'locked' && <DeleteByHandButton id={row.id} what={what} />}
          {status === 'submitted' ? (
            <>
              <form action={approveByHandHoursAction}>
                <input type="hidden" name="id" value={row.id} />
                <button type="submit" className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-semibold text-white transition-colors whitespace-nowrap" style={{ background: '#1C1A16' }}>
                  <CheckCircle2 size={13} /> Approve
                </button>
              </form>
              <form action={rejectByHandHoursAction}>
                <input type="hidden" name="id" value={row.id} />
                <button type="submit" className="inline-flex items-center gap-1 h-7 px-3 rounded-lg text-xs font-semibold text-white bg-red-500 hover:bg-red-600 transition-colors whitespace-nowrap">
                  <XCircle size={13} /> Reject
                </button>
              </form>
            </>
          ) : row.status === 'locked' ? (
            <span className="text-slate-300 text-xs">Paid</span>
          ) : (
            <form action={status === 'approved' ? rejectByHandHoursAction : approveByHandHoursAction}>
              <input type="hidden" name="id" value={row.id} />
              <button type="submit" className="inline-flex items-center h-7 px-3 rounded-lg text-xs font-medium border text-muted hover:bg-slate-50 transition-colors whitespace-nowrap" style={{ borderColor: '#ECEAE4' }}>
                {status === 'approved' ? 'Reject instead' : 'Approve instead'}
              </button>
            </form>
          )}
        </div>
      </td>
    </tr>
  )
}
