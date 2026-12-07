import { randomBytes } from "node:crypto";
import { CpaRequestError, type CpaClient, toCpaError, timeoutSignal } from "../cpaClient";
import type { CpaSettings } from "../../shared/settings";
import type { CpaError, Credential, OAuthProvider, ProviderKey, ProviderKeyInput, QuotaWindow, UsageRecord } from "../../shared/rpc";

// ---- Raw CPA v8 response shapes (subset) --------------------------------------

interface RawConfig {
  server?: { host?: string; port?: number; tls?: { enable?: boolean } };
  management?: { "allow-remote"?: boolean };
  access?: { "api-keys"?: unknown };
  observability?: { usage?: { "usage-statistics-enabled"?: boolean }; logs?: { "logging-to-file"?: boolean } };
  "api-keys"?: Record<string, unknown>;
  "config-version"?: number;
}

interface RawCredential {
  id?: string;
  name?: string;
  provider?: string;
  type?: string;
  email?: string;
  account?: string;
  label?: string;
  organization_type?: string;
  plan_type?: string;
  priority?: number;
  auth_index?: string;
  status?: string;
  status_message?: string;
  disabled?: boolean;
  unavailable?: boolean;
  requires_sign_in?: boolean;
  quota_blocked?: boolean;
  runtime_only?: boolean;
  success?: number;
  failed?: number;
  recent_requests?: Array<{ time?: string; success?: number; failed?: number }>;
  quota?: { observed_at?: string; signals?: Record<string, string> };
}

interface RawUsageRecord {
  request_id?: string;
  timestamp?: string;
  model?: string;
  resolved_model?: string;
  provider?: string;
  auth_index?: string;
  user_agent?: string;
  endpoint?: string;
  failed?: boolean;
  fail?: { status_code?: number; body?: unknown };
  latency_ms?: number | string;
  ttft_ms?: number | string;
  tokens?: {
    input_tokens?: number;
    output_tokens?: number;
    reasoning_tokens?: number;
    cache_read_tokens?: number;
    cached_tokens?: number;
    cache_creation_tokens?: number;
    total_tokens?: number;
  };
}

type RawProviderGroup = Record<string, unknown> & {
  name?: string;
  "base-url"?: string;
  disabled?: boolean;
  priority?: number;
  keys?: Array<Record<string, unknown>>;
  models?: unknown[];
};

interface RawModelsResponse {
  data?: Array<{ id: string; owned_by?: string; provider?: string }>;
}

type Result<T> = { ok: true; value: T } | { ok: false; error: CpaError };

function fail(err: unknown): { ok: false; error: CpaError } {
  return { ok: false, error: toCpaError(err) };
}

async function run(fn: () => Promise<unknown>): Promise<Result<void>> {
  try {
    await fn();
    return { ok: true, value: undefined };
  } catch (err) {
    return fail(err);
  }
}

function toNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

/** `sk-abc…wxyz` style mask; short secrets show only the last two characters. */
export function maskSecret(secret: string): string {
  if (secret.length <= 8) return `••••${secret.slice(-2)}`;
  return `${secret.slice(0, 3)}••••${secret.slice(-4)}`;
}

function providerGroups(apiKeys: RawConfig["api-keys"]): Array<[string, RawProviderGroup[]]> {
  if (!apiKeys || typeof apiKeys !== "object") return [];
  return Object.entries(apiKeys).map(([section, groups]) => [
    section,
    Array.isArray(groups) ? (groups.filter((g) => g && typeof g === "object") as RawProviderGroup[]) : [],
  ]);
}

// ---- Status -------------------------------------------------------------------

