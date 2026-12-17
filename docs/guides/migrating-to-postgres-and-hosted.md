# Upgrade to v2.1.0 and move a portfolio to Postgres or hosted Dollhouse

> **Prefer a guided upgrade?** Ask your AI client “Activate the
> [dollhouse-migration-guide](../../data/ensembles/dollhouse-migration-guide.md)
> Dollhouse ensemble, then activate the
> [dollhouse-upgrade-migration](../../data/skills/dollhouse-upgrade-migration.md)
> Dollhouse skill.” You can also activate the skill alone. Direct activation
> returns the full walkthrough in v2.1.0.
>
> **Already using v2.0.x?** Existing portfolios may lack these starters.
> Complete the backup below first. Install missing elements from the
> [Dollhouse Collection](https://dollhousemcp.github.io/collection/) when
> available, or copy the linked v2.1.0 files from `data/` into the matching
> `ensembles/` and `skills/` folders. The ensemble also needs the
> [dollhouse-expert persona](../../data/personas/dollhouse-expert.md) in
> `personas/`. Check for existing names first and never replace your files.

You can upgrade locally and stop there. Moving elements to a server makes a
separate copy. Keep the original stdio connection available for offline work.

## Step 0 — Check the local upgrade

1. Run `node --version` and `npm --version` on the machine that launches
   Dollhouse. You need Node.js `^20.20.0 || >=22.22.0` and npm 10 or later.
   Record the current package version, client launch settings and any custom
   home, state or portfolio paths privately.
2. Check the existing flat directory `~/.dollhouse/portfolio/`. Ask your client
   to list your Dollhouse elements by type. Record counts and pick one familiar,
   non-sensitive element to check later. If you use a custom root, verify it
   before continuing.
3. **Pause edits and verify a clean backup before upgrading or migrating.**
   Copy the entire portfolio, including hidden files, into a new private
   location outside the source. Preserve `~/.dollhouse/config.yml` if present.
   Compare files byte for byte with your backup tool. Stop if the copy differs.
   Never delete or overwrite the original portfolio or YAML.
4. Upgrade with your original installer. For an `npx` stdio entry, keep the
   command and other arguments and pin the package argument to
   `@dollhousemcp/mcp-server@2.1.0`. Restart the client. Confirm the server
   reports v2.1.0 and the familiar element still loads from the same flat
   portfolio. Reconcile any unexpected changes before moving on.

If an assistant is helping, have it start with read-only checks, preview
writes where possible and wait for explicit approval before each import
(including previews), upload, configuration edit, write or restart. Never
print, echo, log or paste tokens, passwords, API keys, cookies or connection
strings. Share only counts and redacted results.

### Where settings live

On first local stdio startup with empty stores, v2.1.0 splits the legacy
settings into `operator/operator-config.json` and
`user/users/<userId>/config.json` under the state directory. Check that the
original `~/.dollhouse/config.yml` still matches the backup. Later local
settings changes go to the JSON stores. The portfolio can stay flat while
the settings use a different root.

Check `DOLLHOUSE_STATE_DIR` first, including `~/.dollhouse/state/` if configured
there. Without an override the config stores use these platform defaults.

| Platform | State directory |
| --- | --- |
| macOS | `~/Library/Application Support/DollhouseMCP/` |
| Linux | `$XDG_STATE_HOME/dollhousemcp/` or `~/.local/state/dollhousemcp/` |
| Windows | `%LOCALAPPDATA%\DollhouseMCP\Data\` |

A **fresh** local stdio install defaults to
`~/DollhouseMCP/users/local-user/portfolio/`. If your old elements seem
missing, check the client, user and effective paths before copying anything.

### Three changes to check

- **Desktop approval.** On local stdio, use `verify_challenge` with just
  `challenge_id` and `release_deadlock` with no parameters. Approve in the
  native desktop dialog. Inline `code` is rejected. On headless Linux or SSH,
  see [headless deadlock relief](../security/deadlock-relief-flow.md#headless-stdio)
  and, for a blocked agent, [offline recovery](dangerzone-offline-single-block-recovery.md).
- **Config paths.** `DOLLHOUSE_CONFIG_STRICT_PATHS=true` is the default.
  If `dollhouse_config set` rejects an unknown path, check its spelling.
  The compatibility opt-out is `DOLLHOUSE_CONFIG_STRICT_PATHS=false`.
- **Boolean flags.** Review any `DOLLHOUSE_*=false` settings you previously
  expected to enable a feature. For variables parsed by `envBool`, only
  `true` and `1` turn it on.

## Step 1 — Choose where to work

| Goal | Route |
| --- | --- |
| Operate your own database and MCP server | [A — Self-hosted Postgres](#path-a--self-hosted-postgres-and-streamable-http) |
| Use an account on hosted Dollhouse | [B — Web Console](#path-b--hosted-dollhouse) |
| Keep working locally or return to v2.0.45 | [C — Coexistence and rollback](#path-c--coexistence-and-rollback) |

For both A and B, finish one destination at a time. Use the same reviewed
source and keep a separate record of what each destination accepted. Before
any preview, check the selected files locally for secrets, personal data and
memories you want to keep offline. Prepare a separate staging copy with just
the approved files in their type folders.

## Path A — Self-hosted Postgres and Streamable HTTP

### Prepare the server and sign in

Use a separate server home and a v2.1.0 source checkout with development
dependencies. The `npm run` database scripts run from that checkout. Keep
these settings out of your local stdio entry. The examples use a POSIX shell.

1. Verify the database, separate application and administrator roles, and a
   restorable database snapshot. Use the operator's secret store to provide
   `DOLLHOUSE_DATABASE_URL` and `DOLLHOUSE_DATABASE_ADMIN_URL` for the same
   database. The server also needs a persistent `DOLLHOUSE_MASTER_ENCRYPTION_KEY`
   containing 32 bytes encoded as base64. Use `DOLLHOUSE_DATABASE_SSL=require`
   in production. The local Docker helper `db:setup` displays connection
   strings, so keep it out of captured sessions.
2. Check `npm run db:import -- --help` and `npm run db:export -- --help`.
   After approval, run `npm run build`. Review and apply any pending release
   migrations with `npm run db:migrate` before starting the service.
3. For embedded OAuth with GitHub, set the following in the server environment.
   Use the same deployment settings for bootstrap.

   ```dotenv
   DOLLHOUSE_STORAGE_BACKEND=database
   DOLLHOUSE_TRANSPORT=streamable-http
   DOLLHOUSE_AUTH_ENABLED=true
   DOLLHOUSE_AUTH_PROVIDER=embedded
   DOLLHOUSE_AUTH_STORAGE_BACKEND=postgres
   DOLLHOUSE_AUTH_METHODS=github
   ```

   Set `DOLLHOUSE_PUBLIC_BASE_URL` to the public HTTPS origin. Register the
   GitHub OAuth callback at `/auth/social/github/callback` on that origin.
   Supply `DOLLHOUSE_AUTH_GITHUB_CLIENT_ID` and
   `DOLLHOUSE_AUTH_GITHUB_CLIENT_SECRET` privately. Behind a reverse proxy,
   set `DOLLHOUSE_HTTP_ALLOWED_HOSTS` to the public hostname and
   `DOLLHOUSE_TRUSTED_PROXIES` to the actual proxy address or CIDR. See
   [Auth Server Setup](auth-server-setup.md) for signing secrets, proxy
   settings, client registration and other sign-in methods.

4. On a new unclaimed instance only, verify the intended administrator's
   numeric GitHub ID and set `ADMIN_ID` to that value. Confirm the admin
   assignment before running

   ```sh
   node dist/cli/admin-bootstrap.js --method github --github-id "${ADMIN_ID:?}"
   ```

5. After approval, start the service with `npm run start:http`. Check that
   `/healthz` and `/readyz` report healthy and ready. Add a separately named
   Streamable HTTP connection in the MCP client using the deployment's MCP
   URL (default path `/mcp`). Complete browser OAuth as the **portfolio owner**.
   See [Streamable HTTP Hosted Mode](streamable-http-hosted-mode.md).

`npm run auth:token` is for the local development provider only. It takes
`--sub` and optionally `--ttl` in seconds. It emits the token on **both**
stdout and stderr. Never run it in chat or a logged shell. Embedded OAuth
users should sign in through the browser.

Choose one import route. If the server offers [Console import](#alternative-for-a-server-with-console-import),
you can use that instead of writing to the database directly.

### Preview the database import

In a separate operator shell with the database settings, set `SOURCE` to the
absolute path of the reviewed portfolio root and `TARGET` to the verified
OAuth subject of the signed-in owner (for GitHub, `github_` followed by the
numeric ID). The scripts resolve the subject first and may provision a user
or fall back to a local username. Never guess from a display name.

```sh
npm run db:import -- --user "${TARGET:?}" --portfolio-dir "${SOURCE:?}" --dry-run --verbose
```

The preview reads **only the source**. It cannot verify the destination
account or detect existing database rows. Check counts by type and resolve
duplicate type/name pairs in the staging copy. The script reads Markdown
and YAML directly under each type, plus memory files one level down in
`system/`, `adapters/` or `YYYY-MM-DD/`. Account for other nested files
separately. Compare with the destination
using `list_elements` for each type. Matching rows will be updated. If you
want to keep them, exclude the incoming matches from staging and preview
again. Stop if the input, owner or destination has changed.

After explicit confirmation, repeat the same command **without `--dry-run`**.
There is no `--commit` flag on `db:import`. Writes can partly succeed. On a
failure, reconcile the actual rows before retrying. Check the imported total,
list each type again and use `get_element_details` on your sample.

### Check the return trip

Set `OUT` to a new, empty private directory outside the portfolio and backup.
Always supply `--output-dir` because the default can point to your live
portfolio. Verify the linked owner first. Even an export dry run resolves the
user and can provision an account, although it writes no element files.

```sh
npm run db:export -- --user "${TARGET:?}" --output-dir "${OUT:?}" --dry-run --verbose
```

Check the planned paths, then confirm and repeat without `--dry-run`. Avoid
`--overwrite`. Review skipped files and failures. Preserve hidden
`.*.dollhouse-name.json` companions alongside their documents. Different names
can produce the same filename stem, so exports may add suffixes like `--2`.
Compare contents by type and name, accounting for pre-existing rows. If a
memory is reported out of sync, stop and reconcile it before exporting again.

Finally, preview the exported directory as input. Check identities and totals
and **stop at the preview**.

```sh
npm run db:import -- --user "${TARGET:?}" --portfolio-dir "${OUT:?}" --dry-run --verbose
```

### Alternative for a server with Console import

Use this route **instead of** the direct database import. The installed
`dollhouse-portfolio` command talks to the Console over HTTPS. Set
`CONSOLE_ORIGIN` to its origin alone, without `/ui` or `/mcp`. It requires
`DOLLHOUSE_CONSOLE_SESSION` and the matching `DOLLHOUSE_CONSOLE_CSRF` supplied
privately by the operator. If these are unavailable, use the browser in B.
Set `SOURCE` to the absolute path of the reviewed staging copy. Confirm
the upload before running this command.

```sh
dollhouse-portfolio import --url "${CONSOLE_ORIGIN:?}" --portfolio-dir "${SOURCE:?}" --on-conflict skip --dry-run
```

This preview **sends the selected contents to the server**. Review the
outcomes and quota as in B. After approval, replace `--dry-run` with
`--commit`. Verify actual results and use the Web Console for flagged files.

## Path B — Hosted Dollhouse

1. Sign in to the Web Console at the address supplied by your host. Verify
   the account and check existing elements. Under **Portfolio → Import
   portfolio**, select **Local portfolio folder** or **Portfolio export JSON**.
   Start with **Skip existing**. Confirm the selection before **Preview import**
   sends it to the host.
2. Review counts by type, quota, duplicate names, skipped files and file-level
   diagnostics. Use **Keep both** to retain a renamed copy if needed. Repair
   a staging copy or omit unwanted files. Preview again after changes.
3. For eligible flagged items, choose **Import to Quarantine** only with
   explicit consent. Confirm the final selection, then choose **Commit import**.
   Reconcile actual results with the preview. Earlier batches can consume
   quota or introduce matching names. Quarantined items remain unavailable
   to assistants. Use **Open Quarantine Review** where available to inspect
   them and import a validated copy.
4. In **Connect**, choose your MCP client and use the exact Streamable HTTP
   URL it supplies. Save the existing stdio settings. Add a separately named
   remote connection using the URL and OAuth, without copying local launch
   arguments or credentials. Approve the edit and any restart separately.
5. Complete browser sign-in, verify the account and approve the requested
   access. In a new conversation, ask the client to list Dollhouse elements
   **through the hosted connection** and read your sample. Once verified,
   switch to the hosted entry for day-to-day use.

## Path C — Coexistence and rollback

Keep `~/.dollhouse/portfolio/` and the original stdio entry for offline use.
Choose one connection for each edit. These copies do not automatically sync.
Preserve any remote changes separately before switching back. Use a fresh
export directory in A or the hosted account export in B.

To return to local v2.1.0, disable the remote connection and re-enable the
saved file-backed stdio entry with its original environment. Remove any
server-only database or HTTP overrides from that entry. Confirm and restart
the client. Check the local element you recorded in Step 0.

To roll back to **v2.0.45**, stop the local v2.1.0 process first. Pin the
existing stdio package argument to `@dollhousemcp/mcp-server@2.0.45` or
reinstall that version through the original installer. Confirm the restart
and verify v2.0.45, the original flat directory and your sample. Leave the
v2.1.0 state directory intact. v2.0.45 reads the original `config.yml` and
will not see later JSON changes. Record any settings to revisit on upgrade.
