/**
 * Admin-controlled notification switches (dashboard Settings → Notifications,
 * migration 0038). The server gates its own pushes; the phone reads the same
 * `settings` row (key `notifications`) for the reminders it schedules locally.
 * Pure module: no React Native imports, so it can be unit tested with Node.
 *
 * Keep the keys and defaults in step with `admin/lib/notification-settings.ts`.
 */

export interface NotificationSettings {
  /** 6:50 / 7:10 am "have you clocked in?" on work days. */
  clock_in_reminders: boolean;
  /** 2:55 pm "clock out by 3:06" for people on the standard auto clock-out. */
  clock_out_reminder: boolean;
  /** 5:00 pm end-of-day reminder (server "no hours logged" push + the phone's "log your hours"). */
  end_of_day_missing: boolean;
}

export const NOTIFICATION_DEFAULTS: NotificationSettings = {
  clock_in_reminders: true,
  clock_out_reminder: true,
  end_of_day_missing: false,
};

/** The stored row with the phone-relevant switches filled in; anything missing takes its default. */
export function normalizeNotificationSettings(raw: unknown): NotificationSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pick = (k: keyof NotificationSettings) => (typeof r[k] === 'boolean' ? (r[k] as boolean) : NOTIFICATION_DEFAULTS[k]);
  return {
    clock_in_reminders: pick('clock_in_reminders'),
    clock_out_reminder: pick('clock_out_reminder'),
    end_of_day_missing: pick('end_of_day_missing'),
  };
}