export async function getStatus(cpa: CpaClient, settings: CpaSettings) {
  const base = { baseUrl: settings.baseUrl, hasManagementKey: settings.managementKey.length > 0 };
  if (!base.hasManagementKey) return { ...base, server: null, counts: null, error: null };
  try {
    const [cfg, creds] = await Promise.all([
      cpa.request<RawConfig>({ path: "config" }),
      cpa.request<{ files?: RawCredential[] }>({ path: "credentials" }),
    ]);
    const files = creds.files ?? [];
    const clientKeys = Array.isArray(cfg.access?.["api-keys"])
      ? (cfg.access["api-keys"] as unknown[]).filter((k): k is string => typeof k === "string")
      : [];
    const sections = providerGroups(cfg["api-keys"]);
    return {
      ...base,
      server: {
        host: cfg.server?.host ?? "",
        port: cfg.server?.port ?? 0,
        tls: cfg.server?.tls?.enable === true,
        remoteManagement: cfg.management?.["allow-remote"] ?? false,
        usageStatisticsEnabled: cfg.observability?.usage?.["usage-statistics-enabled"] ?? false,
        loggingToFile: cfg.observability?.logs?.["logging-to-file"] ?? false,
        configVersion: typeof cfg["config-version"] === "number" ? cfg["config-version"] : null,
        clientKeyMask: clientKeys[0] ? maskSecret(clientKeys[0]) : null,
      },
      counts: {
        credentials: files.length,
        disabled: files.filter((f) => f.disabled).length,
        unavailable: files.filter((f) => f.unavailable).length,
        clientApiKeys: clientKeys.length,
        providerKeys: sections.reduce((n, [, groups]) => n + groups.length, 0),
        providerSections: sections.filter(([, groups]) => groups.length > 0).map(([section]) => section),
      },
      error: null,
    };
  } catch (err) {
    return { ...base, server: null, counts: null, error: toCpaError(err) };
  }
}

// ---- Credentials --------------------------------------------------------------

const PLAN_LABEL: Record<string, string> = {
  claude_pro: "Pro", claude_max: "Max", claude_team: "Team", claude_enterprise: "Enterprise",
  plus: "Plus", pro: "Pro", team: "Team", business: "Business", enterprise: "Enterprise", free: "Free",
};

function planOf(f: RawCredential): string {
  const raw = (f.organization_type ?? f.plan_type ?? "").toLowerCase();
  return PLAN_LABEL[raw] ?? "";
}

/**
 * Quota windows from the rate-limit headers CPA stored with the credential.
 * Anthropic sends utilisation (0–1) per window; Codex sends used percent per primary/secondary window.
 */
export function parseQuota(signals: Record<string, string> | undefined, observedAt: number | null, now = Date.now()): QuotaWindow[] {
  if (!signals) return [];
  const s = new Map(Object.entries(signals).map(([k, v]) => [k.toLowerCase(), v]));
  const windows: QuotaWindow[] = [];
  const push = (label: string, usedFraction: number | undefined, resetsAt: number | null) => {
    if (usedFraction === undefined) return;
    const reset = resetsAt !== null && resetsAt <= now;
    windows.push({
      label,
      remaining: reset ? 100 : Math.max(0, Math.min(100, Math.round((1 - usedFraction) * 100))),
      resetsAt: reset ? null : resetsAt,
    });
  };
  const unix = (v: string | undefined) => (toNumber(v) !== undefined ? toNumber(v)! * 1000 : null);

  for (const [key, label] of [["5h", "5-hour"], ["7d", "Weekly"]] as const) {
    push(label, toNumber(s.get(`anthropic-ratelimit-unified-${key}-utilization`)), unix(s.get(`anthropic-ratelimit-unified-${key}-reset`)));
  }
  for (const slot of ["primary", "secondary"]) {
    const used = toNumber(s.get(`x-codex-${slot}-used-percent`));
    if (used === undefined) continue;
    const minutes = toNumber(s.get(`x-codex-${slot}-window-minutes`));
    const label = minutes === 300 ? "5-hour" : minutes === 10080 ? "Weekly" : minutes ? `${Math.round(minutes / 60)}-hour` : slot === "primary" ? "Short window" : "Long window";
    const after = toNumber(s.get(`x-codex-${slot}-reset-after-seconds`));
    const at = unix(s.get(`x-codex-${slot}-reset-at`));
    push(label, used / 100, at ?? (after !== undefined && observedAt !== null ? observedAt + after * 1000 : null));
  }
  return windows;
}

