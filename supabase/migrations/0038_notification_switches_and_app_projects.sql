-- 0038: Admin-controlled notification switches, and projects added from the app
-- (Chanelle, 30 Oct 2026).
--
-- 1. NOTIFICATION SWITCHES. One settings row (key 'notifications') holds
--    {switch: true|false}. Every inbox row — which is what the phone push and
--    the admin bell are built from — passes a BEFORE INSERT gate that drops it
--    when its switch is off. The 5 pm "no hours logged today" reminders (to the
--    worker, and the summary to the office) are OFF from today, as asked;
--    everything else stays on. The phone's own local reminders (6:50 / 7:10 am
--    clock-in, 2:55 pm clock-out, 5 pm "log your hours") read the same row
--    from app 7.9.
--
-- 2. PROJECTS FROM THE APP. A worker may add a project for a company they have
--    access to (source = 'app', created_by = them). A guard refuses an exact
--    duplicate of an active project in the same company (any creator), and the
--    office is told ("X added a project from the app") so it can review it.
--    Projects also get an address, which the app's duplicate check uses.

-- ═══════════════════════════════════════════════════════════════════════════
-- 1. Notification switches
-- ═══════════════════════════════════════════════════════════════════════════

-- 1a. Settings row. Keep the admin's later choices: only seed when missing.
insert into public.settings (key, value)
values ('notifications', jsonb_build_object(
  -- workers' phones
  'clock_in_reminders',    true,
  'clock_out_reminder',    true,
  'end_of_day_missing',    false,
  'auto_clock_out',        true,
  'office_messages',       true,
  'request_updates',       true,
  -- office (admins and supervisors)
  'missing_hours_summary', false,
  'auto_clock_out_team',   true,
  'worker_messages',       true,
  'requests',              true,
  'project_added',         true,
  'payroll_alerts',        true
))
on conflict (key) do nothing;

-- 1b. Which switch governs a notification type. Types that travel both ways
--     ('message', 'leave', 'overtime') are decided by who receives the row.
--     Unknown types return null = never gated.
--     Supervisors and dashboard admins are office people AND app users, so the
--     recipient alone cannot say which way a row travels. The title can: these
--     rows are written by on_message_sent / on_leave_request (0022) and
--     on_overtime_request (0031) with fixed titles. A title that is not one of
--     those falls back to who receives the row.
drop function if exists public.notification_enabled(text, uuid);
drop function if exists public.notification_switch(text, uuid);

create or replace function public.notification_switch(n_type text, recipient uuid, n_title text default null)
returns text language plpgsql stable security definer set search_path = public as $$
declare office boolean;
begin
  select (p.role in ('admin', 'supervisor') or coalesce(p.portal_admin, false)) into office
    from public.profiles p where p.id = recipient;
  office := coalesce(office, false);
  return case n_type
    when 'timesheet_missing'      then 'end_of_day_missing'
    when 'timesheet_missing_team' then 'missing_hours_summary'
    when 'auto_clock_out'         then 'auto_clock_out'
    when 'auto_clock_out_team'    then 'auto_clock_out_team'
    when 'overtime_request'       then 'requests'
    when 'project_added'          then 'project_added'
    when 'leave_approved'         then 'request_updates'
    when 'leave_rejected'         then 'request_updates'
    when 'overtime_approved'      then 'request_updates'
    when 'overtime_rejected'      then 'request_updates'
    when 'attendance_approved'    then 'request_updates'
    when 'attendance_rejected'    then 'request_updates'
    when 'payroll_ready'          then 'payroll_alerts'
    when 'pay_period_ended'       then 'payroll_alerts'
    when 'xero_sync_failed'       then 'payroll_alerts'
    when 'labour_cost_threshold'  then 'payroll_alerts'
    when 'message'  then case
        when n_title = 'New message from the office' then 'office_messages'   -- office → that person
        when n_title like 'New message from %'       then 'worker_messages'   -- a worker → the office
        when office then 'worker_messages' else 'office_messages' end
    when 'leave'    then case
        when n_title = 'Leave request submitted'     then 'request_updates'   -- confirmation to the person who asked
        when n_title like 'Leave request from %'     then 'requests'          -- the request, to the office
        when office then 'requests' else 'request_updates' end
    when 'overtime' then case
        when n_title = 'Overtime request submitted'  then 'request_updates'
        when n_title like 'Overtime request from %'  then 'requests'
        when office then 'requests' else 'request_updates' end
    else null
  end;
