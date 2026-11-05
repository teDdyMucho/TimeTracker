import * as Notifications from 'expo-notifications';
import { SchedulableTriggerInputTypes } from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';

const REMINDER_KEY = 'clockOutReminderIds';
const DAILY_KEY = 'dailyTimesheetReminderId';

/**
 * End-of-day reminder (TV9): 2:55 pm device-local. Anyone still clocked in at
 * 3:06 pm without an overtime request is clocked out automatically by the
 * server at 3:06 pm; the clock-in is kept (0039, 4 Nov 2026).
 */
export const CLOCK_OUT_REMINDERS: { hour: number; minute: number }[] = [
  { hour: 14, minute: 55 },
];

/** TV8: no notifications on Saturday or Sunday (JS getDay: 0 = Sunday, 6 = Saturday). */
export const isWeekend = (d: Date): boolean => d.getDay() === 0 || d.getDay() === 6;

/** Ask for notification permission (no-op if already granted). Returns true if allowed. */
export async function ensureNotifPermission(): Promise<boolean> {
  const { status } = await Notifications.getPermissionsAsync();
  if (status === 'granted') return true;
  const req = await Notifications.requestPermissionsAsync();
  return req.status === 'granted';
}

/**
 * Schedule the 2:55 pm "clock out by 3:06" reminder for the day of this
 * clock-in. Fires even if the app is closed; cancelled on clock-out. Replaces
 * any existing reminder. A time already past (a clock-in at 4 pm) is skipped,
 * and nothing is scheduled on a Saturday or Sunday (TV8). Returns true if
 * scheduled.
 */
export async function scheduleClockOutReminder(clockedInAtISO: string): Promise<boolean> {
  try {
    if (!(await ensureNotifPermission())) return false;
    await cancelClockOutReminder();

    const clockIn = new Date(clockedInAtISO);
    if (isWeekend(clockIn)) return false;
    const ids: string[] = [];
    for (const r of CLOCK_OUT_REMINDERS) {
      const fireAt = new Date(clockIn);
      fireAt.setHours(r.hour, r.minute, 0, 0);
      if (fireAt.getTime() <= Date.now() + 1000) continue;
      const id = await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Clock out by 3:06 pm',
          body: `It's ${formatClock(r.hour, r.minute)}. If you've finished, clock out now. Still clocked in at 3:06 pm with no overtime request = clocked out automatically at 3:06 pm.`,
          sound: true,
        },
        // A trigger without `type` matches no parser in expo-notifications and
        // means "fire now" — this reminder used to go off at the moment of clock-in.
        trigger: { type: SchedulableTriggerInputTypes.DATE, date: fireAt },
      });
      ids.push(id);
    }
    await SecureStore.setItemAsync(REMINDER_KEY, JSON.stringify(ids));
    return ids.length > 0;
  } catch (e) {
    console.warn('[notify] schedule failed', e);
    return false;
  }
}

/** Cancel pending clock-out reminders (called on clock-out). */
export async function cancelClockOutReminder(): Promise<void> {
  try {
    const raw = await SecureStore.getItemAsync(REMINDER_KEY);
    if (raw) {
      // Older builds stored a single id as a bare string.
      let ids: string[] = [];
      try { ids = JSON.parse(raw); } catch { ids = [raw]; }
      for (const id of ids) await Notifications.cancelScheduledNotificationAsync(id);
      await SecureStore.deleteItemAsync(REMINDER_KEY);
    }
  } catch (e) {
    console.warn('[notify] cancel failed', e);
  }
}

function formatClock(hour: number, minute: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** 5:00 pm "log your hours" reminder, Monday to Friday only (TV8). */
export async function scheduleDailyTimesheetReminder(): Promise<void> {
  try {
    if (!(await ensureNotifPermission())) return;
    await cancelDailyTimesheetReminder();
    const ids: string[] = [];
    // expo weekday: 1 = Sunday … 7 = Saturday → Monday (2) to Friday (6).
    for (const weekday of [2, 3, 4, 5, 6]) {
      const id = await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Log your hours',
          body: "Don't forget to log today's hours before you finish up.",
          sound: true,
        },
        trigger: { type: SchedulableTriggerInputTypes.WEEKLY, weekday, hour: 17, minute: 0 },
      });
      ids.push(id);
    }
    await SecureStore.setItemAsync(DAILY_KEY, JSON.stringify(ids));
  } catch (e) {
    console.warn('[notify] daily reminder failed', e);
  }
}

export async function cancelDailyTimesheetReminder(): Promise<void> {
  try {
    const raw = await SecureStore.getItemAsync(DAILY_KEY);
    if (raw) {
      // Older builds stored a single id as a bare string.
      let ids: string[] = [];
      try { ids = JSON.parse(raw); } catch { ids = [raw]; }
      for (const id of ids) await Notifications.cancelScheduledNotificationAsync(id);
      await SecureStore.deleteItemAsync(DAILY_KEY);
    }
  } catch (e) {
    console.warn('[notify] cancel daily failed', e);
  }
}

// ── Morning clock-in reminders (client request, 23 Sep 2026) ─────────────────
//
// Two alerts, 6:50 AM and 7:10 AM, in the PHONE's local time — the OS resolves
// the hour, so each worker gets it at 6:50 wherever they are, and it fires with
// no signal. Scheduled as one-off notifications for the next CLOCK_IN_HORIZON_DAYS
// days (topped up every time the app opens) rather than one repeating trigger,
// so that clocking in cancels TODAY's remaining alerts — nobody gets "have you
// forgotten to clock in?" at 7:10 after clocking in at 6:58.