function toCredential(f: RawCredential): Credential {
  const observed = f.quota?.observed_at ? Date.parse(f.quota.observed_at) : NaN;
  const observedAt = Number.isFinite(observed) ? observed : null;
  return {
    id: f.id ?? f.name ?? "",
    name: f.name ?? f.id ?? "",
    provider: f.provider ?? f.type ?? "unknown",
    email: f.email ?? f.account ?? f.label ?? "",
    plan: planOf(f),
    priority: toNumber(f.priority) ?? 0,
    authIndex: f.auth_index ?? "",
    status: f.status ?? "unknown",
    statusMessage: f.status_message ?? "",
    disabled: f.disabled === true,
    unavailable: f.unavailable === true,
    requiresSignIn: f.requires_sign_in === true,
    quotaBlocked: f.quota_blocked === true,
    runtimeOnly: f.runtime_only === true,
    success: toNumber(f.success) ?? 0,
    failed: toNumber(f.failed) ?? 0,
    recent: (f.recent_requests ?? []).map((b) => ({ time: b.time ?? "", success: toNumber(b.success) ?? 0, failed: toNumber(b.failed) ?? 0 })),
    quota: parseQuota(f.quota?.signals, observedAt),
    quotaObservedAt: observedAt,
  };
}

export async function listCredentials(cpa: CpaClient): Promise<Result<Credential[]>> {
  try {
    const res = await cpa.request<{ files?: RawCredential[] }>({ path: "credentials" });
    return { ok: true, value: (res.files ?? []).map(toCredential) };
  } catch (err) {
    return fail(err);
  }
}

export const setCredentialDisabled = (cpa: CpaClient, name: string, disabled: boolean) =>
  run(() => cpa.request({ path: "credentials/status", method: "PATCH", body: { name, disabled } }));

export const deleteCredential = (cpa: CpaClient, name: string) =>
  run(() => cpa.request({ path: "credentials", method: "DELETE", query: { name } }));

export const refreshCredentials = (cpa: CpaClient) =>
  run(() => cpa.request({ path: "credentials/refresh", method: "POST" }));

export async function credentialModels(cpa: CpaClient, name: string): Promise<Result<Array<{ id: string; name: string }>>> {
  try {
    const res = await cpa.request<{ models?: Array<{ id?: string; display_name?: string }> }>({ path: "credentials/models", query: { name } });
    return { ok: true, value: (res.models ?? []).filter((m) => m.id).map((m) => ({ id: m.id!, name: m.display_name ?? m.id! })) };
  } catch (err) {
    return fail(err);
  }
}

// ---- OAuth --------------------------------------------------------------------

/**
 * `is_webui` makes CPA listen on the provider's fixed redirect port (Claude 54545, Codex 1455) and
 * forward the browser's callback into CPA; without it nothing listens there and the browser fails.
 */
export async function startOAuth(cpa: CpaClient, provider: OAuthProvider): Promise<Result<{ url: string | null; state: string | null }>> {
  try {
    const res = await cpa.request<{ url?: string; auth_url?: string; authorization_url?: string; state?: string }>({
      path: "oauth/auth-url",
      query: { provider, is_webui: true },
    });
    return { ok: true, value: { url: res.url ?? res.auth_url ?? res.authorization_url ?? null, state: res.state ?? null } };
  } catch (err) {
    return fail(err);
  }
}

/** "wait" while pending, "ok" once the credential is saved; a failed sign-in comes back as an error. */
export async function oauthStatus(cpa: CpaClient, provider: OAuthProvider, state: string | null): Promise<Result<string>> {
  if (!state) return fail(new Error("CLIProxyAPI did not return a sign-in state. Start the sign-in again."));
  try {
    const res = await cpa.request<{ status?: string; error?: string }>({ path: "oauth/status", query: { provider, state } });
    if (res.status === "error") return fail(new Error(res.error || "Sign-in failed."));
    return { ok: true, value: res.status ?? "unknown" };
  } catch (err) {
    return fail(err);
  }
}

export const submitOAuthCallback = (cpa: CpaClient, provider: OAuthProvider, state: string | null, callbackUrl: string) =>
  run(async () => {
    const res = await cpa.request<{ status?: string; error?: string }>({
      path: "oauth/callback", method: "POST", body: { provider, redirect_url: callbackUrl, ...(state ? { state } : {}) },
    });
    if (res?.status === "error") throw new Error(res.error || "CLIProxyAPI rejected the callback.");
  });

// ---- Usage --------------------------------------------------------------------

const CLIENT_NAMES: Record<string, string> = {
  "claude-cli": "Claude Code", "claude-code": "Claude Code", "claude-desktop": "Claude Desktop",
  codex_cli_rs: "Codex", "codex-tui": "Codex", codex_exec: "Codex", codex: "Codex", "codex-desktop": "Codex",
  opencode: "OpenCode", pi: "Pi", "oh-my-pi": "Oh My Pi", openclaw: "OpenClaw", "grok-build": "Grok Build",
  "kimi-cli": "Kimi Code", anthropic: "Anthropic SDK", openai: "OpenAI SDK", "python-httpx": "Python", curl: "curl",
};