end $$;

revoke all on function public.notification_switch(text, uuid, text) from public, anon, authenticated;

-- 1c. Is this notification switched on? A missing row or key means "on",
--     except the two end-of-day reminders, which are off by default.
create or replace function public.notification_enabled(n_type text, recipient uuid, n_title text default null)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare k text; v jsonb;
begin
  k := public.notification_switch(n_type, recipient, n_title);
  if k is null then return true; end if;
  select value into v from public.settings where key = 'notifications';
  if v is null or v->k is null then
    return k not in ('end_of_day_missing', 'missing_hours_summary');
  end if;
  return coalesce((v->>k)::boolean, true);
end $$;

revoke all on function public.notification_enabled(text, uuid, text) from public, anon, authenticated;

-- 1d. The office notice about an auto clock-out, as a helper so it can also be
--     sent when the worker's own notice is switched off (the gate below drops
--     that row, so the AFTER trigger that used to fan out would never fire).
create or replace function public.notify_auto_clock_out_team(worker uuid)
returns void language plpgsql security definer set search_path = public as $$
declare who text;
begin
  select name into who from public.profiles where id = worker;
  perform public.notify_admins('auto_clock_out_team',
    format('%s was automatically clocked out', coalesce(who, 'A worker')),
    'They reached the clock-out limit without clocking out. Check their hours before payroll.');
end $$;

revoke all on function public.notify_auto_clock_out_team(uuid) from public, anon, authenticated;

create or replace function public.on_auto_clock_out_notice()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.type <> 'auto_clock_out' then return new; end if;
  perform public.notify_auto_clock_out_team(new.profile_id);
  return new;
exception when others then raise warning 'on_auto_clock_out_notice: %', sqlerrm; return new;
end $$;

-- 1e. The gate. Fails open: if anything goes wrong the row is kept.
create or replace function public.gate_notification()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if public.notification_enabled(new.type, new.profile_id, new.title) then return new; end if;
  if new.type = 'auto_clock_out' then perform public.notify_auto_clock_out_team(new.profile_id); end if;
  return null;
exception when others then raise warning 'gate_notification: %', sqlerrm; return new;
end $$;

drop trigger if exists trg_notification_gate on public.notifications;
create trigger trg_notification_gate before insert on public.notifications
  for each row execute function public.gate_notification();

-- 1f. The 5 pm reminder honours the switches itself (so it never computes the
--     list for nothing) and its once-a-day guard now looks at either row type.
create or replace function public.remind_missing_timesheets()
returns integer language plpgsql security definer set search_path = public as $$
declare
  local_now timestamp := (now() at time zone 'Australia/Melbourne');
  local_day date := local_now::date;
  missing_ids uuid[];
  missing_count integer := 0;
  names text;
  v jsonb;
  workers_on boolean;
  office_on boolean;
