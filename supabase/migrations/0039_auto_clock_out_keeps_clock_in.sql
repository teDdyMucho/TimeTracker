-- 0039 — The automatic clock-out keeps the worker's real clock-in (Build One, 4 Nov 2026).
-- Until now the 3:06 pm job and the overnight fallback recorded a forgotten
-- clock-out as 7:00 am – 3:06 pm, rewriting the clock-in (TV9 of 20 Oct 2026,
-- applied literally). Build One now wants the clock-in left alone: only the
-- clock-out is set, to 3:06 pm. Someone who switched project at 11:29 and
-- forgot to clock out is therefore 11:29 – 3:06 pm, not 7:00 – 3:06 pm on top
-- of their morning row. The N-hour rule (0036) and "never" (0037) are unchanged.
-- Independent of 0038 (apply in either order). Run in the Supabase SQL Editor.
-- Safe to re-run. 0040 restores the rows already rewritten.

comment on column public.profiles.auto_clockout_hours is
  'null = standard rule (still clocked in at 3:06 pm → clocked out at 3:06 pm, clock-in unchanged). 0 = never auto clock out. N = closed N hours after the real clock-in.';

-- ── 1. 3:06 pm job: set the clock-out only ───────────────────────────────────
create or replace function public.auto_clock_out_afternoon()
returns integer language plpgsql security definer set search_path = public as $$
declare
  local_now timestamp := (now() at time zone 'Australia/Melbourne');
  local_day date := local_now::date;
  n integer := 0;
begin
  if extract(isodow from local_now) > 5 then return 0; end if;
  if extract(hour from local_now) <> 15 or extract(minute from local_now) < 6 then return 0; end if;

  with closed as (
    update clock_sessions cs
       set clocked_out_at = (cs.work_date + time '15:06') at time zone 'Australia/Melbourne',
           auto_closed    = true
     where cs.clocked_out_at is null
       and cs.work_date <= local_day
       -- a clock-in after 3:06 pm of its own day is left to the overnight fallback
       and cs.clocked_in_at < (cs.work_date + time '15:06') at time zone 'Australia/Melbourne'
       and not exists (
         select 1 from overtime_requests o
          where o.clock_session_id = cs.id and o.status in ('pending', 'approved'))
       and not exists (
         select 1 from profiles p
          where p.id = cs.profile_id and p.auto_clockout_hours is not null)
    returning cs.profile_id, cs.clocked_in_at
  ),
  notif as (
    insert into notifications (profile_id, type, title, body)
    select profile_id, 'auto_clock_out', 'Automatically clocked out',
           format('You were still clocked in at 3:06 pm with no overtime request, so you were clocked out at 3:06 pm. Your clock-in (%s) is unchanged. If you did work overtime, ask the office to adjust it.',
                  to_char(clocked_in_at at time zone 'Australia/Melbourne', 'FMHH12:MI am'))
      from closed
    returning 1
  )
  select count(*) into n from closed;
  return n;
end $$;

-- ── 2. Overnight fallback: same, the clock-in is never touched ───────────────
create or replace function public.auto_clock_out_stale_sessions(max_hours numeric default 16)
returns integer language plpgsql security definer set search_path = public as $$
declare
  local_now timestamp := (now() at time zone 'Australia/Melbourne');
  n integer := 0;
begin
  with closed as (
    update clock_sessions cs
       set clocked_out_at = case
                              when p.auto_clockout_hours is not null then cs.clocked_in_at + make_interval(mins => round(p.auto_clockout_hours * 60)::int)
                              -- clocked in after 3:06 pm (evening work): close a minute later
                              when cs.clocked_in_at >= (cs.work_date + time '15:06') at time zone 'Australia/Melbourne' then cs.clocked_in_at + interval '1 minute'
                              else (cs.work_date + time '15:06') at time zone 'Australia/Melbourne'
                            end,
           auto_closed    = true
      from profiles p
     where p.id = cs.profile_id
       and cs.clocked_out_at is null
       and cs.work_date < local_now::date
       and coalesce(p.auto_clockout_hours, -1) <> 0
    returning cs.profile_id, p.auto_clockout_hours, cs.clocked_in_at, cs.clocked_out_at
  ),
  notif as (
    insert into notifications (profile_id, type, title, body)
    select profile_id, 'auto_clock_out', 'Automatically clocked out',
           case when auto_clockout_hours is null
                then format('You did not clock out, so your day was closed at %s. Your clock-in (%s) is unchanged. If you worked overtime, ask the office to adjust it.',
                            to_char(clocked_out_at at time zone 'Australia/Melbourne', 'FMHH12:MI am'),
                            to_char(clocked_in_at  at time zone 'Australia/Melbourne', 'FMHH12:MI am'))
                else format('You did not clock out, so your day was closed %s hours after you clocked in (%s). Ask the office if that is wrong.',
                            trim(trailing '.0' from auto_clockout_hours::text),
                            to_char(clocked_out_at at time zone 'Australia/Melbourne', 'FMHH12:MI am'))
           end
      from closed
    returning 1
  )
  select count(*) into n from closed;
  return n;
end $$;
