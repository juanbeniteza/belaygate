# Contributing to belaygate

Thanks for helping. belaygate is early, so the most useful contributions right now are
bug reports, policy test cases, and reviews of the safety model.

## Setup

You need Node.js 22.12+ and pnpm (`npm i -g pnpm`).

```sh
pnpm install
pnpm check
```

No Proxmox cluster is needed: tests run against fakes. Never run untrusted code against a
real cluster.

## Pull requests

1. Open an issue first for anything bigger than a small fix, so we can agree on the approach.
2. Keep a PR to one concern. Adapters live in one folder, so an adapter PR should touch
   that folder plus its docs page.
3. Add tests. Changes to policy evaluation also need a golden case and a docs update.
4. Run `pnpm check`. Add a changeset with `pnpm changeset` if a published package changes.
5. Use a conventional commit title, e.g. `feat(core): add rule priorities`.

Security issues: do not open a public issue. See [SECURITY.md](SECURITY.md).

## AI-assisted contributions

AI tools are welcome as an aid. You must understand every line you submit and be able to
explain it in review. Pull requests opened by autonomous agents without a human author who
has reviewed the change will be closed. [AGENTS.md](AGENTS.md) has instructions for coding
agents working in this repo.

## Reviews

A maintainer aims to respond within a week. This is a small project; if a PR has waited
longer, a polite ping is welcome.

## License

By contributing you agree that your contributions are licensed under the
[Apache-2.0 license](LICENSE).