begin
  if extract(hour from local_now) <> 17 then return 0; end if;
  if extract(isodow from local_now) > 5 then return 0; end if;

  select value into v from public.settings where key = 'notifications';
  workers_on := coalesce((v->>'end_of_day_missing')::boolean, false);
  office_on  := coalesce((v->>'missing_hours_summary')::boolean, false);
  if not workers_on and not office_on then return 0; end if;

  -- Already sent today?
  if exists (
    select 1 from public.notifications
     where type in ('timesheet_missing', 'timesheet_missing_team')
       and (created_at at time zone 'Australia/Melbourne')::date = local_day
  ) then
    return 0;
  end if;

  select array_agg(p.id), count(*), string_agg(p.name, ', ' order by p.name)
    into missing_ids, missing_count, names
    from public.profiles p
   where p.status = 'active'
     and p.role = 'employee'
     and not exists (select 1 from public.clock_sessions cs where cs.profile_id = p.id and cs.work_date = local_day)
     and not exists (
       select 1 from public.leave_requests lr
        where lr.profile_id = p.id and lr.status = 'approved'
          and lr.start_date <= local_day and lr.end_date >= local_day
     );
  if coalesce(missing_count, 0) = 0 then return 0; end if;

  if workers_on then
    insert into public.notifications (profile_id, type, title, body)
    select unnest(missing_ids), 'timesheet_missing', 'No hours logged today',
           'We have no clock-in for you today. If you worked, clock in and out now or tell your supervisor.';
  end if;

  if office_on then
    insert into public.notifications (profile_id, type, title, body)
    select id, 'timesheet_missing_team',
           format('%s worker%s with no hours today', missing_count, case when missing_count = 1 then '' else 's' end),
           'No clock-in today from: ' || names
      from public.profiles
     where status = 'active' and role in ('admin', 'supervisor');
  end if;

  return missing_count;
end $$;

revoke all on function public.remind_missing_timesheets() from public, anon, authenticated;

-- ═══════════════════════════════════════════════════════════════════════════
-- 2. Projects added from the app
-- ═══════════════════════════════════════════════════════════════════════════

alter table public.projects
  add column if not exists address    text,
  add column if not exists source     text not null default 'admin',
  add column if not exists created_by uuid references public.profiles(id) on delete set null;

alter table public.projects drop constraint if exists projects_source_check;
alter table public.projects add constraint projects_source_check check (source in ('admin', 'app'));

-- "14 Raleigh St, Windsor" and "14 raleigh st windsor" are the same project.
-- Case is ignored and any run of spaces or punctuation counts as ONE separator.
-- Separators are not deleted: "1/2 Smith St" and "12 Smith St" are different
-- jobs, and so are "Unit 1/23" and "Unit 12/3". A name with no letters or
-- digits at all is compared as typed.
create or replace function public.project_key(t text)
returns text language sql immutable as $$
  select case when k = '' then lower(btrim(coalesce(t, ''))) else k end
    from (select btrim(regexp_replace(lower(coalesce(t, '')), '[^a-z0-9]+', ' ', 'g')) as k) s;
$$;

drop index if exists public.idx_projects_active_key;
create index idx_projects_active_key
  on public.projects (business_entity_id, public.project_key(name)) where status = 'active';

