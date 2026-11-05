import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase } from './supabase';
import { isNetworkError } from './offline-core';
import { normalizeNotificationSettings, type NotificationSettings } from './notification-policy';
import type { BusinessEntity, ClockSession, MyOvertimeRequest, OvertimeApproval, OvertimeApprover, Profile, Project, Timesheet, TimesheetLine, WorkLocation } from './types';
import { startOfWeek, todayISO } from './date';

// The entity and project lists are kept on the phone so Clock In still works
// with no signal (PRD "offline capture"): the last list seen online is used.
const ENTITIES_CACHE_KEY = 'timevera.entities';
const projectsCacheKey = (businessEntityId: string) => `timevera.projects.${businessEntityId}`;

async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
async function cacheSet(key: string, value: unknown): Promise<void> {
  try { await AsyncStorage.setItem(key, JSON.stringify(value)); } catch { /* best effort */ }
}

export interface CachedResult<T> { data: T; fromCache: boolean }

export async function fetchProfile(userId: string): Promise<Profile | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, name, email, role, status, business_access, expo_push_token, avatar_url, notifications_enabled, overtime_approver, auto_clockout_hours, employer_entity_id')
    .eq('id', userId)
    .single();
  if (error) {
    console.warn('[queries] fetchProfile', error.message);
    return null;
  }
  return data as Profile;
}

export async function fetchBusinessEntities(ids: string[]): Promise<BusinessEntity[]> {
  return (await fetchBusinessEntitiesCached(ids)).data;
}

/** Like fetchBusinessEntities, but with no connection returns the last list this phone saw. */
export async function fetchBusinessEntitiesCached(ids: string[]): Promise<CachedResult<BusinessEntity[]>> {
  if (ids.length === 0) return { data: [], fromCache: false };
  try {
    const { data, error } = await supabase
      .from('business_entities')
      .select('id, name')
      .in('id', ids)
      .eq('status', 'active')
      .order('name');
    if (error) throw error;
    const list = (data ?? []) as BusinessEntity[];
    void cacheSet(ENTITIES_CACHE_KEY, list);
    return { data: list, fromCache: false };
  } catch (e) {
    if (isNetworkError(e)) {
      const cached = await cacheGet<BusinessEntity[]>(ENTITIES_CACHE_KEY);
      if (cached) return { data: cached.filter((b) => ids.includes(b.id)), fromCache: true };
    }
    throw e;
  }
}

export async function fetchProjects(businessEntityId: string): Promise<Project[]> {
  return (await fetchProjectsCached(businessEntityId)).data;
}

/** Like fetchProjects, but with no connection returns the last list this phone saw. */
export async function fetchProjectsCached(businessEntityId: string): Promise<CachedResult<Project[]>> {
  try {
    const { data, error } = await supabase
      .from('projects')
      .select('id, name, client, address, business_entity_id')
      .eq('business_entity_id', businessEntityId)
      .eq('status', 'active')
      .order('name');
    if (error) throw error;
    const list = (data ?? []) as Project[];
    void cacheSet(projectsCacheKey(businessEntityId), list);
    return { data: list, fromCache: false };
  } catch (e) {
    if (isNetworkError(e)) {
      const cached = await cacheGet<Project[]>(projectsCacheKey(businessEntityId));
      if (cached) return { data: cached, fromCache: true };
    }
    throw e;
  }
}

export async function fetchTimesheetsBetween(
  userId: string,
  fromISO: string,
  toISO: string,
): Promise<Timesheet[]> {
  const { data, error } = await supabase
    .from('timesheets')
    .select('*')
    .eq('profile_id', userId)
    .gte('work_date', fromISO)
    .lte('work_date', toISO)
    .order('work_date', { ascending: false })
    .order('created_at', { ascending: false });
  if (error) throw error;
  return (data ?? []) as Timesheet[];
}

