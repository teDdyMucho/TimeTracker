-- 0040 — Restore the clock-ins the old 3:06 pm rule rewrote to 7:00 am (4 Nov 2026).
-- From 0031 (21 Oct 2026) until 0039, every forgotten clock-out closed by the
-- 3:06 pm job or the overnight fallback had its clock-in set to 7:00 am. The app
-- stamps the row's created_at at the moment of the real clock-in (a project
-- switch creates the new row at the switch), so created_at is the original
-- clock-in. This puts it back for rows that
--   * are still exactly 7:00:00 am and marked auto (a row the office has already
--     corrected by hand no longer matches and is left alone),
--   * were clocked in from the app (selfie or GPS on the row) on the same day,
--     before the clock-out, and
--   * have no overtime request.
-- The timesheet hours follow by trigger (trg_session_sync_timesheet).
-- Apply AFTER 0039, or the next 3:06 pm run rewrites more rows. Safe to re-run:
-- a restored row no longer matches. The result grid lists every row changed
-- (62 expected on 4 Nov 2026; run the SELECT in part A alone first to preview).

-- ── A. Preview (run this block alone to see the rows before changing them) ──
-- select p.name, cs.work_date, pr.name as project,
--        to_char(cs.clocked_in_at at time zone 'Australia/Melbourne', 'HH24:MI') as clock_in_now,
--        to_char(cs.created_at   at time zone 'Australia/Melbourne', 'HH24:MI:SS') as clock_in_restored,
--        to_char(cs.clocked_out_at at time zone 'Australia/Melbourne', 'HH24:MI') as clock_out
--   from public.clock_sessions cs
--   join public.profiles p on p.id = cs.profile_id
--   join public.projects pr on pr.id = cs.project_id
--  where cs.auto_closed
--    and cs.clocked_out_at is not null
--    and cs.clocked_in_at = (cs.work_date + time '07:00') at time zone 'Australia/Melbourne'
--    and (cs.selfie_url is not null or cs.clock_in_lat is not null)
--    and (cs.created_at at time zone 'Australia/Melbourne')::date = cs.work_date
--    and cs.created_at < cs.clocked_out_at
--    and cs.created_at <> cs.clocked_in_at
--    and not exists (select 1 from public.overtime_requests o where o.clock_session_id = cs.id)
--  order by cs.work_date, p.name;

-- ── B. Restore ───────────────────────────────────────────────────────────────
update public.clock_sessions cs
   set clocked_in_at = cs.created_at
  from public.profiles p, public.projects pr
 where p.id = cs.profile_id
   and pr.id = cs.project_id
   and cs.auto_closed
   and cs.clocked_out_at is not null
   and cs.clocked_in_at = (cs.work_date + time '07:00') at time zone 'Australia/Melbourne'
   and (cs.selfie_url is not null or cs.clock_in_lat is not null)
   and (cs.created_at at time zone 'Australia/Melbourne')::date = cs.work_date
   and cs.created_at < cs.clocked_out_at
   and cs.created_at <> cs.clocked_in_at
   and not exists (select 1 from public.overtime_requests o where o.clock_session_id = cs.id)
returning p.name, cs.work_date, pr.name as project,
          '07:00' as clock_in_was,
          to_char(cs.clocked_in_at  at time zone 'Australia/Melbourne', 'HH24:MI:SS') as clock_in_now,
          to_char(cs.clocked_out_at at time zone 'Australia/Melbourne', 'HH24:MI') as clock_out,
          round(extract(epoch from (cs.clocked_out_at - cs.clocked_in_at)) / 3600, 2) as hours_now;
