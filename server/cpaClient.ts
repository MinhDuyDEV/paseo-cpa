import type { CpaError } from "../shared/rpc";
import type { CpaSettings } from "../shared/settings";

const TIMEOUT_MS = 3000;

export class CpaRequestError extends Error {
  constructor(public readonly cpa: CpaError) {
    super(cpa.message);
  }
}

type CpaConfig = { baseUrl: string; managementKey: string };

export interface CpaRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path under /v8/management (e.g. "credentials"). Use `absolutePath` for non-management routes. */
  path?: string;
  absolutePath?: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  contentType?: string;
  /** Skip the Bearer header (e.g. /v1/models uses a client key instead). */
  noAuth?: boolean;
  authHeader?: string;
  timeoutMs?: number;
  /** Sees the response headers of a successful call (e.g. X-CPA-VERSION). */
  onHeaders?: (headers: Headers) => void;
  /** Extra request headers, e.g. If-Match for config writes. */
  headers?: Record<string, string>;
}

export interface CpaClient {
  request<T>(options: CpaRequestOptions): Promise<T>;
}

export function createCpaClient(config: CpaConfig): CpaClient {
  async function request<T>(options: CpaRequestOptions): Promise<T> {
    if (!config.managementKey && !options.noAuth && !options.authHeader) {
      throw new CpaRequestError({
        kind: "invalid-settings",
        message: "Management key is not set. Open Settings → Plugins → CLIProxyAPI.",
      });
    }
    const base = config.baseUrl.replace(/\/+$/, "");
    const path = options.absolutePath ?? `/v8/management/${options.path ?? ""}`;
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { Accept: "application/json", ...options.headers };
    if (options.authHeader) headers.Authorization = options.authHeader;
    else if (!options.noAuth) headers.Authorization = `Bearer ${config.managementKey}`;
    if (options.body !== undefined) headers["Content-Type"] = options.contentType ?? "application/json";

    let res: Response;
    try {
      res = await fetch(url, {
        method: options.method ?? "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: "manual",
        signal: timeoutSignal(options.timeoutMs ?? TIMEOUT_MS),
      });
    } catch (err) {
      const timeout = err instanceof Error && /timeout|abort/i.test(err.name + err.message);
      throw new CpaRequestError({
        kind: "unreachable",
        message: timeout
          ? `CLIProxyAPI at ${config.baseUrl} did not answer within ${options.timeoutMs ?? TIMEOUT_MS} ms.`
          : `Cannot reach CLIProxyAPI at ${config.baseUrl}. Is it running? (brew services start cliproxyapi)`,
      });
    }

    if (res.status === 401 || res.status === 403) {
      throw new CpaRequestError({
        kind: "unauthorized",
        status: res.status,
        message: "Management key missing or wrong (HTTP 401). Set it in Settings → Plugins → CLIProxyAPI.",
      });
    }
    if (res.status === 404 && !options.absolutePath) {
      throw new CpaRequestError({
        kind: "not-configured",
        status: 404,
        message: "Management API is disabled. Set management.secret-key in the CLIProxyAPI config and restart it.",
      });
    }
    if (res.status >= 300 && res.status < 400) {
      throw new CpaRequestError({
        kind: "unreachable",
        status: res.status,
        message: `CLIProxyAPI redirected to ${res.headers.get("location") ?? "another URL"}; redirects are not followed so the key cannot leak.`,
      });
    }

    const text = await res.text();
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const j = JSON.parse(text) as { error?: string; message?: string };
        // CPA pairs a code with a human reason, e.g. { error: "invalid_config", message: "…" }.
        message = j.error && j.message ? `${j.error}: ${j.message}` : j.message ?? j.error ?? message;
      } catch {
        /* non-JSON body */
      }
      throw new CpaRequestError({ kind: "cpa-error", status: res.status, message });
    }
    options.onHeaders?.(res.headers);
    if (text === "") return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new CpaRequestError({ kind: "invalid-response", status: res.status, message: "CLIProxyAPI returned non-JSON." });
    }
  }
  return { request };
}

export function toCpaError(err: unknown): CpaError {
  if (err instanceof CpaRequestError) return err.cpa;
  return { kind: "cpa-error", message: err instanceof Error ? err.message : String(err) };
}

export function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms).unref?.();
  return controller.signal;
}
