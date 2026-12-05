import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  chainFingerprints,
  normalizeFingerprint,
  PveClient,
  parseTags,
  path,
  snapshotSupport,
} from "../src/index.js";
import { setup } from "./helpers.js";

const code = (c: string) => expect.objectContaining({ code: c });

describe("PveClient configuration", () => {
  const base = { tokenId: "belaygate@pve!gw", tokenSecret: "s" };

  it("requires https unless explicitly allowed", () => {
    expect(() => new PveClient({ ...base, baseUrl: "http://pve:8006" })).toThrow(/https/);
    expect(
      () => new PveClient({ ...base, baseUrl: "http://pve:8006", allowInsecureHttp: true }),
    ).not.toThrow();
  });

  it("validates the token id and secret", () => {
    const url = "https://pve:8006";
    expect(() => new PveClient({ ...base, baseUrl: url, tokenId: "root@pam" })).toThrow(
      /user@realm!tokenname/,
    );
    expect(() => new PveClient({ ...base, baseUrl: url, tokenId: "a b@pve!x" })).toThrow();
    expect(() => new PveClient({ ...base, baseUrl: url, tokenSecret: "" })).toThrow(/empty/);
  });
});

describe("path", () => {
  it("encodes each interpolated value as a single segment", () => {
    expect(path`/nodes/${"pve1"}/qemu/${101}/snapshot/${"a/../b"}`).toBe(
      "/nodes/pve1/qemu/101/snapshot/a%2F..%2Fb",
    );
  });
});

