# belaygate for Executor

[Executor](https://executor.sh) can add a remote MCP server by its URL only when the server
needs no sign-in or supports OAuth. belaygate uses a bearer token, so Executor needs this small
app instead. Add one account per belaygate gateway; each account holds that gateway's
MCP URL and agent token. Every tool then takes the account to call.

## Install

In Executor, install **belaygate** from the app catalog
(`@juanbeniteza.executor.community/belaygate`), or with the CLI:

```sh
executor apps install --package @juanbeniteza.executor.community/belaygate
```

Or deploy this folder yourself:

```sh
executor apps create --name belaygate --files .
executor apps deploy --app <id printed above> --files .
```

Then open the app in Executor and connect an account for each gateway:

- **MCP URL**: the gateway's endpoint, such as `http://192.0.2.10:8787/mcp`.
- **Agent token**: a `bgt_...` token. `belaygate init` prints one at the end of setup. To
  give Executor its own token (so the audit log shows `executor`), run
  `belaygate agent-token --name executor` on the gateway machine, add the lines it prints
  under `agents:` in `belaygate.yaml`, and restart the gateway.

Executor checks the URL and token when you save the account.

## Approvals

belaygate already applies your policy and asks you before risky calls, so this app adds no
Executor approvals of its own. Approve on the gateway machine with `belaygate pending` and
`belaygate approve <id>`, or from your phone with ntfy.
