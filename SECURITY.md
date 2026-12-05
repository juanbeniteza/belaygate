# Security policy

belaygate is a security boundary between AI agents and infrastructure. We treat these as
security vulnerabilities:

- a call the policy denies, or that needs approval, runs anyway;
- an approval can be forged, replayed, reused, or applied to different arguments;
- an in-band channel can resolve an approval that requires an out-of-band one;
- a secret (API token, password, key) reaches tool output, logs or the audit log;
- the audit log can be changed or truncated without `audit verify` noticing;
- the agent can read or change the policy file or the gateway's credentials.

## Reporting

Please report privately through GitHub's
[private vulnerability reporting](../../security/advisories/new) for this repository.
Do not open a public issue.

Include the version or commit, your policy (redacted), and steps to reproduce. We aim to
acknowledge reports within 7 days.

## Supported versions

Before 1.0, only the latest release gets security fixes.