/** Client product from the User-Agent. Self-reported, display only. */
export function clientName(ua: string | undefined): string {
  if (!ua?.trim()) return "Unknown client";
  const lower = ua.toLowerCase();
  const tagged = /(?:^|\s)(?:ai-)?agent\/([\w.-]+)/.exec(lower)?.[1];
  if (tagged) return CLIENT_NAMES[tagged] ?? tagged;
  const head = lower.trim().split(/\s+/)[0]!.split("/")[0]!;
  return CLIENT_NAMES[head] ?? head;
}

function failureText(body: unknown): string {
  if (body === undefined || body === null) return "";
  if (typeof body === "string") return body.slice(0, 400);
  if (typeof body === "object") {
    const o = body as { error?: { message?: string } | string; message?: string };
    const msg = typeof o.error === "string" ? o.error : o.error?.message ?? o.message;
    if (msg) return msg.slice(0, 400);
  }
  return JSON.stringify(body).slice(0, 400);
}

export function toUsageRecord(r: RawUsageRecord, i: number): UsageRecord {
  const t = r.tokens ?? {};
  const time = r.timestamp ? Date.parse(r.timestamp) : NaN;
  const input = toNumber(t.input_tokens) ?? 0;
  const output = toNumber(t.output_tokens) ?? 0;
  const cacheRead = toNumber(t.cache_read_tokens) ?? toNumber(t.cached_tokens) ?? 0;
  return {
    id: r.request_id ?? `${r.timestamp ?? Date.now()}-${i}`,
    time: Number.isFinite(time) ? time : Date.now(),
    model: r.resolved_model || r.model || "unknown",
    provider: r.provider ?? "",
    authIndex: r.auth_index ?? "",
    client: clientName(r.user_agent),
    endpoint: r.endpoint ?? "",
    failed: r.failed === true,
    failStatus: toNumber(r.fail?.status_code) ?? 0,
    error: r.failed ? failureText(r.fail?.body) : "",
    inputTokens: input,
    outputTokens: output,
    reasoningTokens: toNumber(t.reasoning_tokens) ?? 0,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: toNumber(t.cache_creation_tokens) ?? 0,
    totalTokens: toNumber(t.total_tokens) ?? input + output,
    latencyMs: toNumber(r.latency_ms) ?? 0,
    ttftMs: toNumber(r.ttft_ms) ?? 0,
  };
}

/** Pops records from CPA's usage queue. Popping removes them for every other consumer. */
export async function popUsage(cpa: CpaClient, count = 200): Promise<Result<UsageRecord[]>> {
  try {
    const res = await cpa.request<RawUsageRecord[] | { usage?: RawUsageRecord[]; records?: RawUsageRecord[] }>({
      path: "observability/usage/queue",
      query: { count },
    });
    const list = Array.isArray(res) ? res : (res?.usage ?? res?.records ?? []);
    return { ok: true, value: list.map(toUsageRecord) };
  } catch (err) {
    return fail(err);
  }
}

export const setUsageStatisticsEnabled = (cpa: CpaClient, enabled: boolean) =>
  run(() => cpa.request({ path: "config/observability/usage/usage-statistics-enabled", method: "PATCH", body: enabled }));

// ---- Logs ---------------------------------------------------------------------

export async function getLogs(cpa: CpaClient): Promise<Result<string[]>> {
  try {
    const res = await cpa.request<{ lines?: unknown }>({ path: "observability/logs", query: { limit: 300 } });
    const lines = Array.isArray(res?.lines) ? res.lines.filter((l): l is string => typeof l === "string") : [];
    return { ok: true, value: lines };
  } catch (err) {
    return fail(err);
  }
}

export const setLoggingToFile = (cpa: CpaClient, enabled: boolean) =>
  run(() => cpa.request({ path: "config/observability/logs/logging-to-file", method: "PATCH", body: enabled }));

// ---- Models -------------------------------------------------------------------

/**
 * `/v1/models` sits on the proxy port, so it takes a client key from `access.api-keys`, not the
 * management key. CPA checks client keys only when that list is non-empty; with an empty list any
 * bearer passes, so the management key is the fallback.
 */
