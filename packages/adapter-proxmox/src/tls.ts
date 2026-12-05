import type { PeerCertificate, TLSSocket } from "node:tls";
import { BelaygateError } from "@belaygate/core";
import { Agent, buildConnector, type Dispatcher } from "undici";

export interface TlsOptions {
  /**
   * SHA-256 fingerprints to pin (as shown by `pvenode cert info`, with or without colons).
   * The connection is accepted if any certificate in the server's chain matches. This is
   * the recommended setting for Proxmox's default self-signed certificates. The API token
   * is never sent before the fingerprint is checked.
   */
  fingerprint?: string | readonly string[];
  /** PEM CA bundle to trust instead of the system store (e.g. /etc/pve/pve-root-ca.pem). */
  ca?: string;
  /** Skip all certificate checks. Dangerous: anyone on the path can steal the token. */
  insecureSkipVerify?: boolean;
}

export function normalizeFingerprint(fp: string): string {
  const hex = fp.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
  if (hex.length !== 64) {
    throw new BelaygateError(
      "PVE_CONFIG",
      "TLS fingerprint must be a SHA-256 fingerprint (64 hex digits)",
    );
  }
  return hex.match(/../g)?.join(":") ?? hex;
}

/** All fingerprints in the peer chain, leaf first. */
export function chainFingerprints(socket: Pick<TLSSocket, "getPeerCertificate">): string[] {
  const out: string[] = [];
  let cert: PeerCertificate | undefined = socket.getPeerCertificate(true);
  const seen = new Set<string>();
  while (
    cert &&
    Object.keys(cert).length > 0 &&
    cert.fingerprint256 &&
    !seen.has(cert.fingerprint256)
  ) {
    seen.add(cert.fingerprint256);
    out.push(cert.fingerprint256.toUpperCase());
    cert = (cert as { issuerCertificate?: PeerCertificate }).issuerCertificate;
  }
  return out;
}

export function createDispatcher(tls: TlsOptions): Dispatcher {
  const pins =
    tls.fingerprint === undefined
      ? []
      : (Array.isArray(tls.fingerprint) ? tls.fingerprint : [tls.fingerprint as string]).map(
          normalizeFingerprint,
        );

  if (pins.length > 0) {
    // Accept any certificate at the TLS layer, then require a pinned fingerprint before
    // handing the socket to undici. Session caching is off so every connection is checked
    // against a full certificate.
    const connector = buildConnector({
      rejectUnauthorized: false,
      maxCachedSessions: 0,
      allowH2: false,
    });
    return new Agent({
      connect(opts, cb) {
        connector(opts, (err, socket) => {
          if (err) return cb(err, null);
          const chain = chainFingerprints(socket as TLSSocket);
          if (!chain.some((fp) => pins.includes(fp))) {
            socket?.destroy();
            return cb(
              new BelaygateError(
                "PVE_TLS_PIN_MISMATCH",
                `server certificate does not match the pinned fingerprint (got ${chain[0] ?? "none"})`,
              ),
              null,
            );
          }
          cb(null, socket);
        });
      },
    });
  }

  return new Agent({
    allowH2: false,
    connect: {
      ...(tls.ca !== undefined && { ca: tls.ca }),
      ...(tls.insecureSkipVerify === true && { rejectUnauthorized: false }),
    },
  });
}