export interface ClockInReminder { hour: number; minute: number; title: string; body: string }

/** Wording is the client's, verbatim. */
export const CLOCK_IN_REMINDERS: ClockInReminder[] = [
  {
    hour: 6, minute: 50,
    title: 'Morning team, 10 minutes to go',
    body: 'Clock in when you arrive so your hours are recorded correctly.',
  },
  {
    hour: 7, minute: 10,
    title: "It's 7:10am, just checking you haven't forgotten to clock in",
    body: "Clock in straight away, or message the office if you're late or away.",
  },
];

/** Days the reminders fire — JS getDay(): 0 = Sunday … 6 = Saturday. Monday to Friday (TV8: nothing at weekends). */
export const CLOCK_IN_REMINDER_DAYS: number[] = [1, 2, 3, 4, 5];

/** How many days ahead to keep scheduled. iOS allows 64 pending local notifications. */
export const CLOCK_IN_HORIZON_DAYS = 14;

const CLOCK_IN_KEY = 'timevera.clockInReminders';

/** date (YYYY-MM-DD, local) → scheduled ids. An EMPTY array means "handled" (cancelled / passed), so the day is never re-armed. */
type ClockInSchedule = Record<string, string[]>;

const localDateKey = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

async function readClockInSchedule(): Promise<ClockInSchedule> {
  try {
    const raw = await AsyncStorage.getItem(CLOCK_IN_KEY);
    return raw ? (JSON.parse(raw) as ClockInSchedule) : {};
  } catch {
    return {};
  }
}

async function writeClockInSchedule(map: ClockInSchedule): Promise<void> {
  try {
    await AsyncStorage.setItem(CLOCK_IN_KEY, JSON.stringify(map));
  } catch {
    // best-effort
  }
}

/**
 * Make sure the next CLOCK_IN_HORIZON_DAYS days of morning reminders are
 * scheduled. Safe to call on every app open: days already scheduled (or
 * handled) are skipped, past days are pruned. Returns how many notifications
 * were newly scheduled.
 */
export async function syncClockInReminders(
  opts: { now?: Date; days?: number[]; horizonDays?: number } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const days = opts.days ?? CLOCK_IN_REMINDER_DAYS;
  const horizon = opts.horizonDays ?? CLOCK_IN_HORIZON_DAYS;
  try {
    if (!(await ensureNotifPermission())) return 0;
    const map = await readClockInSchedule();
    const todayKey = localDateKey(now);

    // Prune days that have passed.
    for (const k of Object.keys(map)) if (k < todayKey) delete map[k];

    let scheduled = 0;
    for (let i = 0; i < horizon; i++) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
      const key = localDateKey(day);
      if (key in map) continue;                 // already scheduled, or handled
      if (!days.includes(day.getDay())) continue;

      const ids: string[] = [];
      for (const r of CLOCK_IN_REMINDERS) {
        const fireAt = new Date(day.getFullYear(), day.getMonth(), day.getDate(), r.hour, r.minute, 0, 0);
        if (fireAt.getTime() <= now.getTime()) continue; // this one's time has already passed today
        const id = await Notifications.scheduleNotificationAsync({
          content: { title: r.title, body: r.body, sound: true },
          trigger: { type: SchedulableTriggerInputTypes.DATE, date: fireAt },
        });
        ids.push(id);
        scheduled++;
      }
      // Record the day even if nothing was scheduled (all times passed) so it
      // isn't reconsidered on the next sync today.
      map[key] = ids;
    }
    await writeClockInSchedule(map);
    return scheduled;
  } catch (e) {
    console.warn('[notify] clock-in reminders sync failed', e);
    return 0;
  }
}

/** Called on clock-in: drop today's remaining morning reminders and mark the day handled. */
export async function cancelTodayClockInReminders(now: Date = new Date()): Promise<void> {
  try {
    const map = await readClockInSchedule();
    const key = localDateKey(now);
    for (const id of map[key] ?? []) await Notifications.cancelScheduledNotificationAsync(id);
    map[key] = [];
    await writeClockInSchedule(map);
  } catch (e) {
    console.warn('[notify] cancel today clock-in reminders failed', e);
  }
}

/** Called on sign-out / notifications switched off: remove every pending morning reminder. */
export async function cancelAllClockInReminders(): Promise<void> {
  try {
    const map = await readClockInSchedule();
    for (const ids of Object.values(map)) for (const id of ids) await Notifications.cancelScheduledNotificationAsync(id);
    await AsyncStorage.removeItem(CLOCK_IN_KEY);
  } catch (e) {
    console.warn('[notify] cancel all clock-in reminders failed', e);
  }
}

// ── Admin-controlled switches (dashboard Settings → Notifications, 0038) ─────
//
// The office can turn each reminder off for everyone. The server gates its own
// pushes; for the reminders this phone schedules itself we read the same
// settings row and drop whatever is now off. Called on every app open and
// whenever notifications are switched on, so a change in the dashboard reaches
// the phone the next time the app is opened.

export interface ReminderPolicy {
  clock_in_reminders: boolean;
  clock_out_reminder: boolean;
  end_of_day_missing: boolean;
}

/** Cancel every local reminder whose switch is off. Safe to call often. */
export async function applyReminderPolicy(policy: ReminderPolicy): Promise<void> {
  if (!policy.clock_in_reminders) await cancelAllClockInReminders();
  if (!policy.clock_out_reminder) await cancelClockOutReminder();
  if (!policy.end_of_day_missing) await cancelDailyTimesheetReminder();
}