export async function listModels(cpa: CpaClient, settings: CpaSettings): Promise<Result<{ id: string; ownedBy?: string; provider?: string }[]>> {
  if (!settings.managementKey) return { ok: true, value: [] };
  try {
    const key = (await clientKeys(cpa)).map(keyText).find(Boolean) ?? settings.managementKey;
    const base = settings.baseUrl.replace(/\/+$/, "");
    const res = await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "manual",
      signal: timeoutSignal(3000),
    });
    if (!res.ok) return fail(new Error(`GET /v1/models → HTTP ${res.status}`));
    const json = (await res.json()) as RawModelsResponse;
    return { ok: true, value: (json.data ?? []).map((m) => ({ id: m.id, ownedBy: m.owned_by, provider: m.provider })) };
  } catch (err) {
    return fail(err);
  }
}

export const refreshModels = (cpa: CpaClient) =>
  run(() => cpa.request({ path: "models/refresh", method: "POST", timeoutMs: 120_000 }));

// ---- Provider API keys --------------------------------------------------------

export async function listProviderKeys(cpa: CpaClient): Promise<Result<ProviderKey[]>> {
  try {
    // A config without an api-keys root answers 404, which here just means "no keys yet".
    const apiKeys = await cpa.request<RawConfig["api-keys"]>({ path: "config/api-keys" }).catch((err: unknown) => {
      if (err instanceof CpaRequestError && err.cpa.status === 404) return undefined;
      throw err;
    });
    const out: ProviderKey[] = [];
    for (const [section, groups] of providerGroups(apiKeys)) {
      groups.forEach((g, index) => {
        const keys = Array.isArray(g.keys) ? g.keys : [];
        const first = typeof keys[0]?.["api-key"] === "string" ? (keys[0]["api-key"] as string) : "";
        const baseUrl = typeof g["base-url"] === "string" ? g["base-url"] : "";
        out.push({
          section,
          index,
          name: g.name || (baseUrl ? safeHost(baseUrl) : section),
          baseUrl,
          keyMask: first ? maskSecret(first) : "",
          keyCount: keys.length,
          modelCount: Array.isArray(g.models) ? g.models.length : 0,
          priority: toNumber(g.priority) ?? null,
          disabled: g.disabled === true,
          prefix: str(g.prefix),
          proxyUrl: str(g["proxy-url"]),
          requestRetry: toNumber(g["request-retry"]) ?? null,
          disableCooling: typeof g["disable-cooling"] === "boolean" ? g["disable-cooling"] : null,
          keys: keys.map((k) => ({ mask: typeof k["api-key"] === "string" ? maskSecret(k["api-key"]) : "••••", weight: toNumber(k.weight) ?? null })),
          models: (Array.isArray(g.models) ? g.models : []).flatMap((m) =>
            m && typeof m === "object" && typeof (m as { name?: unknown }).name === "string"
              ? [{ name: (m as { name: string }).name, alias: str((m as { alias?: unknown }).alias) }] : []),
          excludedModels: Array.isArray(g["excluded-models"]) ? g["excluded-models"].filter((x): x is string => typeof x === "string") : [],
          headers: Object.entries(isObject(g.headers) ? g.headers : {}).map(([name, v]) => {
            const value = String(v ?? "");
            const secret = SECRET_HEADER.test(name) && !value.startsWith("$");
            return { name, value: secret ? maskSecret(value) : value, secret };
          }),
        });
      });
    }
    return { ok: true, value: out };
  } catch (err) {
    return fail(err);
  }
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** CPA adds read-only `auth_index` fields to GET responses; they must not be written back. */
function cleanGroup(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanGroup);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "auth_index" || k === "auth-index" || k === "authIndex") continue;
    out[k] = k === "keys" ? cleanGroup(v) : v;
  }
  return out;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** Header names whose values are credentials; `$Name` values (copied from the client) are not secrets. */
const SECRET_HEADER = /auth|key|token|secret|cookie|session/i;

/**
 * Reads a config list together with the config's ETag and writes it back with If-Match, so an edit
 * made elsewhere in between (EasyCLIProxyAPI, a hand edit) fails instead of being overwritten.
 */
