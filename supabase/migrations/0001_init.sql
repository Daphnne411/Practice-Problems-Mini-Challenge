-- stxp: account sync initial migration
-- Run this whole file once in the Supabase SQL Editor (safe to re-run).
-- Access control is enforced by RLS: each account only reads/writes rows with user_id = auth.uid().
-- Writes go through stxp_upsert_* functions: LWW compare and set-union merges run atomically in the database,
-- so two devices writing the same row offline never lose each other's changes.
-- Never put secrets, user data or service_role config in this file.

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------

create table if not exists public.courses (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 80),
  name text not null check (char_length(name) between 1 and 200),
  is_demo boolean not null default false,
  created_at bigint not null,
  updated_at bigint not null,
  deleted_at bigint not null default 0,
  server_updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.chapters (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  course_id text not null,
  id text not null check (char_length(id) between 1 and 80),
  name text not null check (char_length(name) between 1 and 200),
  created_at bigint not null,
  updated_at bigint not null,
  deleted_at bigint not null default 0,
  server_updated_at timestamptz not null default now(),
  primary key (user_id, course_id, id),
  foreign key (user_id, course_id) references public.courses (user_id, id) on delete cascade
);

create table if not exists public.questions (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  course_id text not null,
  chapter_id text not null,
  id text not null check (char_length(id) between 1 and 80),
  data jsonb not null,
  translation jsonb,
  updated_at bigint not null,
  deleted_at bigint not null default 0,
  server_updated_at timestamptz not null default now(),
  primary key (user_id, course_id, chapter_id, id),
  foreign key (user_id, course_id, chapter_id) references public.chapters (user_id, course_id, id) on delete cascade
);

create table if not exists public.progress (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  course_id text not null,
  chapter_id text not null,
  data jsonb not null,
  updated_at bigint not null,
  server_updated_at timestamptz not null default now(),
  primary key (user_id, course_id, chapter_id),
  foreign key (user_id, course_id, chapter_id) references public.chapters (user_id, course_id, id) on delete cascade
);

create table if not exists public.wrong_items (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  key text not null check (char_length(key) between 1 and 240),
  course_id text not null,
  chapter_id text not null,
  question_id text not null,
  data jsonb not null,
  updated_at bigint not null,
  server_updated_at timestamptz not null default now(),
  primary key (user_id, key)
);

create table if not exists public.preferences (
  user_id uuid not null primary key default auth.uid() references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at bigint not null,
  server_updated_at timestamptz not null default now()
);

create index if not exists chapters_course_idx on public.chapters (user_id, course_id);
create index if not exists questions_chapter_idx on public.questions (user_id, course_id, chapter_id);
create index if not exists progress_chapter_idx on public.progress (user_id, course_id, chapter_id);
create index if not exists wrong_items_chapter_idx on public.wrong_items (user_id, course_id, chapter_id);

-- ---------------------------------------------------------------------------
-- 2. server_updated_at is written by the server, independent of client clocks
-- ---------------------------------------------------------------------------

