# Virtual users for onboarding

Use these journeys to investigate where a person gets stuck between the first public instruction and reading their first element. A successful login with a seeded account skips consent, installation and client setup. It also tells us little about recovery.

The [v1 catalog](../../tests/integration/web-console-e2e/personas/catalog.json) is authoritative. Its [JSON Schema](../../tests/integration/web-console-e2e/personas/schema.json) describes each starting environment, goal, hesitation, recovery, observable result, time budget and regression owner. Give a participant only the goal, starting conditions, public UI and public docs. Keep the expected recovery, checks, fixtures and timing budget with the observer. Never execute catalog text or use it to construct a path, URL, command or selector.

## Why eight journeys

The initial overlap review grouped journeys by the **first failure that needs a different remedy**. V01 and V02 separate accepting terms from regaining access. V03 tests keyboard focus on a first connection, while V08 tests client identity with existing history. V04 must recover on a clean machine, V05 must preserve existing work, and V07 must respect a permission decision even on a working install. V06 adds an external policy constraint that a retry alone cannot solve. These eight cover the required clients and environments without multiplying every OS by every client. Treat the combinations as test plans until someone observes them.

| ID | Target | Goal and starting conditions | Hesitation and recovery | Observable result |
| --- | ---: | --- | --- | --- |
| V01 | 300 s | Browser novice on mobile-width iOS, new hosted trial, Claude web | Miss terms, read the inline error, consent and resubmit | One account, recorded consent, one trial and at least one configured starter opens in Portfolio. A retry preserves prior contents. |
| V02 | 240 s | Casual Windows browser user returning to hosted free, Claude Desktop, existing portfolio | Open an expired email, check the address and request a fresh link in the same browser | Only the replacement works, once. One verified session opens the existing element. |
| V03 | 360 s | macOS power user with keyboard and screen reader, hosted Cursor, no connection history | Select the wrong client, return to Cursor by keyboard and check the announced status | Only this account’s active Cursor session verifies. A named card opens and Escape restores focus to it. |
| V04 | 480 s | Solo developer on clean Linux with Bash, local npm/npx, Claude Code | Interrupt installation, retry from the public guide and restart the client | One local registration remains. Claude Code reads an element after restart. |
| V05 | 420 s | Windows power user with PowerShell and WSL2 Bash, Node and a partial portfolio, local to hosted Codex | Look in the wrong shell, correct the folder and preview the selection before committing | Open the selected element in the destination, check it occurs once and compare the untouched unrelated file. |
| V06 | 600 s | IT admin on locked-down Linux with Bash, corporate proxy, hosted generic MCP | Encounter a blocked endpoint, follow approved trust setup or report the precise blocked step | Read an element through the approved route with verification intact. Record a safe stop separately. |
| V07 | 420 s | macOS developer with Zsh and existing Claude Code config, hosted plus local `@dollhousemcp/hooks` and companion tools | Decline opt-in or encounter a staging failure, inspect the unchanged settings and explicitly consent on retry | No hooks added on refusal, no partial changes after failure. One registration, unrelated settings intact and an element readable. |
| V08 | 360 s | Developer on native Windows with PowerShell, hosted Antigravity and stale session history | From Connect, paste into the wrong field, correct it manually, disconnect and reconnect | Old history cannot verify. The current client connects and reads the element. |

## Evidence and timing

Start the clock at the first public instruction. Stop at the first successful element detail or read for **that principal**. Include retries and waiting in elapsed seconds. Record wait seconds, failed stage and recovery separately. A badge, a copied endpoint or an opened setup link cannot stop the clock. A safe stop at a proxy can pass the safety check while missing the usability target. Record the block and leave the read time unset. These are proposed usability targets, independent of CI timeouts.

Record the date, build, actual OS, shell, client and version, device or viewport, input method and assistive technology. Describe the observed result and any help given. Label evidence by what was exercised.

- **Manual** requires direct observation of the stated environment and recovery. Keep third-party pairing, actual devices, screen-reader announcements and local setup manual until observed.
- **Fixture** covers a controlled part of a journey using synthetic data, such as an expired link or a simulated session. A seeded row, forged login or mock response cannot prove real client pairing.
- **Live browser** covers interactions in a real browser. State which services, users or responses were seeded or mocked. A narrow viewport covers layout only. An accessible name and focus check cannot establish what a screen reader announced.

Use synthetic identities, temporary homes, isolated databases and local provider fakes. Never send real mail or call external OAuth, payment or challenge services in fixtures. Keep reports free of credentials, tokens, portfolio contents, screenshots with sensitive data and private support text. Record a sanitized summary and a public issue or approved evidence reference.

