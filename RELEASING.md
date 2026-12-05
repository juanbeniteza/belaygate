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
- Trusted publishing for each of the four packages, so the workflow publishes without a
  stored npm token. With npm 11.15 or newer, logged in as a maintainer (`npm login`):

  ```sh
  for p in belaygate @belaygate/core @belaygate/adapter-proxmox @belaygate/fake-pve; do
    npm trust github "$p" --repo juanbeniteza/belaygate --file release.yml --allow-publish
  done
  npm trust list belaygate
  ```

  Then, for each package on npmjs.com: Settings → Publishing access → "Require two-factor
  authentication and disallow tokens". A brand-new package must be published once by hand
  before it can trust the workflow.
- Settings → Actions → General → Workflow permissions: allow GitHub Actions to create and
  approve pull requests.
- The GHCR package inherits the repository's public visibility. If it ever shows as
  private: Packages → belaygate → Package settings → Change visibility.