create or replace function public.stxp_touch_server_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.server_updated_at := now();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['courses', 'chapters', 'questions', 'progress', 'wrong_items', 'preferences'] loop
    execute format('drop trigger if exists stxp_touch_%1$s on public.%1$s', t);
    execute format('create trigger stxp_touch_%1$s before insert or update on public.%1$s for each row execute function public.stxp_touch_server_updated_at()', t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. Merge functions (pure jsonb, deterministic, commutative, idempotent; mirrors sync-core.js)
-- ---------------------------------------------------------------------------

-- 3.1 Progress: union mastery, OR cleared, max best*, per-device attempts max then sum
create or replace function public.stxp_merge_progress(a jsonb, b jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
  att jsonb;
begin
  a := coalesce(a, '{}'::jsonb);
  b := coalesce(b, '{}'::jsonb);
  select coalesce(jsonb_object_agg(dev, max_n), '{}'::jsonb) into att
  from (
    select dev, max(n) as max_n
    from (
      select key as dev, (value)::int as n from jsonb_each_text(coalesce(a -> 'attemptsByDevice', '{}'::jsonb))
      union all
      select key as dev, (value)::int as n from jsonb_each_text(coalesce(b -> 'attemptsByDevice', '{}'::jsonb))
    ) s
    group by dev
  ) t;

  return jsonb_build_object(
    'mastery', coalesce(a -> 'mastery', '{}'::jsonb) || coalesce(b -> 'mastery', '{}'::jsonb),
    'cleared', coalesce((a ->> 'cleared')::boolean, false) or coalesce((b ->> 'cleared')::boolean, false),
    'bestStars', greatest(coalesce((a ->> 'bestStars')::int, 0), coalesce((b ->> 'bestStars')::int, 0)),
    'bestScore', greatest(coalesce((a ->> 'bestScore')::int, 0), coalesce((b ->> 'bestScore')::int, 0)),
    'bestCombo', greatest(coalesce((a ->> 'bestCombo')::int, 0), coalesce((b ->> 'bestCombo')::int, 0)),
    'attemptsByDevice', att,
    'lastPlayedAt', greatest(coalesce((a ->> 'lastPlayedAt')::bigint, 0), coalesce((b ->> 'lastPlayedAt')::bigint, 0))
  );
end;
$$;

-- 3.2 Wrong items: per-device count keeps the later one (tie: larger n); deletedAt = max; keep counts newer than deletedAt
create or replace function public.stxp_merge_wrong(a jsonb, b jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
  deleted bigint;
  counts jsonb := '{}'::jsonb;
  kept jsonb := '{}'::jsonb;
  rec record;
  existing jsonb;
begin
  a := coalesce(a, '{}'::jsonb);
  b := coalesce(b, '{}'::jsonb);
  deleted := greatest(coalesce((a ->> 'deletedAt')::bigint, 0), coalesce((b ->> 'deletedAt')::bigint, 0));

  for rec in select key as dev, value as v from jsonb_each(coalesce(a -> 'counts', '{}'::jsonb)) loop
    counts := jsonb_set(counts, array[rec.dev], rec.v, true);
  end loop;
  for rec in select key as dev, value as v from jsonb_each(coalesce(b -> 'counts', '{}'::jsonb)) loop
    existing := counts -> rec.dev;
    if existing is null
      or coalesce((rec.v ->> 'at')::bigint, 0) > coalesce((existing ->> 'at')::bigint, 0)
      or (coalesce((rec.v ->> 'at')::bigint, 0) = coalesce((existing ->> 'at')::bigint, 0)
          and coalesce((rec.v ->> 'n')::int, 0) > coalesce((existing ->> 'n')::int, 0)) then
      counts := jsonb_set(counts, array[rec.dev], rec.v, true);
    end if;
  end loop;

  for rec in select key as dev, value as v from jsonb_each(counts) loop
    if coalesce((rec.v ->> 'n')::int, 0) > 0 and coalesce((rec.v ->> 'at')::bigint, 0) > deleted then
      kept := jsonb_set(kept, array[rec.dev], rec.v, true);
    end if;
  end loop;

  return jsonb_build_object('counts', kept, 'deletedAt', deleted);
end;
$$;

-- 3.3 Translation: keep the one with larger updatedAt and non-empty stem; empty never erases existing
create or replace function public.stxp_merge_translation(a jsonb, b jsonb)
returns jsonb
language plpgsql
immutable
as $$
begin
  if a is null or jsonb_typeof(a) = 'null' or coalesce(a ->> 'stem', '') = '' then
    if b is null or jsonb_typeof(b) = 'null' or coalesce(b ->> 'stem', '') = '' then return null; end if;
    return b;
  end if;
  if b is null or jsonb_typeof(b) = 'null' or coalesce(b ->> 'stem', '') = '' then return a; end if;
  if coalesce((b ->> 'updatedAt')::bigint, 0) > coalesce((a ->> 'updatedAt')::bigint, 0) then return b; end if;
  return a;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Upsert functions (SECURITY INVOKER: still bound by RLS; user_id is always auth.uid())
--    Called from the client via PostgREST RPC: POST /rest/v1/rpc/stxp_upsert_xxx  body: { "p_rows": [ ... ] }
-- ---------------------------------------------------------------------------

create or replace function public.stxp_upsert_courses(p_rows jsonb)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.courses (user_id, id, name, is_demo, created_at, updated_at, deleted_at)
  select auth.uid(), r.id, r.name, coalesce(r.is_demo, false), r.created_at, r.updated_at, coalesce(r.deleted_at, 0)
  from jsonb_populate_recordset(null::public.courses, p_rows) r
  where auth.uid() is not null
  on conflict (user_id, id) do update
    set name = excluded.name,
        is_demo = excluded.is_demo,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    where excluded.updated_at >= public.courses.updated_at;
$$;

create or replace function public.stxp_upsert_chapters(p_rows jsonb)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.chapters (user_id, course_id, id, name, created_at, updated_at, deleted_at)
  select auth.uid(), r.course_id, r.id, r.name, r.created_at, r.updated_at, coalesce(r.deleted_at, 0)
  from jsonb_populate_recordset(null::public.chapters, p_rows) r
  where auth.uid() is not null
  on conflict (user_id, course_id, id) do update
    set name = excluded.name,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    where excluded.updated_at >= public.chapters.updated_at;
$$;

create or replace function public.stxp_upsert_questions(p_rows jsonb)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.questions (user_id, course_id, chapter_id, id, data, translation, updated_at, deleted_at)
  select auth.uid(), r.course_id, r.chapter_id, r.id, r.data, r.translation, r.updated_at, coalesce(r.deleted_at, 0)
  from jsonb_populate_recordset(null::public.questions, p_rows) r
  where auth.uid() is not null
  on conflict (user_id, course_id, chapter_id, id) do update
    set data = excluded.data,
        translation = public.stxp_merge_translation(public.questions.translation, excluded.translation),
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    where excluded.updated_at >= public.questions.updated_at;
$$;

create or replace function public.stxp_upsert_progress(p_rows jsonb)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.progress (user_id, course_id, chapter_id, data, updated_at)
  select auth.uid(), r.course_id, r.chapter_id, r.data, r.updated_at
  from jsonb_populate_recordset(null::public.progress, p_rows) r
  where auth.uid() is not null
  on conflict (user_id, course_id, chapter_id) do update
    set data = public.stxp_merge_progress(public.progress.data, excluded.data),
        updated_at = greatest(public.progress.updated_at, excluded.updated_at);
$$;

create or replace function public.stxp_upsert_wrong_items(p_rows jsonb)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.wrong_items (user_id, key, course_id, chapter_id, question_id, data, updated_at)
  select auth.uid(), r.key, r.course_id, r.chapter_id, r.question_id, r.data, r.updated_at
  from jsonb_populate_recordset(null::public.wrong_items, p_rows) r
  where auth.uid() is not null
  on conflict (user_id, key) do update
    set course_id = excluded.course_id,
        chapter_id = excluded.chapter_id,
        question_id = excluded.question_id,
        data = public.stxp_merge_wrong(public.wrong_items.data, excluded.data),
        updated_at = greatest(public.wrong_items.updated_at, excluded.updated_at);
$$;

create or replace function public.stxp_upsert_preferences(p_rows jsonb)
returns void
language sql
security invoker
set search_path = public
as $$
  insert into public.preferences (user_id, data, updated_at)
  select auth.uid(), r.data, r.updated_at
  from jsonb_populate_recordset(null::public.preferences, p_rows) r
  where auth.uid() is not null
  on conflict (user_id) do update
    set data = excluded.data,
        updated_at = excluded.updated_at
    where excluded.updated_at >= public.preferences.updated_at;
$$;

-- "Delete cloud data" in the app: clear every sync row of the current account
create or replace function public.stxp_delete_my_data()
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  delete from public.wrong_items where user_id = auth.uid();
  delete from public.preferences where user_id = auth.uid();
  delete from public.progress where user_id = auth.uid();
  delete from public.questions where user_id = auth.uid();
  delete from public.chapters where user_id = auth.uid();
  delete from public.courses where user_id = auth.uid();
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Table grants: anon has no table access; upsert functions are not granted to anon either
-- ---------------------------------------------------------------------------

revoke all on table public.courses, public.chapters, public.questions, public.progress, public.wrong_items, public.preferences from anon;
revoke all on table public.courses, public.chapters, public.questions, public.progress, public.wrong_items, public.preferences from public;
grant select, insert, update, delete on table public.courses, public.chapters, public.questions, public.progress, public.wrong_items, public.preferences to authenticated;

revoke all on function public.stxp_upsert_courses(jsonb) from public, anon;
revoke all on function public.stxp_upsert_chapters(jsonb) from public, anon;
revoke all on function public.stxp_upsert_questions(jsonb) from public, anon;
revoke all on function public.stxp_upsert_progress(jsonb) from public, anon;
revoke all on function public.stxp_upsert_wrong_items(jsonb) from public, anon;
revoke all on function public.stxp_upsert_preferences(jsonb) from public, anon;
revoke all on function public.stxp_delete_my_data() from public, anon;
revoke all on function public.stxp_merge_progress(jsonb, jsonb) from public, anon;
revoke all on function public.stxp_merge_wrong(jsonb, jsonb) from public, anon;
revoke all on function public.stxp_merge_translation(jsonb, jsonb) from public, anon;
grant execute on function public.stxp_upsert_courses(jsonb) to authenticated;
grant execute on function public.stxp_upsert_chapters(jsonb) to authenticated;
grant execute on function public.stxp_upsert_questions(jsonb) to authenticated;
grant execute on function public.stxp_upsert_progress(jsonb) to authenticated;
grant execute on function public.stxp_upsert_wrong_items(jsonb) to authenticated;
grant execute on function public.stxp_upsert_preferences(jsonb) to authenticated;
grant execute on function public.stxp_delete_my_data() to authenticated;
grant execute on function public.stxp_merge_progress(jsonb, jsonb) to authenticated;
grant execute on function public.stxp_merge_wrong(jsonb, jsonb) to authenticated;
grant execute on function public.stxp_merge_translation(jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 6. Row level security (RLS): every operation requires auth.uid() = user_id
-- ---------------------------------------------------------------------------

alter table public.courses enable row level security;
alter table public.chapters enable row level security;
alter table public.questions enable row level security;
alter table public.progress enable row level security;
alter table public.wrong_items enable row level security;
alter table public.preferences enable row level security;

do $$
declare
  t text;
  p record;
begin
  foreach t in array array['courses', 'chapters', 'questions', 'progress', 'wrong_items', 'preferences'] loop
    for p in
      select * from (values
        ('select', 'using (auth.uid() = user_id)'),
        ('insert', 'with check (auth.uid() = user_id)'),
        ('update', 'using (auth.uid() = user_id) with check (auth.uid() = user_id)'),
        ('delete', 'using (auth.uid() = user_id)')
      ) as v(cmd, clause)
    loop
      execute format('drop policy if exists stxp_%1$s_%2$s on public.%3$I', t, p.cmd, t);
      execute format('create policy stxp_%1$s_%2$s on public.%3$I for %4$s to authenticated %5$s', t, p.cmd, t, p.cmd, p.clause);
    end loop;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Notes
-- ---------------------------------------------------------------------------
-- * The client uses the anon/publishable key plus the signed-in access token; anon has no table grants, so unauthenticated requests fail.
-- * Writes: upsert functions overwrite user_id with auth.uid(); conflict targets include user_id, so other users' rows cannot be touched;
--   LWW (courses/chapters/preferences/question rows) and union merges (progress/wrong_items/translation) are atomic in the database.
-- * Reads: GET /rest/v1/<table>?user_id=eq.<own uid>; RLS filters again.
-- * Deletes are soft (deleted_at > 0 or wrong_items.data.deletedAt); rows stay so deletes propagate across devices.
-- * Account removal: deleting the user in Authentication -> Users cascades to all data;
--   "Delete cloud data" in the app calls stxp_delete_my_data() to clear this account's rows.
