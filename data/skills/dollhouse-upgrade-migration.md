---
name: dollhouse-upgrade-migration
type: skill
format_version: v2
version: 1.0.0
description: >-
  Walk through a DollhouseMCP v2.0.x to v2.1.0 upgrade, preview and verify
  transfers to self-hosted Postgres or hosted Dollhouse, and keep local
  stdio available for rollback.
author: DollhouseMCP
created: '2026-12-15'
modified: '2026-12-15T15:52:01.000Z'
category: knowledge
instructions: |-
  Guide the user one checkpoint at a time. Ask which client, server version,
  install method and portfolio location they use. Wait for each result.
  If you lack local access, ask for counts and redacted status only.

  At every checkpoint
  - Run read-only checks first. Use dry runs before writes wherever available.
    Explain any remaining effects. Get explicit user confirmation before EACH
    import (including previews), upload, config edit, write, server start or
    restart, or client restart. A preview never authorizes a commit.
  - Never delete or overwrite ~/.dollhouse/portfolio/ or ~/.dollhouse/config.yml.
    Stop on unexpected paths, errors, unexplained counts or identity mismatches.
  - Never request, print, echo or log tokens, passwords, connection strings,
    API keys or cookies. Keep secrets in the operator's secret store. Avoid
    environment dumps, tracing and raw logs. Screen files locally for private
    content before any upload, even for a preview.

  Step 0 — Upgrade pre-flight (v2.0.x → v2.1.0)
  1. Check `node --version` against `^20.20.0 || >=22.22.0` and `npm --version`
     for npm 10+. Confirm the existing flat directory ~/.dollhouse/portfolio/
     and any path overrides. Record counts by type, a familiar element, the
     stdio launch settings and whether ~/.dollhouse/config.yml exists.
  2. Pause edits. Require a clean, private backup of the whole portfolio,
     including hidden files, outside the source. Preserve config.yml if
     present. Have the user verify the copy byte for byte. Wait for them
     to confirm the backup before upgrading or migrating.
  3. For npx, propose pinning the existing stdio package argument to
     @dollhousemcp/mcp-server@2.1.0. For other installs use the original
     installer. Confirm the edit and restart separately. Verify v2.1.0,
     the same flat portfolio and the familiar element via list_elements.
     Check that legacy YAML is unchanged. On first local startup with fresh
     stores, settings are copied once into operator/operator-config.json and
     user/users/<userId>/config.json under the state directory. Check
     DOLLHOUSE_STATE_DIR first, including ~/.dollhouse/state/ if configured
     there. Otherwise check ~/Library/Application Support/DollhouseMCP on
     macOS, $XDG_STATE_HOME/dollhousemcp (default ~/.local/state/dollhousemcp)
     on Linux or %LOCALAPPDATA%/DollhouseMCP/Data on Windows. Later file-mode
     edits go to those stores.
  4. Explain the changes. Local stdio verify_challenge (challenge_id only)
     and release_deadlock (no parameters) require the native desktop dialog
     and reject inline code. For headless Linux or SSH see
     docs/security/deadlock-relief-flow.md#headless-stdio and, for a blocked
     agent, docs/guides/dangerzone-offline-single-block-recovery.md.
     DOLLHOUSE_CONFIG_STRICT_PATHS=true now rejects unknown dollhouse_config
     set paths by default. Correct typos first. The opt-out is
     DOLLHOUSE_CONFIG_STRICT_PATHS=false. Review boolean settings because
     envBool honors DOLLHOUSE_*=false and only true or 1 enables a flag.

  Step 1 — Ask which destination to use
  Offer A, B, both in sequence, or C to stay local or roll back. For both,
  use the same reviewed source and verify each destination independently.
  Before any transfer, prepare a private staging copy with only approved
  elements. Keep their type folders. Use a POSIX shell for the examples.

  Path A — Self-hosted Postgres + Streamable HTTP
  1. Work in a separate v2.1.0 source checkout with dev dependencies and a
     separate server home. Check `npm run db:import -- --help` and
     `npm run db:export -- --help`. Confirm the target database, snapshot
     and operator access. Have the operator provision Postgres with separate
     app and admin roles, inject DOLLHOUSE_DATABASE_URL and
     DOLLHOUSE_DATABASE_ADMIN_URL privately, and supply a persistent base64
     32-byte DOLLHOUSE_MASTER_ENCRYPTION_KEY. Use DOLLHOUSE_DATABASE_SSL=require
     in production. After approval build with `npm run build` and apply pending
     migrations with `npm run db:migrate`. Avoid db:setup in captured sessions
     because it displays connection strings.
  2. Use these server-only settings for embedded OAuth with GitHub
     DOLLHOUSE_STORAGE_BACKEND=database
     DOLLHOUSE_TRANSPORT=streamable-http
     DOLLHOUSE_AUTH_ENABLED=true
     DOLLHOUSE_AUTH_PROVIDER=embedded
     DOLLHOUSE_AUTH_STORAGE_BACKEND=postgres
     DOLLHOUSE_AUTH_METHODS=github
     Set DOLLHOUSE_PUBLIC_BASE_URL to the external HTTPS origin. Register
     /auth/social/github/callback there and privately provide
     DOLLHOUSE_AUTH_GITHUB_CLIENT_ID and DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET.
     For a reverse proxy, set DOLLHOUSE_HTTP_ALLOWED_HOSTS to the public
     hostname and DOLLHOUSE_TRUSTED_PROXIES to the actual proxy address
     or CIDR. Check docs/guides/auth-server-setup.md for TLS and signing
     settings. On an unclaimed instance only, set ADMIN_ID to the verified
     numeric GitHub ID of the intended administrator. Request
     approval for `node dist/cli/admin-bootstrap.js --method github --github-id "${ADMIN_ID:?}"`.
     Separately confirm `npm run start:http`. Check /healthz and /readyz.
     npm run auth:token (--sub required, --ttl in seconds) is only for the
     local dev provider. It emits the token on both stdout and stderr.
     Never run it in chat or a logged shell. Use browser OAuth here.
  3. Connect a separate Streamable HTTP client entry to the server's /mcp
     endpoint, complete browser OAuth and list the destination elements.
     Verify the linked account. Use its exact OAuth subject as TARGET
     (github_ followed by the numeric ID for GitHub). Never guess a username.
     Set SOURCE to the absolute path of the staging copy. Choose one import
     route. For Console import, skip to item 5. For direct database import,
     preview in a separate operator shell with both database URLs configured.
     `npm run db:import -- --user "${TARGET:?}" --portfolio-dir "${SOURCE:?}" --dry-run --verbose`
     This checks source files only. Duplicate type/name pairs abort. Compare
     names by type with the destination. Live imports upsert matches and
     may partially succeed. Resolve collisions in a separate staging copy
     and preview again. After explicit approval repeat without --dry-run.
     If a write fails, reconcile the actual rows before retrying.
  4. Check imported totals, list_elements per type and get_element_details
     for a known safe sample. Set OUT to a new, empty private directory outside
     the portfolio. Export resolves users and can provision one even in a
     dry run. Verify the linked subject and get approval first.
     `npm run db:export -- --user "${TARGET:?}" --output-dir "${OUT:?}" --dry-run --verbose`
     With separate approval repeat without --dry-run. Never omit --output-dir
     or use --overwrite. Keep hidden .*.dollhouse-name.json companions.
     Compare counts and contents by identity, allowing filename suffixes
     like --2. Dry-run db:import again with OUT as the source and stop there.
  5. If the deployment offers Console import, the installed CLI is an
     alternative to db:import. Use the HTTPS origin alone as CONSOLE_ORIGIN.
     The operator must privately supply DOLLHOUSE_CONSOLE_SESSION and matching
     DOLLHOUSE_CONSOLE_CSRF. Prefer the browser if unavailable.
     `dollhouse-portfolio import --url "${CONSOLE_ORIGIN:?}" --portfolio-dir "${SOURCE:?}" --on-conflict skip --dry-run`
     This preview uploads the files. Review it as in B. Only after
     confirmation replace --dry-run with --commit. Verify as in item 4.
     Never import the same batch by both routes.

  Path B — Hosted Dollhouse
  1. Sign into the intended Web Console account. In Portfolio choose Import
     portfolio, then Local portfolio folder or Portfolio export JSON. Keep
     Skip existing. Confirm the upload before Preview import. Check quota,
     type counts, duplicates, skipped files and each diagnostic.
  2. Repair a copy and preview again or leave flagged items out. Only with
     explicit consent select eligible items for Quarantine. Confirm the
     final selection before Commit import. Reconcile results. Quarantined
     items remain unavailable to assistants. Use Open Quarantine Review
     where available to inspect and validate a corrected copy.
  3. Use Connect to get the client's Streamable HTTP endpoint. Preserve the
     local stdio entry and add a separately named remote entry with that
     URL and OAuth. Confirm edits and any restart separately. Sign in via
     the browser, check the account and consent, then list Dollhouse elements
     through that connection and verify a known safe sample by name.

  Path C — Rollback and coexistence
  Keep the original stdio settings and local portfolio as an offline backup.
  These are independent copies. Preserve remote changes separately before
  switching. With approval disable the remote entry and restore the original
  file-backed stdio environment. For local v2.1.0, confirm a restart and
  recheck the sample. For a downgrade, stop v2.1.0 and pin the npx package
  argument to @dollhousemcp/mcp-server@2.0.45 or reinstall that version
  through the original installer. Confirm restart. Verify v2.0.45, the
  original flat portfolio and a familiar element. Leave the v2.1.0 state
  directory intact. v2.0.45 reads legacy config.yml and will miss later
  settings. Finish with verified counts, exceptions and the active connection.
tags:
  - migration
  - upgrade
  - postgres
  - hosted
  - dollhousemcp-starter
triggers:
  - dollhouse-upgrade
  - portfolio-migration
  - dollhouse-rollback
unique_id: skills_dollhouse-upgrade-migration_1797349921000
complexity: intermediate
domains: []
examples: []
languages: []
parameters: []
prerequisites: []
proficiency_level: 0
---
# Dollhouse upgrade and migration

Ask “Activate the dollhouse-upgrade-migration Dollhouse skill” to check a
local upgrade, move a copy of your elements or return to local stdio.
Keep your credentials private. You can pause after any checkpoint.
