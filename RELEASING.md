# Releasing

Releases are automated with [changesets](https://github.com/changesets/changesets).

1. Every PR that changes a published package adds a changeset (`pnpm changeset`).
2. On each push to `main`, the `release` workflow opens or updates a **chore: release** PR
   that bumps versions (all packages share one version) and writes the changelogs.
3. Merging that PR publishes `belaygate` and `@belaygate/*` to npm with provenance, creates
   tags and GitHub releases, and pushes `ghcr.io/juanbeniteza/belaygate:<version>` and
   `:latest` for amd64 and arm64.

The release PR is opened by the workflow's token, so CI does not run on it automatically.
Close and reopen it (or push an empty commit to its branch) to run the checks before merging.

## One-time setup (maintainers)

- An npm account with 2FA, and an npm organization named `belaygate` (for the
  `@belaygate/*` scope).
- A granular npm access token that can publish `belaygate` and `@belaygate/*`, saved as the
  repository secret `NPM_TOKEN`.
- Settings → Actions → General → Workflow permissions: allow GitHub Actions to create and
  approve pull requests.
- After the first release, make the GHCR package public: Packages → belaygate → Package
  settings → Change visibility.
