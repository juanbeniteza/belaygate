import { BelaygateError } from "@belaygate/core";
import { type Dispatcher, fetch as undiciFetch } from "undici";
import { createDispatcher, type TlsOptions } from "./tls.js";

export interface PveClientOptions {
  /** e.g. "https://pve1.example.internal:8006". The API path is added by the client. */
  baseUrl: string;
  /** Full token id, e.g. "belaygate@pve!gateway". */
  tokenId: string;
  tokenSecret: string;
  tls?: TlsOptions;
  /** Plain http is refused unless this is set. Only for the local fake. */
  allowInsecureHttp?: boolean;
  /** Per-request timeout. Default 30 s. */
  timeoutMs?: number;
  /** How often to poll a running task. Default 500 ms. */
  taskPollMs?: number;
  /** Replaces the network layer, for tests. */
  fetch?: FetchLike;
}

/** The subset of fetch the client needs. Both global fetch and undici's fetch satisfy it. */
export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>;

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  redirect: "error";
  body?: string;
  dispatcher?: Dispatcher;
}

export interface FetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
}

type Primitive = string | number | boolean;
export type Params = Record<string, Primitive | undefined>;

/** An HTTP error returned by the Proxmox API. */
export class PveApiError extends BelaygateError {
  readonly status: number;
  readonly errors: Record<string, string> | undefined;

  constructor(status: number, message: string, errors?: Record<string, string>) {
    const detail = errors
      ? ` (${Object.entries(errors)
          .map(([k, v]) => `${k}: ${v.trim()}`)
          .join("; ")})`
      : "";
    super(
      status === 403 ? "PVE_FORBIDDEN" : "PVE_API_ERROR",
      `Proxmox API ${status}: ${message}${detail}`,
    );
    this.status = status;
    this.errors = errors;
  }
}

/** A Proxmox task (UPID) that finished with an error or did not finish in time. */
export class PveTaskError extends BelaygateError {
  readonly upid: string;
  constructor(code: "PVE_TASK_FAILED" | "PVE_TASK_TIMEOUT", upid: string, message: string) {
    super(code, message);
    this.upid = upid;
  }
}

/** Encodes every interpolated value as one path segment, so ids cannot inject path components. */
export function path(strings: TemplateStringsArray, ...values: Primitive[]): string {
  return strings.reduce(
    (out, s, i) => out + s + (i < values.length ? encodeURIComponent(String(values[i])) : ""),
    "",
  );
}

const TOKEN_ID = /^[^\s!@]+@[^\s!@]+![A-Za-z][A-Za-z0-9._-]*$/;

/**
 * Minimal Proxmox VE API client: API-token auth, TLS pinning, JSON responses and task waiting.
 * It never logs or returns the token.
 */
export class PveClient {
  private readonly base: URL;
  private readonly auth: string;
  private readonly timeoutMs: number;
  private readonly taskPollMs: number;
  private readonly doFetch: FetchLike;
  private readonly dispatcher: Dispatcher | undefined;

  constructor(options: PveClientOptions) {
    const url = new URL(options.baseUrl);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && options.allowInsecureHttp)) {
      throw new BelaygateError("PVE_CONFIG", "Proxmox URL must use https");
    }
    if (!TOKEN_ID.test(options.tokenId)) {
      throw new BelaygateError("PVE_CONFIG", "token id must look like user@realm!tokenname");
    }
    if (options.tokenSecret.length === 0) {
      throw new BelaygateError("PVE_CONFIG", "token secret is empty");
    }
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/api2/json`;
    this.base = url;
    this.auth = `PVEAPIToken=${options.tokenId}=${options.tokenSecret}`;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.taskPollMs = options.taskPollMs ?? 500;
    if (options.fetch) {
      this.doFetch = options.fetch;
      this.dispatcher = undefined;
    } else {
      this.dispatcher = url.protocol === "https:" ? createDispatcher(options.tls ?? {}) : undefined;
      this.doFetch = undiciFetch as unknown as FetchLike;
    }
  }

  get<T>(p: string, query?: Params, signal?: AbortSignal): Promise<T> {
    return this.request<T>("GET", p, query, undefined, signal);
  }

  post<T>(p: string, body?: Params, signal?: AbortSignal): Promise<T> {
    return this.request<T>("POST", p, undefined, body, signal);
  }

  put<T>(p: string, body?: Params, signal?: AbortSignal): Promise<T> {
    return this.request<T>("PUT", p, undefined, body, signal);
  }

  delete<T>(p: string, query?: Params, signal?: AbortSignal): Promise<T> {
    return this.request<T>("DELETE", p, query, undefined, signal);
  }

  /** Polls a task until it stops. Throws PveTaskError if it fails or exceeds `timeoutMs`. */
  async waitForTask(
    node: string,
    upid: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    const deadline = Date.now() + (options.timeoutMs ?? 120_000);
    for (;;) {
      const st = await this.get<{ status: string; exitstatus?: string }>(
        path`/nodes/${node}/tasks/${upid}/status`,
        undefined,
        options.signal,
      );
      if (st.status === "stopped") {
        if (st.exitstatus === "OK" || st.exitstatus?.startsWith("WARNINGS")) return;
        throw new PveTaskError(
          "PVE_TASK_FAILED",
          upid,
          `Proxmox task failed: ${st.exitstatus ?? "unknown error"}`,
        );
      }
      if (Date.now() >= deadline) {
        throw new PveTaskError(
          "PVE_TASK_TIMEOUT",
          upid,
          `Proxmox task still running after timeout; check task ${upid}`,
        );
      }
      await sleep(this.taskPollMs, options.signal);
    }
  }

  private async request<T>(
    method: string,
    p: string,
    query: Params | undefined,
    body: Params | undefined,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    const url = new URL(this.base.toString());
    url.pathname += p;
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, encodeValue(v));
    }
    const headers: Record<string, string> = {
      authorization: this.auth,
      accept: "application/json",
    };
    let payload: string | undefined;
    if (body) {
      const form = new URLSearchParams();
      for (const [k, v] of Object.entries(body)) if (v !== undefined) form.set(k, encodeValue(v));
      payload = form.toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const init: FetchInit = {
      method,
      headers,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
      ...(payload !== undefined && { body: payload }),
      ...(this.dispatcher && { dispatcher: this.dispatcher }),
    };

    let res: FetchResponse;
    try {
      res = await this.doFetch(url.toString(), init);
    } catch (err) {
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new BelaygateError("PVE_UNREACHABLE", `cannot reach Proxmox API: ${message}`, {
        cause: err,
      });
    }

    const text = await res.text();
    let json: { data?: unknown; message?: string; errors?: Record<string, string> } = {};
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        if (res.ok) throw new PveApiError(res.status, "response is not JSON");
      }
    }
    if (!res.ok) {
      const message = (json.message ?? res.statusText ?? "request failed").trim();
      throw new PveApiError(res.status, message, json.errors);
    }
    return json.data as T;
  }
}

function encodeValue(v: Primitive): string {
  if (typeof v === "boolean") return v ? "1" : "0";
  return String(v);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
