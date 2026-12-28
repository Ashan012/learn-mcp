# TENANCY.md: Stockroom's tenancy decision record

This is the tenancy decision record for the Stockroom sales MCP server
(step 07). It compares the three isolation models, records the choice for each
kind of customer, and lists where the tenant context comes from and how it is
proven.

## 1. The three isolation models

| Model | How data is kept apart | Isolation | Cost | Migrations | Noisy neighbours | Backups and restore | Compliance |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Shared schema with row-level security** (pool) | One set of tables for every company; every row carries `org_id`; Postgres policies filter by the company set for the transaction | Weakest at the storage layer, strong at the database, if every table has forced RLS and the app always sets the company per transaction | Lowest: one database, one Hyperdrive config, one set of tables | One migration runs once for everyone | Shared compute: one heavy tenant can slow others, handled with per-company limits | Restores everyone together; point-in-time restore would restore all tenants | Hard to promise a customer that its data sits nowhere near another's |
| **Schema per tenant** (bridge) | One schema per company in a shared database, each with its own tables | Medium: a query must name the right schema; search_path mistakes can cross schemas | Medium: one database, but one set of tables and grants per company | Every migration runs once per schema, with a loop and a record | Shared compute still | Restores everyone together; per-schema dump is possible | Better than shared tables, but data is still in the same database |
| **Database (or Neon project) per tenant** (silo) | Each company has its own database and its own Hyperdrive config | Strongest: a bug in one company's code path cannot read another company's rows, because they are not in the same database | Highest: one database branch/project and Hyperdrive config per company, plus its own migrations | Every migration runs on every tenant database; a script must keep them in sync | Isolated: one company's load does not touch another's database (neon compute per branch can still be scaled) | Independent restore and branch per company | Easiest to satisfy a customer that requires its own database |

## 2. Decision

**Stockroom uses shared schema with forced row-level security for most
companies (the `shared` tier), and a dedicated Neon database for an
`enterprise` tier.**

- **Shared tier (default).** Small distributors and retailers share one set of
  tables in the shared database. Every business table has `org_id`, forced
  row-level security, and a policy that compares `org_id` with
  `current_setting('app.tenant_id', true)`. The company is set once per
  transaction through `forTenant()`. A company with no row in `public.tenants`
  is on this tier.
