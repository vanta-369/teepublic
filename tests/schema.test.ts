// What the database is allowed to hold, asserted against the migration files.
//
// HONEST SCOPE. These read the SQL that ships; they do not connect to Postgres.
// They can prove that the shipped schema declares the right columns, policies
// and function properties, and that no migration reintroduces a column the
// Privacy Policy says does not exist. They CANNOT prove that a given Supabase
// project has had them applied, or exercise RLS against a live server — that is
// listed under remaining risks, with the manual check to run.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

declare const __REPO_ROOT__: string;
const ROOT = __REPO_ROOT__;
const MIGRATIONS = path.join(ROOT, "apps/dashboard/supabase/migrations");

function sql(file: string): string {
  return readFileSync(path.join(MIGRATIONS, file), "utf8");
}

const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
const UPLOAD_STATS = sql("0009_upload_stats.sql");
const LOCKDOWN = sql("0010_lock_legacy_writes.sql");
const CLEANUP = sql("0011_cleanup_legacy_data.sql");

/** Strip comments so an assertion is about executable SQL, not prose. */
function executable(text: string): string {
  return text
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");
}

// ── The aggregate counter table ─────────────────────────────────────────────

test("upload_stats declares exactly the three permitted columns", () => {
  const body = /create table if not exists public\.upload_stats \(([\s\S]*?)\n\);/.exec(
    UPLOAD_STATS,
  )?.[1];
  assert.ok(body, "table definition not found");

  const columns = executable(body)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("constraint"))
    .map((l) => l.split(/\s+/)[0]);

  assert.deepEqual(columns, ["user_id", "total_upload_count", "updated_at"]);
});

test("upload_stats holds none of the forbidden upload details", () => {
  const forbidden = [
    "design_id",
    "listing_url",
    "title",
    "filename",
    "description",
    "tags",
    "image",
    "platform",
    "published_at",
  ];
  const def = /create table if not exists public\.upload_stats \(([\s\S]*?)\n\);/.exec(
    UPLOAD_STATS,
  )![1];
  for (const col of forbidden) {
    assert.ok(!new RegExp(`\\b${col}\\b`).test(def), `upload_stats declares "${col}"`);
  }
});

// ── Row Level Security ──────────────────────────────────────────────────────

test("upload_stats has RLS on, and users may only SELECT their own row", () => {
  assert.match(UPLOAD_STATS, /alter table public\.upload_stats enable row level security/);

  const policies = [...UPLOAD_STATS.matchAll(/create policy\s+"([^"]+)"\s+on public\.upload_stats\s+for\s+(\w+)/g)];
  assert.equal(policies.length, 1, "exactly one policy");
  assert.equal(policies[0][2], "select");
  assert.match(UPLOAD_STATS, /using \(\(select auth\.uid\(\)\) = user_id\)/);
});

test("no user-facing write policy exists on upload_stats", () => {
  for (const verb of ["insert", "update", "delete"]) {
    assert.ok(
      !new RegExp(`on public\\.upload_stats for ${verb}`).test(UPLOAD_STATS),
      `a ${verb} policy would let a user edit their own count`,
    );
  }
});

// ── The increment RPC ───────────────────────────────────────────────────────

test("increment_upload_count takes no arguments and derives the user server-side", () => {
  const fn = /create or replace function public\.increment_upload_count\(\)([\s\S]*?)\n\$\$;/.exec(
    UPLOAD_STATS,
  );
  assert.ok(fn, "function not found, or it takes parameters");

  const body = fn[1];
  assert.match(body, /security definer/, "must be able to write a table with no write policy");
  assert.match(body, /set search_path = public/, "definer rights must be pinned to a schema");
  assert.match(body, /uid\s+uuid\s*:=\s*auth\.uid\(\)/, "the user comes from auth.uid()");
  assert.match(body, /if uid is null then\s*\n\s*raise exception/, "anonymous callers are rejected");
  // A single atomic statement, so concurrent calls cannot lose an increment.
  assert.match(body, /on conflict \(user_id\) do update/);
  assert.match(body, /total_upload_count = s\.total_upload_count \+ 1/, "the delta is fixed at 1");
});

test("execute on increment_upload_count is granted only to authenticated users", () => {
  assert.match(UPLOAD_STATS, /revoke all on function public\.increment_upload_count\(\) from public/);
  assert.match(UPLOAD_STATS, /grant execute on function public\.increment_upload_count\(\) to authenticated/);
});

test("the read RPC runs as the caller, so RLS applies", () => {
  const fn = /create or replace function public\.get_my_upload_count\(\)([\s\S]*?)\$\$;/.exec(
    UPLOAD_STATS,
  );
  assert.ok(fn);
  assert.match(fn[1], /security invoker/);
  assert.match(fn[1], /where user_id = auth\.uid\(\)/);
});

// ── Migration from the old event log ────────────────────────────────────────