describe("errors", () => {
  it("maps bad tokens, validation errors and network failures", async () => {
    const { client, fake } = setup();
    const tok = fake.cluster.tokens["belaygate@pve!test"];
    if (tok) tok.secret = "rotated";
    await expect(client.get("/nodes")).rejects.toThrow(/401: authentication failure/);

    const ok = setup();
    await expect(
      ok.client.post("/nodes/pve1/lxc/100/snapshot", { snapname: "bad name" }),
    ).rejects.toThrow(/400: Parameter verification failed\. \(snapname: invalid format/);
    await expect(ok.client.get("/nope")).rejects.toThrow(/501/);

    const down = new PveClient({
      baseUrl: "http://pve.invalid",
      allowInsecureHttp: true,
      tokenId: "a@pve!b",
      tokenSecret: "c",
      fetch: () =>
        Promise.reject(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") })),
    });
    await expect(down.get("/nodes")).rejects.toThrow(code("PVE_UNREACHABLE"));
    await expect(down.get("/nodes")).rejects.toThrow(/ECONNREFUSED/);
  });

  it("never puts the token secret in error messages", async () => {
    const { client } = setup();
    const err = await client.get("/nope").catch((e: Error) => e);
    expect(String(err)).not.toContain("00000000-0000-4000-8000-000000000001");
  });
});

describe("parseTags", () => {
  it("accepts semicolons, commas and spaces", () => {
    expect(parseTags("a;b, c  d")).toEqual(["a", "b", "c", "d"]);
    expect(parseTags(undefined)).toEqual([]);
    expect(parseTags("")).toEqual([]);
  });
});

describe("snapshotSupport", () => {
  const types = new Map([
    ["local", "dir"],
    ["local-lvm", "lvmthin"],
    ["tank", "zfspool"],
    ["ceph", "rbd"],
    ["thick", "lvm"],
    ["nas", "nfs"],
  ]);
  const check = (type: "qemu" | "lxc", config: Record<string, unknown>) =>
    snapshotSupport(type, config, types);

  it.each([
    ["lxc", { rootfs: "local-lvm:vm-1-disk-0,size=4G" }],
    ["lxc", { rootfs: "tank:subvol-1-disk-0,size=4G", mp0: "ceph:vm-1-disk-1,mp=/d" }],
    ["qemu", { scsi0: "local-lvm:vm-1-disk-0,size=8G", ide2: "local:iso/x.iso,media=cdrom" }],
    [
      "qemu",
      { virtio0: "nas:1/vm-1-disk-0.qcow2,size=8G", efidisk0: "local-lvm:vm-1-disk-1,size=4M" },
    ],
    ["qemu", { scsi0: "local-lvm:vm-1-disk-0", ide2: "none,media=cdrom" }],
  ] as const)("supports %s %j", (type, config) => {
    expect(check(type, config)).toEqual({ ok: true });
  });

  it.each([
    [
      "lxc",
      { rootfs: "local:1/vm-1-disk-0.raw,size=4G" },
      /^rootfs is on "local" \(dir\); container volumes can be snapshotted only on LVM-thin/,
    ],
    ["qemu", { scsi0: "local:1/vm-1-disk-0.raw" }, /^scsi0 is a raw image on "local" \(dir\)/],
    [
      "qemu",
      { scsi0: "thick:vm-1-disk-0" },
      /^scsi0 is on "thick" \(lvm\), which does not support/,
    ],
    [
      "qemu",
      { scsi0: "local-lvm:vm-1-disk-0", scsi1: "/dev/disk/by-id/ata-X" },
      /^scsi1 is a passed-through disk \(\/dev\/disk\/by-id\/ata-X\)/,
    ],
    [
      "lxc",
      { rootfs: "local-lvm:vm-1-disk-0", mp0: "/mnt/host,mp=/data" },
      /^mp0 is a bind mount \(\/mnt\/host\); Proxmox cannot snapshot a container/,
    ],
    [
      // The API lists keys in any order; the reason names each mount once, sorted.
      "lxc",
      {
        mp10: "/c,mp=/c",
        rootfs: "local-lvm:vm-1-disk-0",
        mp1: "/b,mp=/b",
        mp0: "/a,mp=/a",
      },
      /^mp0 \(\/a\), mp1 \(\/b\) and mp10 \(\/c\) are bind mounts; Proxmox cannot snapshot a container with bind or device mounts$/,
    ],
    [
      "qemu",
      { scsi2: "/dev/sdc", scsi0: "local-lvm:vm-1-disk-0", scsi1: "/dev/sdb" },
      /^scsi1 \(\/dev\/sdb\) and scsi2 \(\/dev\/sdc\) are passed-through disks; Proxmox cannot snapshot them$/,
    ],
    ["qemu", { scsi0: "gone:vm-1-disk-0" }, /storage "gone", which this node does not list/],
    ["qemu", { template: 1, scsi0: "local-lvm:base-1-disk-0" }, /template/],
    ["lxc", { memory: 512 }, /no disks/],
    [
      "lxc",
      { rootfs: "local:1/vm-1-disk-0.raw", mp0: "/a,mp=/a", mp1: "local-lvm:vm-1-disk-1,mp=/b" },
      /^rootfs is on "local".*; mp0 is a bind mount \(\/a\)/,
    ],
  ] as const)("refuses %s %j", (type, config, reason) => {
    const r = check(type, config);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(reason);
  });
});

describe("TLS pinning", () => {
  it("normalizes fingerprints", () => {
    const hex = "ab".repeat(32);
    expect(normalizeFingerprint(hex)).toBe(Array(32).fill("AB").join(":"));
    expect(normalizeFingerprint(normalizeFingerprint(hex))).toBe(normalizeFingerprint(hex));
    expect(() => normalizeFingerprint("AB:CD")).toThrow(/64 hex/);
  });

  it("walks the peer chain and stops at self-signed roots", () => {
    const root: Record<string, unknown> = { fingerprint256: "aa" };
    root.issuerCertificate = root;
    const leaf = { fingerprint256: "bb", issuerCertificate: root };
    expect(chainFingerprints({ getPeerCertificate: () => leaf as never })).toEqual(["BB", "AA"]);
    expect(chainFingerprints({ getPeerCertificate: () => ({}) as never })).toEqual([]);
  });

  let opensslAvailable = true;
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
  } catch {
    opensslAvailable = false;
  }

  describe.runIf(opensslAvailable)("against a real TLS server", () => {
    let dir: string;
    let server: Server;
    let url: string;
    let fingerprint: string;
    const seen: (string | undefined)[] = [];

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "belaygate-tls-"));
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:P-256",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/CN=fake-pve",
          "-keyout",
          join(dir, "key.pem"),
          "-out",
          join(dir, "cert.pem"),
        ],
        { stdio: "ignore" },
      );
      const cert = readFileSync(join(dir, "cert.pem"));
      fingerprint = new X509Certificate(cert).fingerprint256;
      server = createServer({ key: readFileSync(join(dir, "key.pem")), cert }, (req, res) => {
        seen.push(req.headers.authorization);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ node: "pve1" }] }));
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(() => {
      server?.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const client = (tls: ConstructorParameters<typeof PveClient>[0]["tls"]) =>
      new PveClient({
        baseUrl: url,
        tokenId: "belaygate@pve!gw",
        tokenSecret: "very-secret",
        ...(tls && { tls }),
        timeoutMs: 5_000,
      });

    it("connects when the fingerprint matches", async () => {
      await expect(client({ fingerprint }).get("/nodes")).resolves.toEqual([{ node: "pve1" }]);
      expect(seen.at(-1)).toBe("PVEAPIToken=belaygate@pve!gw=very-secret");
    });

    it("refuses a mismatched fingerprint without sending the token", async () => {
      const before = seen.length;
      const err = await client({ fingerprint: "00".repeat(32) })
        .get("/nodes")
        .catch((e: Error) => e);
      expect(err).toMatchObject({ code: "PVE_UNREACHABLE" });
      expect(String((err as Error).message)).toMatch(/pinned fingerprint/);
      expect(seen.length).toBe(before);
    });

    it("refuses an untrusted self-signed certificate by default", async () => {
      const before = seen.length;
      await expect(client(undefined).get("/nodes")).rejects.toThrow(code("PVE_UNREACHABLE"));
      expect(seen.length).toBe(before);
    });

    it("trusts the certificate when given as a CA", async () => {
      // The cert's CN is fake-pve, not 127.0.0.1, so hostname verification must still fail.
      await expect(
        client({ ca: readFileSync(join(dir, "cert.pem"), "utf8") }).get("/nodes"),
      ).rejects.toThrow(code("PVE_UNREACHABLE"));
    });
  });
});