- **Enterprise tier.** A large customer that needs its own database (for
  isolation, compliance or noisy-neighbour reasons) gets its own Neon database
  and its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`), with the same
  numbered migrations applied to it. The same forced RLS is turned on there too,
  so the code path is the same and a missing company setting still returns no
  rows.
- **Why not schema per tenant.** It adds a set of tables and grants per
  company without the isolation of a separate database; the two real choices
  are the cheap shared pool and the strong dedicated silo.
- **Noisy neighbours.** Per-company limits (in later steps, Durable Objects
  and billing) protect the shared tier; a company whose workload cannot be
  limited moves to the enterprise tier.
- **The tenant router (`src/db.ts`)** is the only place that turns a tier into
  a database connection. Tool code calls `forTenant(ctx, fn)` and never knows
  which database it reached.

## 3. Where the tenant context comes from

The company (`orgId`), user (`userId`), role and tier are resolved once per
request by `callerFrom()` in `src/tenant.ts`:

1. The company comes only from the verified token's `org_id` claim. The user
   picks the company when connecting through OAuth; a token speaks for one
   company for its whole life. No tool takes an `org_id` or `user_id` input,
   and there is no tool that switches company.
2. On every request the user's membership and current role are re-read from
   the `member` table in D1. A removed member or a demoted admin loses access
   on the very next call, even while their token is still valid.
3. The tier is read from `public.tenants` in the shared database.

Tenant-scoped helpers in `src/tenant.ts` are used by every feature that names
something the server stores or sends:

| Helper | Purpose |
| --- | --- |
| `tenantKey(ctx, ...parts)` | KV keys, always starting `org:<orgId>:` (for example `org:<orgId>:settings`) |
| `tenantObjectName(ctx)` | Durable Object names: `org:<orgId>:user:<userId>` |
| `TenantEnvelope` / `tenantEnvelope(ctx, requestId)` | `{ orgId, userId, requestId }` carried by later queue messages, Workflow runs, tasks and events; the handler re-checks membership and role before a consequential action |

Every place the server touches company data:

- **Tools and prompts/resources:** every handler calls `callerOrDeny()` first
  and passes the resolved context to `forTenant()`. The server registers no
  resources or prompts.
- **Neon business tables:** self-hosted in the shared database or the
  dedicated database, both with forced RLS; `forTenant()` sets the company per
  transaction with `set_config('app.tenant_id', $1, true)`.
- **Settings cache (Workers KV):** key `org:<orgId>:settings`, cleared on
  every update.
- **Auth data (D1):** membership lookups use the verified `userId` and the
  `orgId` from the token.
- **Logs and errors:** only the Postgres error code is logged; messages and
  details that could repeat row values are never logged or returned.

## 4. A company's life

- **Create:** every new sign-up gets a personal company and is its admin (step
  4, organization plugin). A company that should be on the enterprise tier is
  registered by the operator with a row in `public.tenants`
  (`tier = 'enterprise'`, `database_binding = 'HYPERDRIVE_ENTERPRISE'`) after
  its dedicated database has been created and migrated.
- **Invite:** `invite_member` (admin only) writes a pending invitation with a
  code. The server sends no email, so the admin shares the code by hand. The
  invitee signs in with the invited email and enters the code on the Choose a
  company page, which calls Better Auth's `accept-invitation` endpoint.
- **Accept:** the invitation is accepted only for a signed-in user whose
  verified email matches the invitation's email. **Limit:** because the server
  sends no email, anyone who gets the invite code and controls the invited
  email address can accept it; the code expires after 7 days.
- **Switch:** `list_my_companies` lists the user's companies and tells them to
  reconnect the connector and choose another company. No tool changes the
  company a token speaks for.
- **Remove:** `remove_member` (admin only) deletes the membership row; the
  removed person's next call is refused. An admin cannot remove themselves or
  the company's last admin.
- **Close:** stop the company's sign-ins, delete its rows in every store (its
  database rows, its KV entries under `org:<orgId>:`, its memberships and
  invitations in D1) and record that it was done. For a dedicated-tier
  company, its Neon database is deleted after its data is exported or its
  retention period ends.
- **Per-company sign-in (optional):** Better Auth's SSO plugin can link one
  company's OIDC identity provider to its organization, so its staff land in
  that company as members. A user who belongs to two companies still picks
  the company at connection time; the SSO link proves who they are, not which
  single company they work in.

## 5. Migrations across every tenant database

`npm run db:migrate:all` runs the same numbered migrations on `DATABASE_URL`
(the shared database) and on every dedicated tenant database listed in
`ENTERPRISE_DATABASE_URLS`, so one run brings all of them to the same version.

## 6. Test results

Run on 27 December 2026 with `npm test` and `npm run typecheck` in
`step-07-multi-tenancy/`. The full suite: **11 test files, 87 tests passed**.

- `test/tenancy/cross-tenant.test.ts`: cross-tenant suite (shared-tier company
  A against enterprise-tier company B: guessed order ids, removed WHERE
  clause under RLS, forced org switch, org_id arguments, KV keys, membership
  removal and admin demotion) — result: **14 tests passed**
- `test/tenant.test.ts`: tenant helper unit tests (`tenantKey`,
  `tenantObjectName`, `tenantEnvelope`) — result: **4 tests passed**
- `test/rls.test.ts`, `test/matrix.test.ts`, `test/gaps.test.ts`: RLS and data
  matrix checks including `company_settings` — result: **32 tests passed**
  (9 + 17 + 6). The matrix skips `public.tenants` for the per-company canary
  reads, because it is the routing directory (no business rows, no RLS by
  design), and instead checks that the connector can only read it.
- `test/company.test.ts` (5), `test/sales.test.ts` (20),
  `test/query-check.test.ts` (2), `test/roles.test.ts` (4),
  `test/auth.test.ts` (5), `test/signup.test.ts` (1) — all passed
- `npm run typecheck`: **passed** (no errors)

Notes from the run:

- Each tool call in this step makes one Neon connection to read the company's
  tier and one for the tenant transaction. From a high-latency link to Neon
  that makes a test with several calls take 20s or more, so `vitest.config.ts`
  sets `testTimeout: 60_000`. In the deployed Worker, Hyperdrive pools the
  connections, so this cost is in the tests only.
- The Neon client error listener logs only the error code, as designed; a
  dropped connection during a long test run shows up in the log as a code and
  never as row data.