-- 2a. Guard, on every insert and on any update that could create a duplicate.
--     * A worker's insert (from the app) is pinned: source 'app', themselves as
--       the creator, active, no code / budget / dates / hours, created now. At
--       most 20 a day per worker, so a faulty or misused phone cannot flood the
--       list (and the office's notifications).
--     * Nobody may end up with two ACTIVE projects of the same name in one
--       company: not by adding one, not by renaming one, not by restoring an
--       archived one. Two people adding the same new job at the same moment are
--       put in a queue (advisory lock), so the second sees the first.
--     * Name, address and client are tidied and have a sensible maximum length.
create or replace function public.guard_project_insert()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  dup text;
  recent integer;
  name_changed boolean := tg_op = 'INSERT' or new.name is distinct from old.name;
  now_competes boolean := tg_op = 'INSERT'
                          or new.status is distinct from old.status
                          or new.business_entity_id is distinct from old.business_entity_id;
begin
  if name_changed then
    new.name := btrim(regexp_replace(coalesce(new.name, ''), '\s+', ' ', 'g'));
    if length(new.name) < 2 then raise exception 'Project name is too short.'; end if;
    if length(new.name) > 120 then raise exception 'Project name is too long (120 characters at most).'; end if;
  end if;
  if tg_op = 'INSERT' or new.address is distinct from old.address then
    new.address := nullif(btrim(regexp_replace(coalesce(new.address, ''), '\s+', ' ', 'g')), '');
    if length(new.address) > 200 then raise exception 'The address is too long (200 characters at most).'; end if;
  end if;
  if tg_op = 'INSERT' or new.client is distinct from old.client then
    new.client := nullif(btrim(coalesce(new.client, '')), '');
    if length(new.client) > 120 then raise exception 'The client name is too long (120 characters at most).'; end if;
  end if;

  if tg_op = 'INSERT' and auth.uid() is not null and not public.is_admin() then
    new.source := 'app';
    new.created_by := auth.uid();
    new.status := 'active';
    new.code := null;
    new.budget_hours := null;
    new.start_date := null;
    new.end_date := null;
    new.actual_hours := 0;
    new.created_at := now();
    new.updated_at := now();
    select count(*) into recent from public.projects
     where created_by = auth.uid() and created_at > now() - interval '24 hours';
    if recent >= 20 then
      raise exception 'You have added 20 projects in the last day. Ask the office to add this one.';
    end if;
  end if;

  if new.status = 'active' and (name_changed or now_competes) then
    perform pg_advisory_xact_lock(hashtextextended(new.business_entity_id::text || '|' || public.project_key(new.name), 38));
    select name into dup from public.projects
     where business_entity_id = new.business_entity_id
       and status = 'active'
       and id <> new.id
       and public.project_key(name) = public.project_key(new.name)
     limit 1;
    if dup is not null then
      if tg_op = 'INSERT' then
        raise exception 'A project called "%" already exists for this company. Pick it from the list instead.', dup
          using errcode = 'unique_violation';
      else
        raise exception 'Another active project in this company is already called "%".', dup
          using errcode = 'unique_violation';
      end if;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists trg_guard_project_insert on public.projects;
create trigger trg_guard_project_insert before insert or update on public.projects
  for each row execute function public.guard_project_insert();

-- 2b. RLS: a worker may insert a project for a company in their business_access.
--     (WITH CHECK runs after the BEFORE trigger above, so source / created_by /
--     status are the pinned values by then.)
drop policy if exists projects_app_insert on public.projects;
create policy projects_app_insert on public.projects for insert to authenticated
  with check (
    source = 'app'
    and created_by = auth.uid()
    and status = 'active'
    and exists (
      select 1 from public.profiles p
       where p.id = auth.uid() and p.status = 'active'
         and business_entity_id = any(p.business_access)
    )
  );

-- 2c. Tell the people who can open the Projects page and act on it: admins and
--     dashboard admins, phone or not. Not the person who added it, and not
--     supervisors, whose dashboard does not include Projects.
create or replace function public.on_project_added_from_app()
returns trigger language plpgsql security definer set search_path = public as $$
declare who text; co text;
begin
  if new.source <> 'app' then return new; end if;
  select name into who from public.profiles where id = new.created_by;
  select name into co from public.business_entities where id = new.business_entity_id;
  insert into public.notifications (profile_id, type, title, body)
  select id, 'project_added',
         format('%s added a project from the app', coalesce(who, 'A worker')),
         format('%s%s — %s. Check it on the Projects page.',
                new.name,
                case when new.address is not null then ' (' || new.address || ')' else '' end,
                coalesce(co, 'company'))
    from public.profiles
   where status = 'active' and (role = 'admin' or coalesce(portal_admin, false))
     and id is distinct from new.created_by;
  return new;
exception when others then raise warning 'on_project_added_from_app: %', sqlerrm; return new;
end $$;

drop trigger if exists trg_project_added_from_app on public.projects;
create trigger trg_project_added_from_app after insert on public.projects
  for each row when (new.source = 'app')
  execute function public.on_project_added_from_app();