export async function fetchRecentTimesheets(userId: string, limit = 20): Promise<Timesheet[]> {
  const { data, error } = await supabase
    .from('timesheets')
    // Join the project so each time log can show the specific project name.
    .select('*, projects(name)')
    .eq('profile_id', userId)
    .order('work_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as Timesheet[];
}

export interface HomeSummary {
  todayHours: number;
  weekHours: number;
  pendingOvertime: number;
}

export async function fetchHomeSummary(userId: string): Promise<HomeSummary> {
  const today = todayISO();
  const weekStart = startOfWeek(today);
  const rows = await fetchTimesheetsBetween(userId, weekStart, today);
  return {
    todayHours: round2(rows.filter((r) => r.work_date === today).reduce((s, r) => s + Number(r.hours), 0)),
    weekHours: round2(rows.reduce((s, r) => s + Number(r.hours), 0)),
    pendingOvertime: rows.filter((r) => r.overtime_status === 'pending').length,
  };
}

export interface SubmitTimesheetInput {
  userId: string;
  workDate: string;
  businessEntityId: string;
  lines: TimesheetLine[];
  overtimeRequested: boolean;
  overtimeReason: string | null;
}

/** Insert one timesheet row per line; create OT requests when flagged. */
export async function submitTimesheets(input: SubmitTimesheetInput): Promise<void> {
  const rows = input.lines
    .filter((l) => l.projectId && l.hours > 0)
    .map((l) => ({
      profile_id: input.userId,
      work_date: input.workDate,
      business_entity_id: input.businessEntityId,
      project_id: l.projectId,
      work_location: l.workLocation,
      hours: l.hours,
      overtime_requested: input.overtimeRequested,
      overtime_reason: input.overtimeRequested ? input.overtimeReason : null,
      overtime_status: input.overtimeRequested ? 'pending' : 'none',
      status: 'submitted',
    }));

  if (rows.length === 0) throw new Error('Add at least one project with hours.');

  const { data, error } = await supabase.from('timesheets').insert(rows).select('id');
  if (error) throw error;

  if (input.overtimeRequested && data) {
    const otRows = data.map((t) => ({
      timesheet_id: t.id,
      profile_id: input.userId,
      reason: input.overtimeReason ?? '',
      status: 'pending' as const,
    }));
    const { error: otError } = await supabase.from('overtime_requests').insert(otRows);
    if (otError) throw otError;
  }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// ─── Clock In / Clock Out ─────────────────────────────────────────────────────

export async function fetchActiveSession(userId: string): Promise<ClockSession | null> {
  const { data, error } = await supabase
    .from('clock_sessions')
    .select('*')
    .eq('profile_id', userId)
    .is('clocked_out_at', null)
    .order('clocked_in_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data as ClockSession | null;
}

/** All clock-in sessions for a user (newest first) — used to show daily selfies/photos. */
export async function fetchClockSessions(userId: string, limit = 100): Promise<ClockSession[]> {
  const { data, error } = await supabase
    .from('clock_sessions')
    .select('*')
    .eq('profile_id', userId)
    .order('clocked_in_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as ClockSession[];
}

/**
 * Upload a selfie and return its public URL. Returns null when the server
 * refused it (the clock-in can go in without a photo). With `throwOnNetwork`
 * a connection failure is thrown instead of swallowed, so the caller can keep
 * the photo on the phone and retry later.
 */
export async function uploadSelfie(userId: string, uri: string, opts: { throwOnNetwork?: boolean } = {}): Promise<string | null> {
  try {
    const fileName = `${Date.now()}.jpg`;
    const storagePath = `${userId}/${fileName}`;

    // Get JWT — required for the storage RLS INSERT policy
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (!token) {
      console.error('[selfie] no active session');
      return null;
    }

    // FormData with { uri, name, type } is the ONLY reliable way to upload
    // files in React Native — fetch(uri).blob() silently fails on Android.
    const formData = new FormData();
    formData.append('file', {
      uri,
      name: fileName,
      type: 'image/jpeg',
    } as any);

    const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL!;
    const uploadUrl = `${supabaseUrl}/storage/v1/object/selfies/${storagePath}`;

    const res = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-upsert': 'false',
      },
      body: formData,
    });

    if (!res.ok) {
      const body = await res.text();
      console.error('[selfie] upload HTTP error:', res.status, body);
      return null;
    }

    const { data } = supabase.storage.from('selfies').getPublicUrl(storagePath);
    return data.publicUrl;
  } catch (e) {
    if (opts.throwOnNetwork && isNetworkError(e)) throw e;
    console.error('[selfie] exception:', String(e));
    return null;
  }
}

/** Upload a profile photo to the avatars bucket and return its public URL. */
export async function uploadAvatar(userId: string, uri: string): Promise<string | null> {
  try {
    const fileName = `${Date.now()}.jpg`;
    const storagePath = `${userId}/${fileName}`;
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData.session?.access_token;
    if (!token) return null;

    const formData = new FormData();
    formData.append('file', { uri, name: fileName, type: 'image/jpeg' } as any);

    const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL!;
    const res = await fetch(`${supabaseUrl}/storage/v1/object/avatars/${storagePath}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'x-upsert': 'true' },
      body: formData,
    });
    if (!res.ok) {
      console.error('[avatar] upload error:', res.status, await res.text());
      return null;
    }
    const { data } = supabase.storage.from('avatars').getPublicUrl(storagePath);
    return data.publicUrl;
  } catch (e) {
    console.error('[avatar] exception:', String(e));
    return null;
  }
}

export interface AppNotification {
  id: string;
  type: string;
  title: string;
  body: string | null;
  read: boolean;
  created_at: string;
}

export async function fetchNotifications(userId: string, limit = 50): Promise<AppNotification[]> {
  const { data, error } = await supabase
    .from('notifications')
    .select('id, type, title, body, read, created_at')
    .eq('profile_id', userId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw error;
  return (data ?? []) as AppNotification[];
}

export async function fetchUnreadCount(userId: string): Promise<number> {
  const { count } = await supabase
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('profile_id', userId)
    .eq('read', false);
  return count ?? 0;
}

export async function markAllNotificationsRead(userId: string): Promise<void> {
  await supabase.from('notifications').update({ read: true }).eq('profile_id', userId).eq('read', false);
}

// ── Messages (two-way chat with Admin) ────────────────────────────────────────
export interface ChatMessage {
  id: string;
  body: string;
  sender_role: 'admin' | 'employee';
  read: boolean;
  created_at: string;
}

/** All messages in the signed-in user's thread (oldest → newest). */
export async function fetchMessages(userId: string): Promise<ChatMessage[]> {
  const { data, error } = await supabase
    .from('messages')
    .select('id, body, sender_role, read, created_at')
    .eq('profile_id', userId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as ChatMessage[];
}

/** Employee sends a message to Admin (their own thread). */
export async function sendMessage(userId: string, body: string): Promise<void> {
  const { error } = await supabase.from('messages').insert({
    profile_id: userId,
    sender_id: userId,
    sender_role: 'employee',
    body: body.trim(),
  });
  if (error) throw error;
}

/** Count of unread admin messages for the badge. */
export async function fetchUnreadMessageCount(userId: string): Promise<number> {
  const { count } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('profile_id', userId)
    .eq('sender_role', 'admin')
    .eq('read', false);
  return count ?? 0;
}

/** Mark admin messages as read when the employee opens the chat. */
export async function markMessagesRead(userId: string): Promise<void> {
  await supabase.from('messages').update({ read: true })
    .eq('profile_id', userId).eq('sender_role', 'admin').eq('read', false);
}

// ─── Leave requests ───────────────────────────────────────────────────────────

export type LeaveType = 'annual' | 'sick' | 'personal' | 'unpaid';

export interface LeaveRequest {
  id: string;
  leave_type: LeaveType;
  start_date: string;
  end_date: string;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected';
  created_at: string;
}

export interface SubmitLeaveInput {
  userId: string;
  leaveType: LeaveType;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
  reason: string | null;
}

/** Employee submits a leave request (goes to admin as 'pending'). */
export async function submitLeave(input: SubmitLeaveInput): Promise<void> {
  const { error } = await supabase.from('leave_requests').insert({
    profile_id: input.userId,
    leave_type: input.leaveType,
    start_date: input.startDate,
    end_date: input.endDate,
    reason: input.reason,
    status: 'pending',
  });
  if (error) throw error;
}

/** All of the signed-in employee's leave requests (newest first). */
export async function fetchMyLeave(userId: string): Promise<LeaveRequest[]> {
  const { data, error } = await supabase
    .from('leave_requests')
    .select('id, leave_type, start_date, end_date, reason, status, created_at')
    .eq('profile_id', userId)
    .order('start_date', { ascending: false });
  if (error) throw error;
  return (data ?? []) as LeaveRequest[];
}

/** Update editable fields on the signed-in user's own profile. */
export async function updateMyProfile(
  userId: string,
  patch: { avatar_url?: string; notifications_enabled?: boolean },
): Promise<void> {
  const { error } = await supabase.from('profiles').update(patch).eq('id', userId);
  if (error) throw error;
}

export interface ClockInInput {
  userId: string;
  businessEntityId: string;
  projectId: string;
  workLocation: WorkLocation;
  workDate: string;
  lat: number | null;
  lng: number | null;
  selfieUrl: string | null;
  address: string | null;
}

export async function clockIn(input: ClockInInput): Promise<void> {
  const { error } = await supabase.from('clock_sessions').insert({
    profile_id: input.userId,
    business_entity_id: input.businessEntityId,
    project_id: input.projectId,
    work_location: input.workLocation,
    work_date: input.workDate,
    clock_in_lat: input.lat,
    clock_in_lng: input.lng,
    selfie_url: input.selfieUrl,
    clock_in_address: input.address,
  });
  if (error) throw error;
}

export interface ClockOutInput {
  sessionId: string;
  userId: string;
  businessEntityId: string;
  projectId: string;
  workLocation: WorkLocation;
  workDate: string;
  clockedInAt: string;
  overtimeRequested: boolean;
  overtimeReason: string | null;
  /** TV3: who the worker chose to approve the overtime. */
  approverId?: string | null;
}

// ── Overtime approval (TV3) ─────────────────────────────────────────────────

/** Robbie, Mitch, Chris, Terry — whoever is flagged "can approve overtime". */
export async function fetchOvertimeApprovers(): Promise<OvertimeApprover[]> {
  const { data, error } = await supabase.rpc('list_overtime_approvers');
  if (error) throw error;
  return (data ?? []) as OvertimeApprover[];
}

/** The request already raised for this session (while on the clock), if any. */
export async function fetchSessionOvertimeRequest(sessionId: string): Promise<{ id: string; status: string; supervisor_id: string | null; reason: string } | null> {
  const { data, error } = await supabase
    .from('overtime_requests')
    .select('id, status, supervisor_id, reason')
    .eq('clock_session_id', sessionId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data as any;
}

/**
 * Ask for overtime while still on the clock (TV9: a session with a pending or
 * approved request is not auto-closed at 3:06 pm). Linked to the timesheet
 * automatically when the session closes.
 */
export async function requestOvertimeForSession(input: { userId: string; sessionId: string; approverId: string; reason: string }): Promise<void> {
  const existing = await fetchSessionOvertimeRequest(input.sessionId);
  if (existing && existing.status !== 'rejected') return;
  const { error } = await supabase.from('overtime_requests').insert({
    profile_id: input.userId,
    clock_session_id: input.sessionId,
    supervisor_id: input.approverId,
    reason: input.reason,
    status: 'pending',
  });
  if (error) throw error;
  await supabase.from('clock_sessions').update({ overtime_requested: true, overtime_reason: input.reason }).eq('id', input.sessionId);
}

/** Requests waiting on the signed-in approver. */
export async function fetchMyApprovals(): Promise<OvertimeApproval[]> {
  const { data, error } = await supabase.rpc('list_my_overtime_approvals');
  if (error) throw error;
  return (data ?? []) as OvertimeApproval[];
}

/** Approve or reject (approvers only; the server checks). */
export async function decideOvertime(requestId: string, decision: 'approved' | 'rejected'): Promise<void> {
  const { error } = await supabase.rpc('decide_overtime_request', { p_request: requestId, p_decision: decision });
  if (error) throw error;
}

/** The worker's own requests with the approver's name and decision time. */
export async function fetchMyOvertimeRequests(): Promise<MyOvertimeRequest[]> {
  const { data, error } = await supabase.rpc('list_my_overtime_requests');
  if (error) throw error;
  return (data ?? []) as MyOvertimeRequest[];
}

/**
 * A cached session older than this is ignored by the "already clocked in"
 * guard. Forgotten clock-outs are closed by the SERVER (TV9): at 3:06 pm on a
 * weekday, or overnight, at 3:06 pm with the clock-in kept — never as overtime.
 */
export const AUTO_CLOCK_OUT_HOURS = 16;

/**
 * Shared write for closing a session: stamps clocked_out_at (the DB then
 * writes the timesheet) and raises an overtime request if flagged — addressed
 * to the approver the worker picked (TV3). A request raised earlier in the day
 * for this session is reused, never duplicated.
 */
async function writeClockOut(
  input: ClockOutInput,
  clockOutAtISO: string,
): Promise<void> {
  const { data: closed, error: sessionErr } = await supabase
    .from('clock_sessions')
    .update({
      clocked_out_at: clockOutAtISO,
      overtime_requested: input.overtimeRequested,
      overtime_reason: input.overtimeReason,
    })
    .eq('id', input.sessionId)
    .is('clocked_out_at', null) // guard: don't overwrite an already-closed session
    .select('id');
  if (sessionErr) throw sessionErr;

  // Only the call that actually closed the session carries on (a manual Clock
  // Out and the auto clock-out, or two devices, can race — the guard above lets
  // just one of them close it).
  if (!closed || closed.length === 0) return;

  // The timesheet itself is written by the database (trg_session_sync_timesheet)
  // the moment the session closes — one row per session, kept in step with any
  // later edit or approval. Inserting our own here produced a duplicate.
  const { data: ts } = await supabase
    .from('timesheets')
    .select('id')
    .eq('clock_session_id', input.sessionId)
    .maybeSingle();

  if (input.overtimeRequested && ts) {
    const existing = await fetchSessionOvertimeRequest(input.sessionId);
    if (!existing) {
      const { error: otErr } = await supabase.from('overtime_requests').insert({
        timesheet_id: ts.id,
        clock_session_id: input.sessionId,
        profile_id: input.userId,
        supervisor_id: input.approverId ?? null,
        reason: input.overtimeReason ?? '',
        status: 'pending',
      });
      if (otErr) throw otErr;
    }
  }
}

export async function clockOut(input: ClockOutInput): Promise<void> {
  // The DB computes the paid hours from clocked_in_at → clocked_out_at
  // (rounded to the nearest minute, min ~1 min, max 24h).
  await writeClockOut(input, new Date().toISOString());
}

/** True if a (cached) session is older than the stale threshold. */
export function isSessionExpired(session: ClockSession): boolean {
  const elapsedMs = Date.now() - new Date(session.clocked_in_at).getTime();
  return elapsedMs >= AUTO_CLOCK_OUT_HOURS * 3_600_000;
}

export interface SwitchProjectInput {
  session: ClockSession;      // the currently-active session to close
  newBusinessEntityId: string;
  newProjectId: string;
  newWorkLocation: WorkLocation;
}

/**
 * Switch to a different project within the same workday without leaving site.
 * Closes the current session now (logging its hours to the old project), then
 * opens a fresh session for the new project — reusing the same location and
 * selfie, so the worker doesn't re-verify. Result: two timesheet segments for
 * the day, each against the correct project.
 */
export async function switchProject(input: SwitchProjectInput): Promise<void> {
  const s = input.session;

  // 1. Close the current session normally (this also writes its timesheet).
  await clockOut({
    sessionId: s.id,
    userId: s.profile_id,
    businessEntityId: s.business_entity_id,
    projectId: s.project_id,
    workLocation: s.work_location,
    workDate: s.work_date,
    clockedInAt: s.clocked_in_at,
    overtimeRequested: false,
    overtimeReason: null,
  });

  // 2. Clock into the new project, carrying over the existing location + selfie.
  await clockIn({
    userId: s.profile_id,
    businessEntityId: input.newBusinessEntityId,
    projectId: input.newProjectId,
    workLocation: input.newWorkLocation,
    workDate: todayISO(),
    lat: s.clock_in_lat,
    lng: s.clock_in_lng,
    selfieUrl: s.selfie_url,
    address: null,
  });
}


// ── Admin notification switches (0038) ───────────────────────────────────────
const NOTIF_SETTINGS_CACHE_KEY = 'timevera.notificationSettings';

/**
 * The office's notification switches (dashboard Settings → Notifications).
 * Cached on the phone; with no connection the last copy is used, and with no
 * copy at all the defaults apply.
 */
export async function fetchNotificationSettings(): Promise<NotificationSettings> {
  try {
    const { data, error } = await supabase.from('settings').select('value').eq('key', 'notifications').maybeSingle();
    if (error) throw error;
    const s = normalizeNotificationSettings(data?.value);
    void cacheSet(NOTIF_SETTINGS_CACHE_KEY, s);
    return s;
  } catch (e) {
    console.warn('[queries] fetchNotificationSettings', e instanceof Error ? e.message : e);
    return readCachedNotificationSettings();
  }
}

/** The last copy of the switches this phone saw (defaults if none) — no network, for the offline paths. */
export async function readCachedNotificationSettings(): Promise<NotificationSettings> {
  const cached = await cacheGet<NotificationSettings>(NOTIF_SETTINGS_CACHE_KEY);
  return normalizeNotificationSettings(cached);
}

// ── Projects added from the app (0038) ───────────────────────────────────────

/**
 * Every project of a company, archived ones included, for the duplicate check
 * when a worker adds a project. Needs a connection; the caller falls back to
 * the active list it already has.
 */
export async function fetchProjectsForMatching(businessEntityId: string): Promise<Project[]> {
  const { data, error } = await supabase
    .from('projects')
    .select('id, name, client, address, business_entity_id, status')
    .eq('business_entity_id', businessEntityId)
    .order('name');
  if (error) throw error;
  return (data ?? []) as Project[];
}

export interface CreateProjectInput {
  userId: string;
  businessEntityId: string;
  name: string;
  address?: string | null;
  client?: string | null;
}

/**
 * Add a project from the phone. RLS allows it for a company in the worker's
 * business_access; the database refuses an exact duplicate of an active
 * project (same name ignoring case and punctuation) and tells the office.
 * The new project is added to this phone's cached list so it is still there
 * with no signal.
 */
export async function createProjectFromApp(input: CreateProjectInput): Promise<Project> {
  const name = input.name.trim().replace(/\s+/g, ' ');
  if (name.length < 2) throw new Error('Enter the project name.');
  // The request is given 20 seconds. Without a limit a dropped signal leaves
  // the sheet on "Adding…" until the phone itself gives up.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  let data: unknown = null;
  let error: { code?: string; message: string } | null = null;
  try {
    ({ data, error } = await supabase
      .from('projects')
      .insert({
        name,
        address: input.address?.trim() || null,
        client: input.client?.trim() || null,
        business_entity_id: input.businessEntityId,
        status: 'active',
        source: 'app',
        created_by: input.userId,
      })
      .select('id, name, client, address, business_entity_id')
      .abortSignal(controller.signal)
      .single());
  } finally {
    clearTimeout(timer);
  }
  if (error) {
    if (controller.signal.aborted) {
      throw new Error('That is taking too long. Check your signal and try again. If the project was added after all, it will be in the list.');
    }
    // 23505 = it already exists; P0001 = the database's own refusal (name too
    // short or too long, too many added today). Both come with words meant for the worker.
    if (error.code === '23505' || error.code === 'P0001') throw new Error(error.message);
    if (error.code === '42501') throw new Error("You don't have access to add projects for this company. Ask the office to add it.");
    throw error;
  }
  const project = data as Project;
  const cached = await cacheGet<Project[]>(projectsCacheKey(input.businessEntityId));
  if (cached && !cached.some((p) => p.id === project.id)) {
    void cacheSet(projectsCacheKey(input.businessEntityId), [...cached, project].sort((a, b) => a.name.localeCompare(b.name)));
  }
  return project;
}