test("0009 backfills from upload_events without modifying it", () => {
  assert.match(UPLOAD_STATS, /from public\.upload_events\s*\n\s*group by user_id/);
  const exec = executable(UPLOAD_STATS);
  for (const destructive of [
    /delete from public\.upload_events/,
    /drop table[^\n]*upload_events/,
    /truncate[^\n]*upload_events/,
    /update public\.upload_events/,
  ]) {
    assert.ok(!destructive.test(exec), `0009 must not run ${destructive}`);
  }
});

test("0009 retires the time-bucketed stats RPC", () => {
  assert.match(UPLOAD_STATS, /drop function if exists public\.get_upload_stats\(text\)/);
});

// ── Lockdown ────────────────────────────────────────────────────────────────

test("0010 revokes write policies on every legacy table", () => {
  for (const policy of [
    "designs_insert_own",
    "designs_update_own",
    "spreadsheet_insert_own",
    "spreadsheet_update_own",
    "sales_reports_insert_own",
    "sales_reports_update_own",
    "upload_events_insert_own",
  ]) {
    assert.ok(LOCKDOWN.includes(policy), `0010 does not revoke ${policy}`);
  }
});

test("0010 revokes the browser's write access to the public designs bucket", () => {
  assert.match(LOCKDOWN, /drop policy if exists "designs_objects_insert_authenticated" on storage\.objects/);
  assert.match(LOCKDOWN, /drop policy if exists "designs_objects_update_authenticated" on storage\.objects/);
});

test("0010 deletes nothing", () => {
  const exec = executable(LOCKDOWN);
  for (const destructive of [/\bdelete from\b/i, /\bdrop table\b/i, /\btruncate\b/i]) {
    assert.ok(!destructive.test(exec), `0010 contains ${destructive}`);
  }
  // The bucket flip is documented but not executed.
  assert.ok(
    !/^\s*update storage\.buckets/m.test(exec),
    "flipping the bucket private must stay a documented step, not an executed one",
  );
});

// ── Cleanup is inert until approved ─────────────────────────────────────────

test("0011 is inert: no destructive statement is uncommented", () => {
  const exec = executable(CLEANUP);
  for (const destructive of [
    /\bdelete from\b/i,
    /\bdrop table\b/i,
    /\btruncate\b/i,
    /\bupdate public\./i,
    /\bupdate storage\./i,
  ]) {
    assert.ok(!destructive.test(exec), `0011 would execute ${destructive} - it must stay commented`);
  }
  assert.match(exec, /raise notice/, "0011 should announce that it did nothing");
});

// ── No migration reintroduces what was removed ──────────────────────────────

test("no migration after 0008 creates a table holding listing content", () => {
  for (const f of files.filter((n) => n.localeCompare("0008") > 0 && !n.startsWith("0008"))) {
    const exec = executable(sql(f));
    const creates = [...exec.matchAll(/create table if not exists public\.(\w+)/g)].map((m) => m[1]);
    for (const table of creates) {
      // upload_stats (0009), projects (0013: a project name + its count) and
      // trial_claims (0016: an email hash, a user id, a source) are the only
      // tables allowed after 0008 - none holds listing content.
      assert.ok(["upload_stats", "projects", "trial_claims"].includes(table), `${f} creates unexpected table "${table}"`);
    }
  }
});

// ── 0012: paid plans end with their subscription period ─────────────────────

test("0012 rules hold in the latest compute_access: an ended paid plan expires, the stored status never grants", () => {
  const latest = files.filter((f) => /create or replace function public\.compute_access/.test(sql(f))).pop();
  assert.equal(latest, "0018_access_sources_and_day_adjustments.sql", "compute_access must be (re)defined last by 0018");
  const exec = executable(sql(latest!));
  const branches = exec.slice(exec.indexOf("eff := case"), exec.indexOf("end;", exec.indexOf("eff := case")));
  // A pro plan with no current period is expired...
  assert.match(branches, /when p\.plan in \('pro_monthly','pro_quarterly','pro_yearly'\)\s+then 'expired'/);
  // ...and a stored 'active'/'trialing' that no branch backed cannot grant access.
  assert.match(branches, /when p\.account_status in \('active','trialing'\)\s+then 'expired'/);
  const fallback = branches.slice(branches.lastIndexOf("else"));
  assert.ok(branches.indexOf("then 'active'") < branches.lastIndexOf("else"));
  assert.ok(!/'active'|'trialing'/.test(fallback.replace(/account_status/g, "")), "ELSE must not yield a granting status literal");
  // can_access still comes only from the effective status.
  assert.match(exec, /'can_access',\s+eff in \('trialing','active'\)/);
});

test("0012 modifies no data", () => {
  const exec = executable(sql("0012_expire_paid_plans.sql"));
  assert.ok(!/(update|delete|insert|drop|truncate|alter)/i.test(exec), "0012 must only replace the function");
});

// ── 0013: projects - a name and a count, nothing about designs ──────────────

const PROJECTS = files.includes("0013_projects.sql") ? sql("0013_projects.sql") : "";

