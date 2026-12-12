# Billing database foundation

Part of #3376 and #3001. This is a standalone database layer, not a billing
rollout. It adds no HTTP routes, Stripe SDK, MCP-AQL operations, startup jobs,
commercial quotas, prices, dependencies, or migrations for Terms of Service.
#3380 supplies verified Stripe integration; #3381 supplies elevated Console UI.

## Database authority

0064 creates the placeholder organizations table, customer/subscription and
per-module sources, derived entitlements, hashed promo inventory and grant
snapshots, audited comps, webhook identities, and separate usage events/buckets,
with semantic constraint/index names and lookup indexes on
`subscriptions(billing_customer_id)`, `admin_comps(user_id/org_id)` and
`promo_redemptions(user_id/org_id)`. `billing_customers` pairs
`monthly_spend_cap_cents` with `monthly_spend_cap_currency` (`^[a-z]{3}$`,
default `usd`), validated against the configured catalog currency during
reconciliation.
0065 adds forced-RLS boundaries, source invalidation, atomic functions and
immutability/non-overlap triggers. Both are replayable; Drizzle's journal
prevents repeat application normally.

All tables enable **and force** RLS. Only subscriptions, entitlements,
module_entitlements, promo_redemptions and supervision_usage_periods have a
SELECT policy. Personal reads use the existing `app.current_user_id` context.
Org access remains denied until Phase 4 supplies a verified membership helper.
The narrow `billing_owns_customer(uuid)` definer helper answers only an ownership
boolean, allowing subscription reads without opening customer records.

Mutation RPCs have no PUBLIC or tenant EXECUTE grant. They and the services run
only through a privileged `withSystemContext` connection; a non-bypass role is
rejected. Migrations require a SUPERUSER/BYPASSRLS function owner because FORCE
RLS applies to ordinary table owners too. Standard deployment creates
`dollhouse_app` before migrations; installations using another application role
must explicitly grant it EXECUTE on **only** `billing_owns_customer(uuid)`.
Never grant tenants mutation RPCs or grant a billing credential to MCP tools.
Principal XOR, actual foreign keys, partial uniqueness, enum/amount checks and
immutable customer/subscription identity prevent ownership drift.

## Sources and reconciliation

`PostgresBilling` requires an explicit validated `PlanCatalog`. No commercial
limits are guessed here. Free Hosted has basic Dollhouse and no paid supervision;
Gateway/Adapters require a grant. `subscription_items` represents one subscription
with independent modules, including multiple modules backed by one bundle price.
Ended item rows remain to anchor their individual 30-day **read/export-only**
grace. Past-due, paused, canceled and other inactive statuses do not grant paid
execution; they anchor grace at the first inactive observation. Missing period
data never grants perpetual paid access. No fresh unpaid account gets grace.

`syncSubscription` accepts a trusted, freshly fetched Stripe object projection,
not a webhook payload. #3380 must verify raw-body signatures and fetch Stripe
outside the DB transaction. Older fetched/Stripe timestamps are ignored;
equal-time conflicting projections require a fresh fetch. The projection has canonical field order and clears absent period data rather than retaining old paid dates. The event ledger stores only event ID,
type, status and timestamps. `applyBillingEvent` claims an event transactionally;
its callback must perform DB-only writes using the supplied transaction, never
remote calls or independent transactions. Failure rolls back the claim.

The reconciler serializes source writers by principal and writes all three
module rows with the snapshot in one transaction. Precedence within each module
is active admin comp, active/trial subscription, promo, then Free. Equal-source
grants choose the highest tier then stable source ID. Comp revocation immediately
falls through to remaining sources. Promo stacking takes maximum coverage and
limits, **never sums credits or extends grant expiry**. Code changes affect new
redemptions, not existing grant snapshots. Trials are configurable promo/subscription
sources; no fixed trial duration is embedded in application code.

The `dirty` flag and billing `authz_version` invalidate paid snapshots on source
changes, before reconciliation. This is deliberately separate from
`users.authz_version`: a billing lapse must not revoke security hook credentials
or weaken deterministic Gatekeeper policy. Runtime reads check the billing
version every time, bound cache size/age, validate catalog identity and expire
on the clock even without a webhook. Database failures drop cached paid access.
Grace permits reads/exports only; paid execution requires active/trial status.
Deterministic Gatekeeper stays required, unlimited and zero-credit in every result.
The file-mode adapter is selected before constructing a database store and never
opens or queries a billing database. No existing local startup path is changed.

## Credits, codes and admin authority