export async function editConfigList<T>(cpa: CpaClient, path: string, edit: (list: T[]) => T[]) {
  let etag: string | null = null;
  const root = await cpa.request<Record<string, unknown>>({ path: "config", onHeaders: (h) => { etag = h.get("etag"); } });
  let node: unknown = root;
  for (const part of path.split("/")) node = isObject(node) ? node[part] : undefined;
  const list = Array.isArray(node) ? (node as T[]) : [];
  try {
    await cpa.request({ path: `config/${path}`, method: "PUT", body: cleanGroup(edit(list)), headers: etag ? { "If-Match": etag } : undefined });
  } catch (err) {
    if (err instanceof CpaRequestError && err.cpa.status === 412) throw new Error("The CLIProxyAPI config changed while you were editing. Refresh and try again.");
    throw err;
  }
}

/**
 * Group fields CPA v8 accepts per provider (config_v8.go / config_types.go). openai-compatibility is its own
 * shape: it can be disabled but has no group proxy-url or excluded-models; the others share one set.
 */
const CAN_DISABLE = "openai-compatibility";
const SHARED_GROUP_FIELDS = ["name", "base-url", "keys", "priority", "prefix", "headers", "models", "disable-cooling", "request-retry", "request-scoped-errors", "connection-pool"];
const groupFields = (section: string) => new Set(section === CAN_DISABLE
  ? [...SHARED_GROUP_FIELDS, "disabled", "support-prompt-cache-key"]
  : [...SHARED_GROUP_FIELDS, "proxy-url", "excluded-models", ...(section === "gemini" || section === "interactions" ? ["allow-vertex-signatures"] : [])]);

const groupName = (g: RawProviderGroup, section: string) => g.name || (typeof g["base-url"] === "string" ? safeHost(g["base-url"]) : section);

/** Change one provider entry; refuses if the entry at that index is no longer the one the user saw. */
async function editSection(cpa: CpaClient, ref: { section: string; index: number; name: string }, edit: (groups: RawProviderGroup[]) => RawProviderGroup[]) {
  await editConfigList<RawProviderGroup>(cpa, `api-keys/${ref.section}`, (groups) => {
    const g = groups[ref.index];
    if (!g) throw new Error("This key no longer exists. Refresh the list.");
    if (groupName(g, ref.section) !== ref.name) throw new Error("The key list changed. Refresh and try again.");
    return edit(groups);
  });
}

/** Writes `value` at `key`, or removes the key when the value is "empty" (so CPA's inheritance applies). */
function setOrDrop(o: Record<string, unknown>, key: string, value: unknown) {
  const empty = value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0);
  if (empty) delete o[key];
  else o[key] = value;
}

/**
 * Creates or updates one provider group from the editor. Fields the editor does not know
 * (thinking, cloak, connection-pool, request-scoped-errors…) are carried over untouched.
 */
