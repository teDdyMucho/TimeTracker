/**
 * Notification switches (Chanelle, 30 Oct 2026: "enable or disable specific
 * notifications"). One `settings` row, key `notifications`, holds
 * `{ [switch]: boolean }`. The database gate (0038 `notification_switch`) maps
 * each inbox-row type to one of these keys and drops rows whose switch is off;
 * the phone reads the same row for its local reminders (app 7.9+).
 *
 * Keep the keys in step with `notification_switch()` in migration 0038 and
 * with `mobile/lib/notification-policy.ts`.
 */

export type NotificationAudience = 'workers' | 'office'

export interface NotificationSwitch {
  key: string
  audience: NotificationAudience
  label: string
  detail: string
  /** Value used when the row or key is missing. */
  default: boolean
  /** Set when the phone has to honour it too (local reminders), with the app version that does. */
  needsApp?: string
}

export const NOTIFICATION_SWITCHES: NotificationSwitch[] = [
  // ── Workers' phones ────────────────────────────────────────────────────────
  {
    key: 'clock_in_reminders',
    audience: 'workers',
    label: 'Morning clock-in reminders',
    detail: '6:50 and 7:10 am on work days, until the worker clocks in.',
    default: true,
    needsApp: '7.9',
  },
  {
    key: 'clock_out_reminder',
    audience: 'workers',
    label: 'Afternoon clock-out reminder',
    detail: '2:55 pm "clock out by 3:06" for people on the standard auto clock-out.',
    default: true,
    needsApp: '7.9',
  },
  {
    key: 'end_of_day_missing',
    audience: 'workers',
    label: 'End-of-day "no hours logged" reminder',
    detail: '5:00 pm on work days, only to workers with no clock-in that day (and not on leave).',
    default: false,
    needsApp: '7.9',
  },
  {
    key: 'auto_clock_out',
    audience: 'workers',
    label: 'Automatic clock-out notice',
    detail: '"You were clocked out automatically" when the 3:06 pm rule or a personal limit closes a session.',
    default: true,
  },
  {
    key: 'office_messages',
    audience: 'workers',
    label: 'Messages from the office',
    detail: 'A reply or message sent from Messages in the dashboard.',
    default: true,
  },
  {
    key: 'request_updates',
    audience: 'workers',
    label: 'Request confirmations and outcomes',
    detail: 'Leave, overtime and attendance: "submitted", "approved" and "rejected".',
    default: true,
  },
  // ── Office: admins and supervisors ─────────────────────────────────────────
  {
    key: 'missing_hours_summary',
    audience: 'office',
    label: 'End-of-day summary of who has no hours',
    detail: '5:00 pm on work days: "3 workers with no hours today: …".',
    default: false,
  },
  {
    key: 'auto_clock_out_team',
    audience: 'office',
    label: 'A worker was clocked out automatically',
    detail: 'One alert per automatic clock-out, so hours can be checked before payroll.',
    default: true,
  },
  {
    key: 'worker_messages',
    audience: 'office',
    label: 'New message from a worker',
    detail: 'Sent from Messages in the app.',
    default: true,
  },
  {
    key: 'requests',
    audience: 'office',
    label: 'Leave and overtime requests',
    detail: 'A new request from a worker, including the Approve / Reject push for overtime.',
    default: true,
  },
  {
    key: 'project_added',
    audience: 'office',
    label: 'A worker added a project from the app',
    detail: 'So the office can check the name, address and company on the Projects page.',
    default: true,
  },
  {
    key: 'payroll_alerts',
    audience: 'office',
    label: 'Payroll and Xero alerts',
    detail: 'Pay run ready for review, pay period ended, Xero push failed or partly sent, labour cost over budget.',
    default: true,
  },
]

export type NotificationSettings = Record<string, boolean>

/** The stored row with every known switch filled in (unknown keys dropped). */
export function normalizeNotificationSettings(raw: unknown): NotificationSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: NotificationSettings = {}
  for (const s of NOTIFICATION_SWITCHES) out[s.key] = typeof r[s.key] === 'boolean' ? (r[s.key] as boolean) : s.default
  return out
}

/** Switches read from a form: a checkbox named `sw_<key>` per switch. */
export function notificationSettingsFromForm(formData: FormData): NotificationSettings {
  const out: NotificationSettings = {}
  for (const s of NOTIFICATION_SWITCHES) out[s.key] = formData.get(`sw_${s.key}`) === 'on'
  return out
}
