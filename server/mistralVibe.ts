import { createHash, randomBytes } from "node:crypto";
import { CpaRequestError, type CpaClient, timeoutSignal } from "./cpaClient";
import type { Credential, QuotaWindow } from "../shared/rpc";
import { editConfigList } from "./handlers/cpa";

/**
 * Mistral Vibe accounts. CPA has no Mistral sign-in, so the plugin runs the Vibe CLI's browser
 * sign-in itself (same flow as github.com/heyhuynhgiabuu/pi-oauth-mistral) and stores the
 * resulting key in CPA as one `openai-compatibility` entry per account (`mistral-vibe-N`).
 *
 * Mistral bills a request to the Vibe Code allowance only when it carries
 * `metadata.call_source` (and a Vibe User-Agent), otherwise to the much smaller API allowance.
 * A payload override rule on the `vibe-*` aliases adds the marker inside CPA.
 */

const CONSOLE = "https://console.mistral.ai";
const CONSOLE_API = "https://console.mistral.ai/api";
const API = "https://api.mistral.ai";
const USER_AGENT = "mistral-client-python/Mistral-Vibe/3.1.5";
const GROUP = /^mistral-vibe-\d+$/;
const SECTION = "api-keys/openai-compatibility";

/** Upstream id → client alias. Ids and effort levels follow github.com/dumbzombies/mistral-vibe-pi. */
const MODELS = [
  { name: "mistral-large-4-0", alias: "vibe-mistral-large-4", "max-context-length": 1048576, "input-modalities": ["text", "image"], thinking: { levels: ["low", "medium", "high"] } },
  { name: "mistral-medium-latest", alias: "vibe-mistral-medium", "max-context-length": 262144, "input-modalities": ["text", "image"], thinking: { levels: ["none", "high"] } },
  { name: "zai-glm-5-3", alias: "vibe-glm-5.3", "max-context-length": 1048576, "input-modalities": ["text"], thinking: { levels: ["low", "high", "max"] } },
  { name: "zai-glm-5-3-flash", alias: "vibe-glm-5.3-flash", "max-context-length": 1048576, "input-modalities": ["text", "image"], thinking: { levels: ["low", "high", "max"] } },
  { name: "deepseek-v4-1-flash-1017", alias: "vibe-deepseek-v4.1-flash", "max-context-length": 1048576, "input-modalities": ["text", "image"], thinking: { levels: ["none", "low", "high", "xhigh", "max"] } },
];

const VIBE_MODELS = [{ name: "vibe-*", protocol: "openai" }];

/**
 * CPA payload rules for the `vibe-*` aliases, by `requests.payload` list. Mistral answers 422 to
 * what OpenAI clients such as pi send (measured on 2026-12-07): a `developer` role, `store` /
 * `service_tier`, and `reasoning_content` replayed on assistant turns.
 */
const RULES: Array<[path: string, rule: Record<string, unknown>]> = [
  // Bills the Vibe Code allowance instead of the API one.
  ["requests/payload/override", { models: VIBE_MODELS, params: { "metadata.call_source": "vibe_code" } }],
  ["requests/payload/replace", { models: VIBE_MODELS, target: { paths: ["messages.#.role"] }, replacements: [{ pattern: "^developer$", replacement: "system" }] }],
  ["requests/payload/filter", { models: VIBE_MODELS, params: ["store", "service_tier", "safety_identifier", 'messages.#(role=="assistant")#.reasoning_content'] }],
];