export function saveProviderKey(cpa: CpaClient, input: ProviderKeyInput) {
  return run(async () => {
    if (input.section === "openai-compatibility" && !input.baseUrl) throw new Error("OpenAI-compatible providers need a base URL.");
    if (input.baseUrl && !/^https?:\/\/[^\s/]+/i.test(input.baseUrl)) throw new Error("Base URL must start with http:// or https://.");
    if (input.proxyUrl && input.proxyUrl !== "direct" && !/^(https?|socks5h?):\/\//i.test(input.proxyUrl)) throw new Error("Proxy URL must be http://, https://, socks5:// or direct.");
    if (input.disabled && input.section !== CAN_DISABLE) throw new Error("CLIProxyAPI can only disable OpenAI-compatible entries; delete this one instead.");
    if (input.section === CAN_DISABLE && input.proxyUrl) throw new Error("OpenAI-compatible entries take a proxy per key, not per entry; clear Proxy URL.");
    if (input.section === CAN_DISABLE && input.excludedModels.length) throw new Error("OpenAI-compatible entries list their models instead of excluding some; clear Excluded models.");
    const ref = input.ref;
    const moving = !!ref && ref.section !== input.section;
    // Moving to another provider: read the old entry first, add it to the new section, and only
    // then remove the old one, so a failed write can leave a duplicate but never lose the entry.
    let previous: RawProviderGroup | null = null;
    if (ref && moving) {
      const old = await cpa.request<RawProviderGroup[]>({ path: `config/api-keys/${encodeURIComponent(ref.section)}` });
      previous = Array.isArray(old) ? old[ref.index] ?? null : null;
      if (!previous || groupName(previous, ref.section) !== ref.name) throw new Error("The key list changed. Refresh and try again.");
    }
    await editConfigList<RawProviderGroup>(cpa, `api-keys/${input.section}`, (groups) => {
      const index = ref && !moving ? ref.index : -1;
      if (index >= 0 && (!groups[index] || groupName(groups[index]!, input.section) !== ref!.name)) throw new Error("The key list changed. Refresh and try again.");
      if (groups.some((g, i) => i !== index && groupName(g, input.section) === input.name)) throw new Error(`A ${input.section} entry named “${input.name}” already exists.`);
      let base = cleanGroup((index >= 0 ? groups[index] : previous) ?? {}) as RawProviderGroup;
      // Moving to another provider: carry over only fields the target accepts.
      if (moving) { const ok = groupFields(input.section); base = Object.fromEntries(Object.entries(base).filter(([k]) => ok.has(k))) as RawProviderGroup; }
      const oldKeys = Array.isArray(base.keys) ? base.keys : [];
      const keys = input.keys.map((k) => {
        const kept = k.keep !== undefined ? oldKeys[k.keep] : undefined;
        if (k.keep !== undefined && !kept) throw new Error("A key changed while you were editing. Refresh and try again.");
        if (!kept && !k.apiKey) throw new Error("Every new key needs a value.");
        const out: Record<string, unknown> = kept ? { ...kept } : { "api-key": k.apiKey };
        if (kept && k.apiKey) out["api-key"] = k.apiKey;
        setOrDrop(out, "weight", k.weight);
        return out;
      });
      const oldHeaders = isObject(base.headers) ? base.headers : {};
      const headers: Record<string, unknown> = {};
      for (const h of input.headers) {
        if (h.keep) { if (h.name in oldHeaders) headers[h.name] = oldHeaders[h.name]; }
        else headers[h.name] = h.value ?? "";
      }
      const g: Record<string, unknown> = { ...base, name: input.name };
      setOrDrop(g, "base-url", input.baseUrl);
      g.keys = keys;
      setOrDrop(g, "priority", input.priority);
      setOrDrop(g, "prefix", input.prefix);
      setOrDrop(g, "proxy-url", input.proxyUrl);
      setOrDrop(g, "request-retry", input.requestRetry);
      setOrDrop(g, "disable-cooling", input.disableCooling);
      // Keep extra per-model fields (thinking, display-name…) for models whose upstream name is unchanged.
      const oldModels = new Map((Array.isArray(base.models) ? base.models : []).flatMap((m) => (isObject(m) && typeof m.name === "string" ? [[m.name, m] as const] : [])));
      setOrDrop(g, "models", input.models.map((m) => { const o: Record<string, unknown> = { ...(oldModels.get(m.name) ?? {}), name: m.name }; setOrDrop(o, "alias", m.alias); return o; }));
      setOrDrop(g, "excluded-models", input.excludedModels);
      setOrDrop(g, "headers", headers);
      setOrDrop(g, "disabled", input.disabled || null);
      return index >= 0 ? groups.map((x, i) => (i === index ? (g as RawProviderGroup) : x)) : [...groups, g as RawProviderGroup];
    });
    if (ref && moving) {
      let emptied = false;
      await editSection(cpa, ref, (groups) => { const rest = groups.filter((_, i) => i !== ref.index); emptied = rest.length === 0; return rest; });
      // Leave no `claude: []` behind once its last entry moved away.
      if (emptied) await cpa.request({ path: `config/api-keys/${encodeURIComponent(ref.section)}`, method: "DELETE" }).catch(() => undefined);
    }
  });
}

// ---- Client keys (access.api-keys) ----------------------------------------------

async function clientKeys(cpa: CpaClient): Promise<unknown[]> {
  try {
    const list = await cpa.request<unknown>({ path: "config/access/api-keys" });
    return Array.isArray(list) ? list : [];
  } catch (err) {
    if (err instanceof CpaRequestError && err.cpa.status === 404) return [];
    throw err;
  }
}
const keyText = (v: unknown) => (typeof v === "string" ? v : isObject(v) && typeof v["api-key"] === "string" ? v["api-key"] : "");

export async function listClientKeys(cpa: CpaClient): Promise<Result<Array<{ index: number; mask: string }>>> {
  try {
    return { ok: true, value: (await clientKeys(cpa)).map((v, index) => ({ index, mask: maskSecret(keyText(v)) })) };
  } catch (err) {
    return fail(err);
  }
}

export async function addClientKey(cpa: CpaClient, value?: string): Promise<{ ok: boolean; key: string | null; error: CpaError | null }> {
  const key = value || `sk-cpa-${randomBytes(24).toString("base64url")}`;
  const r = await run(() => editConfigList<unknown>(cpa, "access/api-keys", (list) => {
    if (list.some((v) => keyText(v) === key)) throw new Error("This key is already in the list.");
    return [...list, key];
  }));
  return r.ok ? { ok: true, key: value ? null : key, error: null } : { ok: false, key: null, error: r.error };
}

/** The entry at `index` must still mask to what the user saw, so a stale list never deletes the wrong key. */
function matchClientKey(list: unknown[], ref: { index: number; mask: string }) {
  const v = list[ref.index];
  if (v === undefined || maskSecret(keyText(v)) !== ref.mask) throw new Error("The client key list changed. Refresh and try again.");
  return v;
}

export const deleteClientKey = (cpa: CpaClient, ref: { index: number; mask: string }) =>
  run(() => editConfigList<unknown>(cpa, "access/api-keys", (list) => { matchClientKey(list, ref); return list.filter((_, i) => i !== ref.index); }));

export async function revealClientKey(cpa: CpaClient, ref: { index: number; mask: string }): Promise<{ key: string | null; error: CpaError | null }> {
  try {
    return { key: keyText(matchClientKey(await clientKeys(cpa), ref)), error: null };
  } catch (err) {
    return { key: null, error: toCpaError(err) };
  }
}

export const setProviderKeyDisabled = (cpa: CpaClient, ref: { section: string; index: number; name: string }, disabled: boolean) =>
  run(() => {
    if (disabled && ref.section !== CAN_DISABLE) throw new Error("CLIProxyAPI can only disable OpenAI-compatible entries; delete this one instead.");
    return editSection(cpa, ref, (groups) =>
      groups.map((g, i) => {
        if (i !== ref.index) return g;
        const { disabled: _drop, ...rest } = g;
        return disabled ? { ...rest, disabled: true } : rest;
      }),
    );
  });

export const deleteProviderKey = (cpa: CpaClient, ref: { section: string; index: number; name: string }) =>
  run(() => editSection(cpa, ref, (groups) => groups.filter((_, i) => i !== ref.index)));

const CHECK_TARGET: Record<string, { base: string; header: Record<string, string> }> = {
  "openai-compatibility": { base: "", header: { Authorization: "Bearer $TOKEN$" } },
  codex: { base: "https://api.openai.com/v1", header: { Authorization: "Bearer $TOKEN$" } },
  claude: { base: "https://api.anthropic.com/v1", header: { "x-api-key": "$TOKEN$", "anthropic-version": "2023-06-01" } },
};

/** Lists models upstream through CPA's `requests/api-call`, so the key itself stays inside CPA. */
export async function checkProviderKey(cpa: CpaClient, ref: { section: string; index: number; name: string }) {
  try {
    const target = CHECK_TARGET[ref.section];
    if (!target) throw new Error("Check is not available for this provider yet.");
    const groups = await cpa.request<RawProviderGroup[]>({ path: `config/api-keys/${encodeURIComponent(ref.section)}` });
    const g = Array.isArray(groups) ? groups[ref.index] : undefined;
    const authIndex = g?.keys?.[0]?.auth_index;
    if (!g || typeof authIndex !== "string") throw new Error("This key no longer exists. Refresh the list.");
    const base = (typeof g["base-url"] === "string" && g["base-url"]) || target.base;
    const started = Date.now();
    const res = await cpa.request<{ status_code?: number; statusCode?: number; body?: unknown }>({
      path: "requests/api-call",
      method: "POST",
      body: { authIndex, method: "GET", url: `${base.replace(/\/+$/, "")}/models`, header: target.header },
      timeoutMs: 15_000,
    });
    const status = toNumber(res?.status_code ?? res?.statusCode) ?? null;
    const ok = status !== null && status >= 200 && status < 300;
    return {
      ok,
      status,
      latencyMs: Date.now() - started,
      error: ok ? null : { kind: "cpa-error" as const, message: `Upstream answered ${status ?? "nothing"}${failureText(res?.body) ? `: ${failureText(res?.body)}` : ""}` },
    };
  } catch (err) {
    return { ok: false, status: null, latencyMs: null, error: toCpaError(err) };
  }
}
