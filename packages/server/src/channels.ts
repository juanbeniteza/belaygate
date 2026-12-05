import { type ApprovalRequest, BelaygateError, formatTarget, signLink } from "@belaygate/core";

/**
 * A way for a human to approve or deny a pending call. `outOfBand` channels are ones the
 * agent cannot reach (the CLI on the gateway host, a push notification to a phone).
 */
export interface ApprovalChannel {
  readonly id: string;
  readonly outOfBand: boolean;
  /** Tell a human about a new request. Failures are audited but do not cancel the request. */
  notify?(request: ApprovalRequest): Promise<void>;
}

/** Approve with `belaygate approve <id>` on the gateway host (admin socket). */
export const cliChannel: ApprovalChannel = { id: "cli", outOfBand: true };

export interface NtfyOptions {
  url: string;
  topic: string;
  token?: string;
  /** Base URL of this gateway as seen from the phone. Without it, notifications have no buttons. */
  publicUrl?: string;
  linkKey: Uint8Array;
  fetch?: typeof fetch;
}

/** Builds signed approve and deny URLs for a request. */
export function approvalLinks(publicUrl: string, req: ApprovalRequest, key: Uint8Array) {
  const base = publicUrl.replace(/\/+$/, "");
  const link = (decision: "approve" | "deny") => {
    const sig = signLink({ id: req.id, decision, exp: req.expiresAt }, key);
    return `${base}/approvals/${req.id}/${decision}?exp=${req.expiresAt}&sig=${sig}`;
  };
  return { approve: link("approve"), deny: link("deny") };
}

/**
 * Push notification through ntfy (https://ntfy.sh or self-hosted) with Approve and Deny
 * buttons. Anyone who can read the topic can approve, so use access control or a long
 * random topic name.
 */
export function ntfyChannel(options: NtfyOptions): ApprovalChannel {
  const doFetch = options.fetch ?? fetch;
  return {
    id: "ntfy",
    outOfBand: true,
    async notify(req) {
      const targets = req.targets.map(formatTarget).join(", ") || "no target";
      const lines = [
        req.summary,
        "",
        `Agent: ${req.agent}`,
        `Tool: ${req.tool} (${req.risk})`,
        `Targets: ${targets}`,
        `Rule: ${req.rule ?? "default"}`,
        `Expires: ${new Date(req.expiresAt).toISOString()}`,
        `ID: ${req.id}`,
      ];
      const headers: Record<string, string> = {
        Title: `belaygate: approve ${req.tool}?`,
        Priority: req.risk === "destructive" || req.risk === "irreversible" ? "high" : "default",
        Tags: "warning",
      };
      if (options.publicUrl) {
        const links = approvalLinks(options.publicUrl, req, options.linkKey);
        headers.Actions = [
          `http, Approve, ${links.approve}, method=POST, clear=true`,
          `http, Deny, ${links.deny}, method=POST, clear=true`,
        ].join("; ");
      } else {
        lines.push("", `Approve on the gateway host: belaygate approve ${req.id}`);
      }
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      const url = `${options.url.replace(/\/+$/, "")}/${encodeURIComponent(options.topic)}`;
      const res = await doFetch(url, {
        method: "POST",
        headers,
        body: lines.join("\n"),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new BelaygateError("NTFY_FAILED", `ntfy returned HTTP ${res.status}`);
      }
    },
  };
}