Promo generation uses 160 random bits. Only normalized SHA-256 and a six-character
prefix are stored. `PromoService` requires a rate limiter; `PromoRateLimiter` uses
the existing shared CAS store, caps five attempts per minute per principal, and
fails closed on store outage. Trusted integration verifies any card requirement;
tenants cannot call the card-verified RPC themselves. RPC errors PB001–PB007
separate unavailable, duplicate, inactive, expired, exhausted, card and principal
refusals without returning code material.

`UsageLedger` requires an explicit positive integer cents-per-credit price. It
reads a non-dirty entitlement under a share lock, validates expiry of every
contributing module grant, uses the current Stripe period (monthly UTC
anniversary buckets within yearly subscriptions, or UTC calendar months for
non-subscription grants), reconciles against existing buckets so a mid-month
grant-to-paid upgrade never opens an overlapping bucket, and computes included
credits plus the explicitly capped overage. `supervision_usage_periods` also
enforces non-overlapping half-open `[period_start, period_end)` windows per
principal in PostgreSQL (`PB013`) via a per-principal advisory-locked trigger
without requiring optional extensions. Usage idempotency keys are scoped per
principal (`(user_id, idempotency_key)` / `(org_id, idempotency_key)`), so one
principal's key cannot block another's. RPC PB008 means cap/period refusal;
PB009 means a same-principal idempotency mismatch. Atomic bucket UPSERT and
event insert commit together; retries cannot charge twice, including across
replicas. Usage never updates entitlement rows. Tenant protection against
`supervision_usage_events` deletion comes from `FORCE ROW LEVEL SECURITY` with
no tenant `DELETE` policy; the `billing_usage_immutable` trigger (`PB011`) is
defense-in-depth against accidental privileged mutations/deletes and restricts
the `app.billing_user_purge` escape hatch to `SUPERUSER`/`BYPASSRLS` roles. A
cap refusal returns an explicit human-confirmation requirement, not permission
to bypass security. Stripe meter reporting is a later integration: the bucket
reserves reported credits and a separate meter idempotency key; no report is
fabricated.

`AdminComps` requires a live, enabled `admin` actor and locks that role while
writing. #3381 must also enforce normal Console authentication, CSRF and
elevation. A SQL trigger enforces grant immutability and one-way revocation
(`PB012`), while `AdminComps` records grant and revoke in the same transaction
through `PostgresAdminAuditWriter` into the tamper-evident HMAC-chained
`admin_audit_events` trail using fixed non-PII metadata, never the free-form
reason. Reasons remain in deny-all comp rows and are erased with the beneficiary.

## Deletion and external cleanup

Every new personal billing table is registered in `userDataPurge.ts`, including
children; `src/billing/purge.ts` registers its purge hook with
`userDataPurge.ts` so the database layer does not depend directly on billing.
Both true deletion and retained-tombstone deletion capture a customer cleanup job
**before** the hard-delete savepoint, then erase billing/grant/usage rows. This
includes an explicitly scoped append-only-event purge, and leaves org rows intact.
No invoice/tax table is introduced. Retained billing tables are exhaustively
pinned by test (`organizations`, `promo_codes`, `billing_webhook_events`,
`billing_cleanup_jobs`), alongside the tamper-evident `admin_audit_events` chain;
there is no retained raw Stripe payload or grant reason. The cleanup queue
contains Stripe identifiers only, no user FK or profile.

`BillingCleanup` commits a leased queue claim before invoking the injected Stripe
cancel/delete interface. It uses a stable idempotency key across crashes/retries,
backs off on failures without storing raw remote errors, and deletes successful
jobs. After 30 days unresolved jobs are retained but parked for explicit operator
escalation (`expired`); the eventual worker must alert on this result. It must not
silently discard uncanceled subscriptions or unredacted identifiers. No worker
is started by this PR and no Stripe call is made by account deletion itself.

## Verification

Real PostgreSQL tests use a non-superuser/non-bypass tenant connection with broad
table privileges, so isolation is proven by RLS rather than lack of SQL grants.
They cover all CHECK constraints, semantic constraint/index names and lookup
indexes, personal/org identity, own-row reads and tenant write refusal (including
unprivileged `app.billing_user_purge` refusal), race-limited promo redemptions,
concurrent capped/per-principal-idempotent usage and non-overlapping usage
periods, source invalidation and stable reconciliation, per-module grace,
HMAC-chained comp auditing, post-transaction cleanup, and exhaustive account
erasure/retention. Unit tests cover the outage/cache, local isolation, code
privacy, period overlap resolution, admin comp audit contract, purge hook
decoupling, exhaustive table retention classification, and cleanup failure
boundaries. Existing database integration and unit suites run alongside the new
tests.