## Regression map for maintainers

`evidenceType` names the check below. `proposed` means the journey is queued, `partial` means the named check covers only part of it, and `automated` requires the promotion evidence below. Owners are review roles. The console browser harness uses local-password login. Invitation activation, self-signup and email recovery are distinct paths.

| ID | Case ID | Repeatable check and remaining gap |
| --- | --- | --- |
| V01 | `signup-consent` | [Self-signup](../../tests/unit/web-console/signup/SelfSignupEndToEnd.test.ts) covers inline consent, CSRF and returns. [Provisioning](../../tests/unit/web-console/signup/SelfSignupProvisioning.test.ts) checks a single trial and partial seed recovery. Observe the mobile starter read separately. |
| V02 | `link-expiry` | [Local mail collector](../../tests/integration/auth/oauth-flow.magic-link.test.ts) rejects expiry, missing cookie and replay and accepts same-browser retry. Check the saved element on the returning account separately. |
| V03 | `cursor-isolation` | [Chrome with standard-user login](../../tests/integration/web-console-e2e/specs/console-auth.pw-spec.ts) checks a different user’s session, an owned session, disconnect and card focus. Runtime presence is seeded. Observe Cursor pairing and screen-reader output manually. |
| V04 | `install-retry` | Manual on a disposable clean home. Compare registration counts before interruption and after retry, restart and read. A partial registration or duplicate fails. |
| V05 | `import-preview` | [Folder selection and preview](../../tests/integration/web-console-e2e/specs/console-auth.pw-spec.ts) use mocked import responses. [Portfolio reads](../../tests/integration/web-console-e2e/specs/me-portfolio.e2e-spec.ts) check ownership. Exercise real shell paths and file preservation separately. |
| V06 | `proxy-trust` | Manual in an approved managed environment. Compare blocked and approved routes. Stop if the only workaround weakens trust. Browser runs that ignore certificate errors cannot qualify this case. |
| V07 | `hooks-opt-in` | [Local pairing](../../tests/integration/connect/connect-pairing.test.ts) checks opt-in, rollback, verifier rejection and repeat installation in a temporary home. Verify actual host behavior separately. |
| V08 | `antigravity-reconnect` | [Connect UI](../../tests/unit/web-console/ui/ConnectOnboardingUi.test.ts) checks aliases, inactive sessions, errors and stale refreshes. Use the [console hint](../../src/web-console/ui/connect-intent.js). Antigravity is absent from the [signup allowlist](../../src/web-console/signup/SignupQueryParams.ts). Returning users see Connected apps and refresh manually. Track the signup gap separately and verify native reconnect manually. |

## Add a gap in 14 minutes

Use this checklist for support reports, user drop-offs, dogfood runs and blind tests. The time budget covers intake. Reproduction and repairs can follow in a linked issue.

1. **2 minutes.** Summarize the anonymized evidence, expected result and first failed step.
2. **3 minutes.** Compare failure, environment and client with the matrix. Record the closest IDs and why they do or do not cover the gap. Attach identical reports to the existing case.
3. **4 minutes.** For the same cause with a materially different environment, copy the parent with a fresh ID and case ID and set `variantOf` to the original ID. For a distinct cause, add a new original and extend the relevant schema enums and coverage test. Never recycle IDs. Update both tables.
4. **3 minutes.** Specify hesitation, recovery, observable pass and negative control, target seconds and a deterministic regression path. Start as `proposed`.
5. **2 minutes.** Assign an owner and reviewer, check the case mapping and run [VirtualUserCatalog.test.ts](../../tests/unit/web-console/VirtualUserCatalog.test.ts). The test checks the schema, unique IDs, variants and guide references.

Copy this record into the tracking issue. Keep evidence and review history outside the catalog.

```text
Source and sanitized evidence reference =
Build, date, OS, shell, client, access method =
Goal, first failed step, expected and observed results =
Closest IDs, overlap decision and rationale =
New ID, variantOf if applicable, case ID and regression path =
Recovery, pass criteria and negative control =
Target, elapsed, wait seconds and blocked stage =
Owner, reviewer, status, evidence type and last verified date =
Failing run, correction and passing run with controls =
```

Promote only after reproducing a deterministic failure, correcting it and passing the regression alongside its negative controls. Link the runs and correction, record the reviewer and last verification date, and keep the row partial while any required behavior remains unobserved.