/** Key-order-independent JSON, since CPA hands rules back with their keys sorted. */
const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
    : isObject(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
    : JSON.stringify(v);

let rulesInPlace = false;

/** Adds whichever rule is missing; accounts signed in before a rule existed get it on the next list. */
async function ensureRules(cpa: CpaClient) {
  if (rulesInPlace) return;
  for (const [path, rule] of RULES) {
    await editConfigList<unknown>(cpa, path, (rules) => (rules.some((r) => canonical(r) === canonical(rule)) ? rules : [...rules, rule]));
  }
  rulesInPlace = true;
}

export const isVibeAccount = (name: string) => GROUP.test(name);

type Group = Record<string, unknown> & { name?: string; disabled?: boolean; keys?: Array<Record<string, unknown>>; models?: Array<{ name?: string; alias?: string }> };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

async function groups(cpa: CpaClient): Promise<Group[]> {
  try {
    const list = await cpa.request<unknown>({ path: `config/${SECTION}` });
    return Array.isArray(list) ? (list.filter(isObject) as Group[]) : [];
  } catch (err) {
    if (err instanceof CpaRequestError && err.cpa.status === 404) return [];
    throw err;
  }
}

// ---- Sign-in ------------------------------------------------------------------------

/**
 * One sign-in at a time, like CPA's own per-provider OAuth state. Kept in memory on purpose: it
 * lives at most the few minutes until Mistral's `expires_at`, and a plugin reload mid-sign-in only
 * means the next status poll answers "start again".
 */
let attempt: { processId: string; verifier: string; pollUrl: string; expiresAt: number; finishing?: Promise<void> } | null = null;

async function json(res: Response, what: string): Promise<Record<string, unknown>> {
  if (!res.ok) throw new Error(`${what} failed (HTTP ${res.status}).`);
  const body = (await res.json().catch(() => null)) as unknown;
  if (!isObject(body)) throw new Error(`${what} returned an unexpected response.`);
  return body;
}

function sameOrigin(url: unknown, base: string, what: string): string {
  if (typeof url !== "string" || !url.startsWith(`${base}/`)) throw new Error(`${what} returned an unexpected URL.`);
  return url;
}

/** Starts the Vibe browser sign-in and returns the URL to open. */
export async function startSignIn(): Promise<string> {
  const verifier = randomBytes(64).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  const body = await json(
    await fetch(`${CONSOLE_API}/vibe/sign-in`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code_challenge: challenge, code_challenge_method: "S256" }),
      signal: timeoutSignal(15_000),
    }),
    "Starting Mistral sign-in",
  );
  const expiresAt = Date.parse(String(body.expires_at));
  if (typeof body.process_id !== "string" || !Number.isFinite(expiresAt)) throw new Error("Starting Mistral sign-in returned an unexpected response.");
  const url = sameOrigin(body.sign_in_url, CONSOLE, "Starting Mistral sign-in");
  attempt = { processId: body.process_id, verifier, pollUrl: sameOrigin(body.poll_url, CONSOLE_API, "Starting Mistral sign-in"), expiresAt };
  return url;
}

