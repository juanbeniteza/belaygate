import { accountRouter, defineApp, defineProvider, object, plain, secrets, string } from "apps";
import { mcpHealth, mcpRouter } from "apps/mcp";

// belaygate (https://github.com/juanbeniteza/belaygate) is a policy gateway between AI agents
// and Proxmox VE. One gateway serves one Proxmox cluster, so connect one account per gateway.
// belaygate enforces its own policy and asks a human before risky calls, so this app adds no
// approvals of its own.

const headers = (account: { fields: { token: string } }) => ({
  Authorization: `Bearer ${account.fields.token}`,
});

const belaygate = defineProvider({
  name: "belaygate",
  auth: {
    apiKey: secrets({
      label: "Gateway URL and agent token",
      guide: `
        Connect one account per belaygate gateway (one per Proxmox cluster), and name each
        account after its cluster. \`belaygate init\` prints the URL and token at the end of
        setup. To make another token, run \`belaygate agent-token --name executor\` on the
        gateway machine and add the line it prints to belaygate.yaml.
        Setup guide: https://github.com/juanbeniteza/belaygate#set-up`,
      fields: object({
        url: plain(
          string({
            minLength: 1,
            title: "MCP URL",
            description: "The gateway's MCP endpoint, such as `http://192.0.2.10:8787/mcp`.",
          }),
        ),
        token: string({
          minLength: 1,
          title: "Agent token",
          description: "The gateway's agent token. It starts with `bgt_`.",
        }),
      }),
    }),
  },
  health: (check) =>
    mcpHealth(check, { url: check.account.fields.url, headers: headers(check.account) }),
});

const requirements = { user: { accounts: { gateway: belaygate.many() } } };

export default defineApp(requirements, async ({ user, signal, cache }) => ({
  tools: await accountRouter(
    user?.accounts.gateway ?? [],
    (account) =>
      mcpRouter({ url: account.fields.url, account, headers: headers(account), cache, signal }),
    { signal },
  ),
}));
