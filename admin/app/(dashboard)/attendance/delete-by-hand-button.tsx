'use client'
import { useState, useTransition } from 'react'
import { Trash2 } from 'lucide-react'
import { deleteByHandHoursAction } from './actions'

/** Delete hours logged by hand, after a confirmation (a duplicate of a clocked day, usually). */
export default function DeleteByHandButton({ id, what }: { id: string; what: string }) {
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  return (
    <>
      <button
        type="button"
        disabled={pending}
        title="Delete these hours"
        onClick={() => {
          if (!window.confirm(`Delete ${what}? This cannot be undone.`)) return
          start(async () => { setError(await deleteByHandHoursAction(id)) })
        }}
        className="inline-flex items-center justify-center h-7 w-7 rounded-lg border text-muted hover:bg-red-50 hover:text-red-600 transition-colors disabled:opacity-50"
        style={{ borderColor: '#ECEAE4' }}
        data-testid="delete-by-hand"
      >
        <Trash2 size={13} />
      </button>
      {error && <span className="text-xs text-red-600">{error}</span>}
    </>
  )
}