/** One poll step. "wait" while the browser step is pending, "ok" once the account is saved in CPA. */
export async function signInStatus(cpa: CpaClient): Promise<"wait" | "ok"> {
  const a = attempt;
  if (!a) throw new Error("No Mistral sign-in is in progress. Start again.");
  if (a.finishing) { await a.finishing; return "ok"; }
  if (Date.now() > a.expiresAt) { attempt = null; throw new Error("Mistral sign-in expired. Start again."); }
  const res = await fetch(a.pollUrl, { signal: timeoutSignal(15_000) });
  if (res.status === 410) { attempt = null; throw new Error("Mistral sign-in expired. Start again."); }
  const body = await json(res, "Checking Mistral sign-in");
  if (body.status === "pending") return "wait";
  if (body.status !== "completed" || typeof body.exchange_token !== "string") {
    attempt = null;
    throw new Error(body.status === "denied" ? "Mistral sign-in was denied." : typeof body.message === "string" ? body.message : "Mistral sign-in failed.");
  }
  // Polls overlap; the first completed one exchanges, the others wait for it.
  a.finishing = (async () => {
    const out = await json(
      await fetch(`${CONSOLE_API}/vibe/sign-in/${a.processId}/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ exchange_token: body.exchange_token, code_verifier: a.verifier }),
        signal: timeoutSignal(15_000),
      }),
      "Completing Mistral sign-in",
    );
    if (typeof out.api_key !== "string" || !out.api_key) throw new Error("Mistral sign-in returned no API key.");
    await saveAccount(cpa, out.api_key);
  })();
  try {
    await a.finishing;
    return "ok";
  } finally {
    if (attempt === a) attempt = null;
  }
}

async function saveAccount(cpa: CpaClient, apiKey: string) {
  // Rules first: a saved key must never route without them (wrong allowance, 422s).
  rulesInPlace = false;
  await ensureRules(cpa);
  await editConfigList<Group>(cpa, SECTION, (list) => {
    if (list.some((g) => g.keys?.some((k) => k["api-key"] === apiKey))) return list;
    const taken = new Set(list.map((g) => g.name));
    let n = 1;
    while (taken.has(`mistral-vibe-${n}`)) n += 1;
    return [...list, { name: `mistral-vibe-${n}`, "base-url": `${API}/v1`, headers: { "User-Agent": USER_AGENT }, keys: [{ "api-key": apiKey }], models: MODELS }];
  });
}

// ---- Accounts -----------------------------------------------------------------------

type Billing = { plan: string; vibe: QuotaWindow; api: QuotaWindow | null } | { error: string; signIn: boolean };
const billingCache = new Map<string, { at: number; value: Billing }>();
const BILLING_TTL_MS = 60_000;

/** One allowance; `usage_percentage` is a percent of `initial_budget`, not money. */
function budgetWindow(label: string, b: unknown): QuotaWindow | null {
  if (!isObject(b) || typeof b.usage_percentage !== "number") return null;
  const total = typeof b.initial_budget === "number" ? b.initial_budget : 0;
  const reset = typeof b.reset_at === "string" ? Date.parse(b.reset_at) : NaN;
  return {
    label,
    remaining: Math.max(0, Math.min(100, Math.round(100 - b.usage_percentage))),
    resetsAt: Number.isFinite(reset) && reset > Date.now() ? reset : null,
    money: { used: (total * b.usage_percentage) / 100, total, currency: typeof b.currency === "string" && b.currency ? b.currency : "USD" },
  };
}

/** Reads both allowances through CPA's api-call, so the key never leaves CPA after sign-in. */
async function billing(cpa: CpaClient, authIndex: string): Promise<Billing> {
  const hit = billingCache.get(authIndex);
  if (hit && Date.now() - hit.at < BILLING_TTL_MS) return hit.value;
  const call = async (path: string) => {
    const res = await cpa.request<{ status_code?: number; body?: unknown }>({
      path: "requests/api-call",
      method: "POST",
      body: { authIndex, method: "GET", url: `${API}${path}`, header: { Authorization: "Bearer $TOKEN$" } },
      timeoutMs: 15_000,
    });
    const body = typeof res?.body === "string" ? (JSON.parse(res.body || "null") as unknown) : res?.body;
    return { status: res?.status_code ?? 0, body: isObject(body) ? body : {} };
  };
  let value: Billing;
  try {
    const [budget, sub] = await Promise.all([call("/v1/billing/budget"), call("/v1/billing/subscription").catch(() => null)]);
    // The top-level fields repeat the API allowance; read the nested vibe_budget / api_budget only.
    const vibe = budgetWindow("Vibe Code", budget.body.vibe_budget);
    if (budget.status === 401 || budget.status === 403) value = { error: "Mistral rejected this key. Sign in again.", signIn: true };
    else if (!vibe) value = { error: `Could not read the Vibe allowance (HTTP ${budget.status}).`, signIn: false };
    else value = { plan: typeof sub?.body.plan_name === "string" ? sub.body.plan_name : "", vibe, api: budgetWindow("API", budget.body.api_budget) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Config reads compute auth_index from the YAML, api-call only finds keys CPA has loaded, so a
    // just-saved account answers this until CPA's config reload picks it up.
    value = /auth credential not found/i.test(message)
      ? { error: "CLIProxyAPI has not loaded this account yet. It appears after CPA reloads its config.", signIn: false }
      : { error: `Could not read the Vibe allowance: ${message}`, signIn: false };
  }
  // Only successes are cached; a failure is retried on the next list refresh (every 30 s).
  if (!("error" in value)) billingCache.set(authIndex, { at: Date.now(), value });
  return value;
}

export async function listAccounts(cpa: CpaClient): Promise<Credential[]> {
  const vibe = (await groups(cpa)).filter((g) => typeof g.name === "string" && GROUP.test(g.name));
  // A failed rule write must not hide the accounts; it is retried on the next list.
  if (vibe.length) await ensureRules(cpa).catch(() => undefined);
  // Forget deleted or re-signed accounts so the cache stays the size of the account list.
  const live = new Set(vibe.map((g) => g.keys?.[0]?.auth_index));
  for (const k of billingCache.keys()) if (!live.has(k)) billingCache.delete(k);
  return Promise.all(vibe.map(async (g): Promise<Credential> => {
    const authIndex = typeof g.keys?.[0]?.auth_index === "string" ? g.keys[0].auth_index : "";
    const b = authIndex ? await billing(cpa, authIndex) : { error: "CLIProxyAPI has not loaded this key yet.", signIn: false };
    const failed = "error" in b;
    return {
      id: g.name!, name: g.name!, provider: "mistral", email: "",
      plan: failed ? "" : b.plan, priority: 0, authIndex,
      status: failed && b.signIn ? "error" : "active", statusMessage: failed ? b.error : "",
      disabled: g.disabled === true, unavailable: false, requiresSignIn: failed && b.signIn, quotaBlocked: !failed && b.vibe.remaining === 0, runtimeOnly: false,
      success: 0, failed: 0, recent: [],
      // Vibe first: routed traffic bills it. API is shown so a mis-billed pool is visible.
      quota: failed ? [] : b.api ? [b.vibe, b.api] : [b.vibe],
      quotaObservedAt: failed ? null : Date.now(),
    };
  }));
}

export const setAccountDisabled = (cpa: CpaClient, name: string, disabled: boolean) =>
  editConfigList<Group>(cpa, SECTION, (list) => {
    if (!list.some((g) => g.name === name)) throw new Error("This account no longer exists. Refresh the list.");
    return list.map((g) => {
      if (g.name !== name) return g;
      const { disabled: _drop, ...rest } = g;
      return disabled ? { ...rest, disabled: true } : rest;
    });
  });

export const deleteAccount = (cpa: CpaClient, name: string) =>
  editConfigList<Group>(cpa, SECTION, (list) => list.filter((g) => g.name !== name));

export async function accountModels(cpa: CpaClient, name: string) {
  const g = (await groups(cpa)).find((x) => x.name === name);
  if (!g) throw new Error("This account no longer exists. Refresh the list.");
  return (g.models ?? []).flatMap((m) => (m.name ? [{ id: m.alias || m.name, name: m.name }] : []));
}
