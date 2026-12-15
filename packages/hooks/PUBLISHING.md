# Publishing @dollhousemcp/hooks

npm Trusted Publishing requires an existing package. If the public registry
returns E404 for `@dollhousemcp/hooks`, a maintainer with publish access to the
`@dollhousemcp` scope must bootstrap the package with their npm account and 2FA.

To let GitHub Actions publish the real `0.1.0` with OIDC provenance, use a
distinct bootstrap version. From a clean checkout of the reviewed source, build
and test `packages/hooks`. In a disposable checkout, set the hooks manifest
version to `0.0.0`, pack it, and inspect that tarball. With npm CLI 11.15.0 or
later, sign in as the scope maintainer, stage the bootstrap tarball with
`npm stage publish ./dollhousemcp-hooks-0.0.0.tgz --access public --tag bootstrap`,
then approve the staged version with 2FA on npmjs.com. Keep the real `0.1.0`
version in Git. A maintainer who bootstraps directly with `0.1.0` will see the
workflow skip that existing version. OIDC provenance then starts with the next
new version.

On npmjs.com, open **@dollhousemcp/hooks → Settings → Trusted publishing** and
add a **GitHub Actions** publisher with these values.

| Field | Value |
| --- | --- |
| Organization or user | `DollhouseMCP` |
| Repository | `mcp-server` |
| Workflow filename | `publish-npm.yml` |
| Environment name | Leave blank |
| Allowed actions | Enable direct `npm publish` |

[npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/) requires
the first successful OIDC publish within two days of saving the configuration.
Set it up once the reviewed workflow is on `main` and ready to publish.
See also [npm staged publishing](https://docs.npmjs.com/staged-publishing/).

On GitHub, open **Actions → Publish to npm → Run workflow** from `main`. For
the hooks-only path, set `hooks_only` to true and `hooks_source_sha` to the
full SHA of the reviewed current `main` tip. Leave `safety_only` off. Keep
`dry_run` enabled for build, test, pack, and tarball smoke checks. Turn it off
when ready for publication. A published stable GitHub release from `main`
history also checks and publishes the hooks version when it is absent from npm.