test("0013: projects declares exactly id, user_id, name, upload_count and timestamps", () => {
  const body = /create table if not exists public\.projects \(([\s\S]*?)\n\);/.exec(PROJECTS)?.[1];
  assert.ok(body, "projects table definition not found");
  const columns = executable(body)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("constraint"))
    .map((l) => l.split(/\s+/)[0]);
  assert.deepEqual(columns, ["id", "user_id", "name", "upload_count", "created_at", "updated_at"]);
});

test("0013: RLS is on and users never set upload_count themselves", () => {
  const exec = executable(PROJECTS);
  assert.match(exec, /alter table public\.projects enable row level security/);
  // A trigger keeps upload_count / user_id when a user updates a row.
  assert.match(exec, /new\.upload_count\s*:=\s*old\.upload_count/);
  assert.match(exec, /new\.user_id\s*:=\s*old\.user_id/);
});

test("0013: increment_project_upload_count checks the caller owns the project and bumps the total too", () => {
  const exec = executable(PROJECTS);
  const fn = exec.slice(exec.indexOf("create or replace function public.increment_project_upload_count"));
  assert.match(fn, /security definer/);
  assert.match(fn, /set search_path = public/);
  assert.match(fn, /auth\.uid\(\)/);
  assert.match(fn, /where id = p_project and user_id = uid/);
  assert.match(fn, /insert into public\.upload_stats/);
  assert.match(exec, /grant execute on function public\.increment_project_upload_count\(uuid\) to authenticated/);
});

test("0013: ownership is checked by row count, not FOUND (a PERFORM in between would reset FOUND)", () => {
  const exec = executable(PROJECTS);
  assert.match(exec, /get diagnostics touched = row_count/);
  assert.match(exec, /if touched = 0 then/);
});

// ── 0014: projects also count failed uploads - one more integer ─────────────

const FAILED = files.includes("0014_project_failed_count.sql") ? sql("0014_project_failed_count.sql") : "";

test("0014: adds only failed_count, which users can never set", () => {
  const exec = executable(FAILED);
  const added = [...exec.matchAll(/add column if not exists (\w+)/g)].map((m) => m[1]);
  assert.deepEqual(added, ["failed_count"]);
  assert.match(exec, /upload_count = 0 and failed_count = 0/);
  // The replaced trigger still keeps both counts and the owner.
  assert.match(exec, /new\.upload_count\s*:=\s*old\.upload_count/);
  assert.match(exec, /new\.failed_count\s*:=\s*old\.failed_count/);
  assert.match(exec, /new\.user_id\s*:=\s*old\.user_id/);
});

test("0014: record_project_upload_failure moves the caller's own project by 1 only", () => {
  const exec = executable(FAILED);
  const fn = exec.slice(exec.indexOf("create or replace function public.record_project_upload_failure"));
  assert.match(fn, /security definer/);
  assert.match(fn, /set search_path = public/);
  assert.match(fn, /if p_delta not in \(1, -1\) then/);
  assert.match(fn, /where id = p_project and user_id = uid/);
  assert.match(fn, /get diagnostics touched = row_count/);
  assert.match(fn, /if touched = 0 then/);
  assert.match(exec, /grant execute on function public\.record_project_upload_failure\(uuid, int\) to authenticated/);
});

// ── 0018: Paddle status reported separately; manual day adjustments ─────────

const M18 = files.includes("0018_access_sources_and_day_adjustments.sql")
  ? executable(sql("0018_access_sources_and_day_adjustments.sql"))
  : "";

test("0018: a current Paddle row is what compute_access reports, ahead of a manual grant", () => {
  const fn = M18.slice(M18.indexOf("create or replace function public.compute_access"), M18.indexOf("end; $$;"));
  // Provider first: a manual grant (always 'active') can no longer hide a Paddle 'trialing'.
  assert.match(fn, /order by \(s\.provider <> 'manual'\) desc, \(s\.status = 'active'\) desc/);
  // Any current row still grants - a shorter manual grant cannot shorten Paddle access.
  assert.match(fn, /paid_ok := sub_status is not null;/);
});

test("0018: admin_adjust_manual_access only ever touches manual rows and is audited", () => {
  const fn = M18.slice(M18.indexOf("create or replace function public.admin_adjust_manual_access"));
  assert.match(fn, /if not public\.is_admin\(\) then raise exception/);
  assert.match(fn, /log_activity\(target, 'admin\.adjust_access'/);
  assert.ok(!/update public\.profiles|delete from/i.test(fn), "must not touch profiles or delete rows");
  for (const m of fn.matchAll(/update public\.subscriptions[\s\S]*?;/g)) {
    assert.match(m[0], /provider = 'manual'/, "every subscriptions update is limited to manual rows");
  }
  const inserts = [...fn.matchAll(/insert into public\.subscriptions[\s\S]*?;/g)];
  assert.equal(inserts.length, 1);
  assert.match(inserts[0][0], /'manual'/);
});

test("0018 modifies no data outside its functions", () => {
  const outside = M18.replace(/\$\$[\s\S]*?\$\$/g, "");
  assert.ok(!/\b(update|delete|insert|drop|truncate|alter)\b/i.test(outside), "0018 must only (re)define functions");
});
