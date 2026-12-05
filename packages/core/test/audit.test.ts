import { describe, expect, it } from "vitest";
import {
  type AuditEvent,
  AuditLog,
  type AuditRecord,
  type AuditSink,
  GENESIS_HASH,
  verifyAuditLines,
} from "../src/audit/log.js";
import { REDACTED, Redactor } from "../src/redact.js";

class ArraySink implements AuditSink {
  lines: string[] = [];
  failNext = false;
  async append(line: string) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("disk full");
    }
    this.lines.push(line);
  }
}

const event = (over: Partial<AuditEvent> = {}): AuditEvent => ({
  event: "tool_call",
  result: "ok",
  agent: "claude",
  tool: "pve_guest_stop",
  ...over,
});

const fixedNow = () => new Date("2026-12-04T12:00:00.000Z");

describe("AuditLog", () => {
  it("writes a verifiable hash chain", async () => {
    const sink = new ArraySink();
    const log = new AuditLog(sink, { now: fixedNow });
    const a = await log.append(event());
    const b = await log.append(event({ result: "denied", decision: "deny" }));
    expect(a).toMatchObject({ v: 1, seq: 1, prev: GENESIS_HASH, ts: "2026-12-04T12:00:00.000Z" });
    expect(b.prev).toBe(a.hash);
    expect(verifyAuditLines(sink.lines)).toEqual({
      ok: true,
      count: 2,
      head: { seq: 2, hash: b.hash },
    });
  });

  it("keeps order under concurrent appends", async () => {
    const sink = new ArraySink();
    const log = new AuditLog(sink);
    await Promise.all(Array.from({ length: 50 }, (_, i) => log.append(event({ duration_ms: i }))));
    const seqs = sink.lines.map((l) => (JSON.parse(l) as AuditRecord).seq);
    expect(seqs).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(verifyAuditLines(sink.lines).ok).toBe(true);
  });

  it("fails closed and does not advance the chain when a sink fails", async () => {
    const sink = new ArraySink();
    const log = new AuditLog(sink);
    await log.append(event());
    sink.failNext = true;
    await expect(log.append(event())).rejects.toThrow(
      expect.objectContaining({ code: "AUDIT_WRITE_FAILED" }),
    );
    const next = await log.append(event());
    expect(next.seq).toBe(2);
    expect(verifyAuditLines(sink.lines).ok).toBe(true);
  });

  it("continues an existing chain from a head", async () => {
    const first = new ArraySink();
    const log1 = new AuditLog(first);
    await log1.append(event());
    const head = log1.currentHead;

    const second = new ArraySink();
    const log2 = new AuditLog(second, { head });
    await log2.append(event());
    expect(verifyAuditLines([...first.lines, ...second.lines]).ok).toBe(true);
    expect(verifyAuditLines(second.lines, head).ok).toBe(true);
    expect(verifyAuditLines(second.lines).ok).toBe(false);
  });

  it("refuses to encode values JSON cannot represent", async () => {
    const log = new AuditLog(new ArraySink());
    await expect(log.append(event({ args: { n: Number.NaN } }))).rejects.toThrow(
      expect.objectContaining({ code: "AUDIT_ENCODE_FAILED" }),
    );
  });

  it("requires a sink", () => {
    expect(() => new AuditLog([])).toThrow(/at least one sink/);
  });
});

describe("verifyAuditLines", () => {
  async function chain(n: number) {
    const sink = new ArraySink();
    const log = new AuditLog(sink);
    for (let i = 0; i < n; i++) await log.append(event({ duration_ms: i }));
    return sink.lines;
  }

  it("detects an edited record", async () => {
    const lines = await chain(3);
    lines[1] = (lines[1] as string).replace('"result":"ok"', '"result":"error"');
    expect(verifyAuditLines(lines)).toMatchObject({ ok: false, line: 2, error: /hash mismatch/ });
  });

  it("detects a deleted record", async () => {
    const lines = await chain(3);
    lines.splice(1, 1);
    expect(verifyAuditLines(lines)).toMatchObject({ ok: false, line: 2, error: /expected seq 2/ });
  });

  it("detects a re-chained forgery that skips prev", async () => {
    const lines = await chain(2);
    const rec = JSON.parse(lines[1] as string) as AuditRecord;
    rec.prev = GENESIS_HASH;
    lines[1] = JSON.stringify(rec);
    expect(verifyAuditLines(lines)).toMatchObject({ ok: false, error: /prev/ });
  });

  it("rejects garbage and unknown versions, skips blank lines", async () => {
    expect(verifyAuditLines(["{"])).toMatchObject({ ok: false, error: "not valid JSON" });
    expect(verifyAuditLines(['{"v":9}'])).toMatchObject({ ok: false, error: /version 9/ });
    const lines = await chain(1);
    expect(verifyAuditLines(["", ...lines, "  "])).toMatchObject({ ok: true, count: 1 });
  });
});

describe("redaction in audit", () => {
  const SECRET = "4f1c2b9e-0d7a-4e7b-9b1e-2a6c8d5f3e10";

  it("never writes secrets from args, details or errors", async () => {
    const sink = new ArraySink();
    const log = new AuditLog(sink, { redactor: new Redactor({ secrets: [SECRET] }) });
    await log.append(
      event({
        args: { vmid: 100, note: `token is ${SECRET}`, password: "hunter22" },
        detail: { header: `Authorization: PVEAPIToken=belaygate@pve!gate=${SECRET}` },
        error: { code: "X", message: `request failed with Bearer abc.def.ghi and ${SECRET}` },
      }),
    );
    const line = sink.lines[0] as string;
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain("hunter22");
    expect(line).not.toContain("abc.def.ghi");
    expect(line).toContain(REDACTED);
    expect(JSON.parse(line).args.vmid).toBe(100);
  });
});
