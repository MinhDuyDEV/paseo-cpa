import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Normalised failure from the daemon-side CPA client. */
export const cpaErrorSchema = z.object({
  kind: z.enum(["unreachable", "unauthorized", "not-configured", "cpa-error", "invalid-response", "invalid-settings"]),
  message: z.string(),
  status: z.number().int().optional(),
});
export type CpaError = z.infer<typeof cpaErrorSchema>;

const okSchema = z.object({ ok: z.boolean(), error: cpaErrorSchema.nullable() });

export const serverInfoSchema = z.object({
  host: z.string(),
  port: z.number(),
  tls: z.boolean(),
  remoteManagement: z.boolean(),
  usageStatisticsEnabled: z.boolean(),
  configVersion: z.number().nullable(),
  /** First client key from `access.api-keys`, masked. The key itself never leaves the daemon. */
  clientKeyMask: z.string().nullable(),
});

export const statusRpc = defineRpc({
  name: "cpa.status",
  input: z.object({}).default({}),
  output: z.object({
    baseUrl: z.string(),
    hasManagementKey: z.boolean(),
    server: serverInfoSchema.nullable(),
    counts: z
      .object({
        credentials: z.number(),
        disabled: z.number(),
        unavailable: z.number(),
        clientApiKeys: z.number(),
        providerKeys: z.number(),
        providerSections: z.array(z.string()),
      })
      .nullable(),
    error: cpaErrorSchema.nullable(),
  }),
});

/** Validates a settings document server-side (URL rules) and tests it against CPA. */
export const testSettingsRpc = defineRpc({
  name: "cpa.settings.test",
  input: z.object({ baseUrl: z.string(), managementKey: z.string() }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable(), server: serverInfoSchema.nullable() }),
});

// ---- Credentials -----------------------------------------------------------

export const quotaWindowSchema = z.object({
  label: z.string(),
  /** 0–100. */
  remaining: z.number(),
  /** Epoch ms, null when unknown or the window already reset. */
  resetsAt: z.number().nullable(),
  /** Money-based allowances (Mistral): amount spent and the period's budget. */
  money: z.object({ used: z.number(), total: z.number(), currency: z.string() }).optional(),
});
export type QuotaWindow = z.infer<typeof quotaWindowSchema>;

export const credentialSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  email: z.string(),
  plan: z.string(),
  priority: z.number(),
  authIndex: z.string(),
  status: z.string(),
  statusMessage: z.string(),
  disabled: z.boolean(),
  unavailable: z.boolean(),
  requiresSignIn: z.boolean(),
  quotaBlocked: z.boolean(),
  runtimeOnly: z.boolean(),
  success: z.number(),
  failed: z.number(),
  /** CPA's 10-minute request buckets, oldest first. */
  recent: z.array(z.object({ time: z.string(), success: z.number(), failed: z.number() })),
  /** Read from the rate-limit headers CPA last saw for this account. */
  quota: z.array(quotaWindowSchema),
  quotaObservedAt: z.number().nullable(),
});
export type Credential = z.infer<typeof credentialSchema>;

export const listCredentialsRpc = defineRpc({
  name: "cpa.credentials.list",
  input: z.object({}).default({}),
  output: z.object({ credentials: z.array(credentialSchema), error: cpaErrorSchema.nullable() }),
});

export const setCredentialDisabledRpc = defineRpc({
  name: "cpa.credentials.set_disabled",
  input: z.object({ name: z.string(), disabled: z.boolean() }),
  output: okSchema,
});

export const deleteCredentialRpc = defineRpc({
  name: "cpa.credentials.delete",
  input: z.object({ name: z.string() }),
  output: okSchema,
});

export const refreshCredentialsRpc = defineRpc({
  name: "cpa.credentials.refresh",
  input: z.object({}).default({}),
  output: okSchema,
});

export const credentialModelsRpc = defineRpc({
  name: "cpa.credentials.models",
  input: z.object({ name: z.string() }),
  output: z.object({ models: z.array(z.object({ id: z.string(), name: z.string() })), error: cpaErrorSchema.nullable() }),
});

// ---- OAuth -----------------------------------------------------------------

/** `mistral` is signed in by the plugin itself (server/mistralVibe.ts), the rest by CPA. */
export const OAUTH_PROVIDERS = ["claude", "codex", "antigravity", "kimi", "xai", "mistral"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

export const oauthStartRpc = defineRpc({
  name: "cpa.oauth.start",
  input: z.object({ provider: z.enum(OAUTH_PROVIDERS) }),
  /** `state` identifies this sign-in; status and callback need it (CPA answers "ok" to a status call without one). */
  output: z.object({ url: z.string().nullable(), state: z.string().nullable(), error: cpaErrorSchema.nullable() }),
});

export const oauthStatusRpc = defineRpc({
  name: "cpa.oauth.status",
  input: z.object({ provider: z.enum(OAUTH_PROVIDERS), state: z.string().nullable() }),
  output: z.object({ status: z.string(), error: cpaErrorSchema.nullable() }),
});

export const oauthCallbackRpc = defineRpc({
  name: "cpa.oauth.callback",
  input: z.object({ provider: z.enum(OAUTH_PROVIDERS), state: z.string().nullable(), callbackUrl: z.string() }),
  output: okSchema,
});

// ---- Usage -----------------------------------------------------------------

export const usageRecordSchema = z.object({
  id: z.string(),
  /** Epoch ms. */
  time: z.number(),
  model: z.string(),
  provider: z.string(),
  authIndex: z.string(),
  client: z.string(),
  endpoint: z.string(),
  failed: z.boolean(),
  failStatus: z.number(),
  error: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  cacheReadTokens: z.number(),
  /** Prompt-cache creation (Anthropic); 0 when the upstream does not report it. */
  cacheWriteTokens: z.number(),
  totalTokens: z.number(),
  latencyMs: z.number(),
  /** Time to first token; 0 when unknown. */
  ttftMs: z.number(),
});
export type UsageRecord = z.infer<typeof usageRecordSchema>;

/**
 * The app holds only the recent end of the history, for the live views (Home, Live routing, the
 * Models sparkline). Long ranges and totals are computed by the daemon (`usageSummaryRpc`,
 * `usageTotalsRpc`), so the app never loads or rescans the whole history.
 */
export const USAGE_TAIL = { ms: 2 * 60 * 60_000, min: 100, max: 10_000 } as const;

/** The recent end of a time-ordered history: the last `USAGE_TAIL.ms`, at least `min` and at most `max` records. */
export function usageTail<T extends { time: number }>(records: readonly T[], now: number): T[] {
  const cutoff = now - USAGE_TAIL.ms;
  let start = Math.max(0, records.length - USAGE_TAIL.max);
  while (start < records.length - USAGE_TAIL.min && records[start]!.time < cutoff) start += 1;
  return records.slice(start);
}

/** The first event is the recent tail (`reset: true`); every later event carries new records. */
export const cpaUsageSubscription = defineSubscription({
  name: "cpa.usage",
  input: z.object({}).default({}),
  event: z.object({
    records: z.array(usageRecordSchema),
    reset: z.boolean(),
    /** Epoch ms when the daemon started collecting. */
    since: z.number(),
    error: cpaErrorSchema.nullable(),
  }),
});

/** Usage tab ranges; 0 means the whole history. */
export const USAGE_RANGES = { "15m": 15 * 60_000, "1h": 60 * 60_000, "6h": 6 * 60 * 60_000, "24h": 24 * 60 * 60_000, all: 0 } as const;
export type UsageRange = keyof typeof USAGE_RANGES;

/** Sums over a set of records. Latency and TTFT count successful requests only; gen* feed tokens per second. */
export const usageTotalsSchema = z.object({
  count: z.number(),
  fail: z.number(),
  in: z.number(),
  out: z.number(),
  reason: z.number(),
  read: z.number(),
  write: z.number(),
  total: z.number(),
  genOut: z.number(),
  genMs: z.number(),
  latSum: z.number(),
  latN: z.number(),
  ttftSum: z.number(),
  ttftN: z.number(),
});
export type UsageTotals = z.infer<typeof usageTotalsSchema>;

/** Top entries by tokens; `provider` is the label fallback for accounts without a credential name. */
const usageRankSchema = z.object({ key: z.string(), value: z.number(), provider: z.string() });

export const usageFilterSchema = z.object({
  range: z.enum(Object.keys(USAGE_RANGES) as [UsageRange, ...UsageRange[]]),
  model: z.string(),
  client: z.string(),
  account: z.string(),
  result: z.enum(["all", "ok", "failed"]),
});
export type UsageFilter = z.infer<typeof usageFilterSchema>;

/** Everything the Usage tab shows, computed on the daemon over the whole history. */
export const usageSummaryRpc = defineRpc({
  name: "cpa.usage.summary",
  input: usageFilterSchema.extend({ trendBuckets: z.number().int().min(1).max(96) }),
  output: z.object({
    /** Records in the whole history. */
    kept: z.number(),
    since: z.number(),
    /** Filter choices, from the whole history. */
    options: z.object({ models: z.array(z.string()), clients: z.array(z.string()), accounts: z.array(z.string()) }),
    from: z.number(),
    to: z.number(),
    minutes: z.number(),
    totals: usageTotalsSchema,
    /** The same-length window just before this one; null for All or when collection started later. */
    prev: usageTotalsSchema.nullable(),
    spark: z.array(usageTotalsSchema),
    trend: z.object({
      series: z.array(z.object({ key: z.string(), label: z.string() })),
      buckets: z.array(z.object({ from: z.number(), to: z.number(), values: z.record(z.string(), z.number()) })),
    }),
    top: z.object({ models: z.array(usageRankSchema), clients: z.array(usageRankSchema), accounts: z.array(usageRankSchema) }),
    /** Newest matching records first, capped. */
    rows: z.array(usageRecordSchema),
    matched: z.number(),
  }),
});

/** Whole-history totals for the Accounts and Models tabs. */
export const usageTotalsRpc = defineRpc({
  name: "cpa.usage.totals",
  input: z.object({}).default({}),
  output: z.object({
    tokensByAuth: z.record(z.string(), z.number()),
    models: z.record(z.string(), z.object({ requests: z.number(), tokens: z.number(), last: z.number() })),
  }),
});

export const setUsageStatisticsRpc = defineRpc({
  name: "cpa.usage.set_enabled",
  input: z.object({ enabled: z.boolean() }),
  output: okSchema,
});

// ---- Models ----------------------------------------------------------------

export const modelSchema = z.object({ id: z.string(), ownedBy: z.string().optional(), provider: z.string().optional() });
export const listModelsRpc = defineRpc({
  name: "cpa.models.list",
  input: z.object({}).default({}),
  output: z.object({ models: z.array(modelSchema), error: cpaErrorSchema.nullable() }),
});

export const refreshModelsRpc = defineRpc({
  name: "cpa.models.refresh",
  input: z.object({}).default({}),
  output: okSchema,
});

// ---- Provider API keys -----------------------------------------------------

export const providerKeySchema = z.object({
  section: z.string(),
  /** Position inside the section; used to address the entry on writes. */
  index: z.number(),
  name: z.string(),
  baseUrl: z.string(),
  keyMask: z.string(),
  keyCount: z.number(),
  modelCount: z.number(),
  priority: z.number().nullable(),
  disabled: z.boolean(),
  prefix: z.string(),
  proxyUrl: z.string(),
  requestRetry: z.number().nullable(),
  disableCooling: z.boolean().nullable(),
  /** Masked only; the secrets stay in the daemon. */
  keys: z.array(z.object({ mask: z.string(), weight: z.number().nullable() })),
  models: z.array(z.object({ name: z.string(), alias: z.string() })),
  excludedModels: z.array(z.string()),
  /** Values of secret-looking headers (Authorization, *key*, *token*…) are masked. */
  headers: z.array(z.object({ name: z.string(), value: z.string(), secret: z.boolean() })),
});
export type ProviderKey = z.infer<typeof providerKeySchema>;

/** Provider sections the editor offers, in CPA's v8 `api-keys` layout. */
export const PROVIDER_SECTIONS = ["claude", "codex", "gemini", "openai-compatibility", "xai", "vertex", "interactions", "meta"] as const;

/** A provider group as the editor sends it. `keep` points at an existing key so its secret never travels. */
export const providerKeyInputSchema = z.object({
  /** Present when editing; the entry is matched by index and name so a stale form cannot hit another entry. */
  ref: z.object({ section: z.string(), index: z.number(), name: z.string() }).nullable(),
  section: z.enum(PROVIDER_SECTIONS),
  name: z.string().trim().min(1, "Name is required"),
  baseUrl: z.string().trim(),
  keys: z.array(z.object({ keep: z.number().optional(), apiKey: z.string().trim().optional(), weight: z.number().int().min(1).max(1_000_000).nullable() })).min(1, "Add at least one API key"),
  priority: z.number().int().nullable(),
  prefix: z.string().trim(),
  proxyUrl: z.string().trim(),
  requestRetry: z.number().int().nullable(),
  disableCooling: z.boolean().nullable(),
  models: z.array(z.object({ name: z.string().trim().min(1), alias: z.string().trim() })),
  excludedModels: z.array(z.string().trim().min(1)),
  headers: z.array(z.object({ name: z.string().trim().min(1), value: z.string().optional(), keep: z.boolean().optional() })),
  disabled: z.boolean(),
});
export type ProviderKeyInput = z.infer<typeof providerKeyInputSchema>;

export const saveProviderKeyRpc = defineRpc({
  name: "cpa.keys.save",
  input: providerKeyInputSchema,
  output: okSchema,
});

// ---- Client keys (access.api-keys) ---------------------------------------------

export const listClientKeysRpc = defineRpc({
  name: "cpa.access.list",
  input: z.object({}).default({}),
  output: z.object({ keys: z.array(z.object({ index: z.number(), mask: z.string() })), error: cpaErrorSchema.nullable() }),
});

/** Adds `value`, or a freshly generated key when empty. The new key is returned once so it can be copied. */
export const addClientKeyRpc = defineRpc({
  name: "cpa.access.add",
  input: z.object({ value: z.string().trim().optional() }),
  output: z.object({ ok: z.boolean(), key: z.string().nullable(), error: cpaErrorSchema.nullable() }),
});

const clientKeyRef = { index: z.number(), mask: z.string() };

export const deleteClientKeyRpc = defineRpc({
  name: "cpa.access.delete",
  input: z.object(clientKeyRef),
  output: okSchema,
});

/** Explicit, user-initiated: the only call that returns a client key in full (for copying into a client). */
export const revealClientKeyRpc = defineRpc({
  name: "cpa.access.reveal",
  input: z.object(clientKeyRef),
  output: z.object({ key: z.string().nullable(), error: cpaErrorSchema.nullable() }),
});

export const listProviderKeysRpc = defineRpc({
  name: "cpa.keys.list",
  input: z.object({}).default({}),
  output: z.object({ keys: z.array(providerKeySchema), error: cpaErrorSchema.nullable() }),
});

const keyRef = { section: z.string(), index: z.number(), name: z.string() };

export const setProviderKeyDisabledRpc = defineRpc({
  name: "cpa.keys.set_disabled",
  input: z.object({ ...keyRef, disabled: z.boolean() }),
  output: okSchema,
});

export const deleteProviderKeyRpc = defineRpc({
  name: "cpa.keys.delete",
  input: z.object(keyRef),
  output: okSchema,
});

export const checkProviderKeyRpc = defineRpc({
  name: "cpa.keys.check",
  input: z.object(keyRef),
  output: z.object({ ok: z.boolean(), status: z.number().nullable(), latencyMs: z.number().nullable(), error: cpaErrorSchema.nullable() }),
});

// ---- Homebrew update ---------------------------------------------------------

export const brewJobSchema = z.object({
  action: z.enum(["upgrade", "restart"]).nullable(),
  state: z.enum(["idle", "running", "done", "failed"]),
  step: z.string(),
  log: z.array(z.string()),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  error: z.string().nullable(),
});

export const brewStatusRpc = defineRpc({
  name: "cpa.brew.status",
  input: z.object({}).default({}),
  output: z.object({
    /** Homebrew manages a CPA on this machine, so update and restart can run. */
    available: z.boolean(),
    reason: z.string().nullable(),
    /** Version of the process answering right now (X-CPA-VERSION). */
    running: z.string().nullable(),
    installed: z.string().nullable(),
    brewLatest: z.string().nullable(),
    githubLatest: z.string().nullable(),
    pinned: z.boolean(),
    service: z.string().nullable(),
    job: brewJobSchema,
  }),
});

export const brewRunRpc = defineRpc({
  name: "cpa.brew.run",
  input: z.object({ action: z.enum(["upgrade", "restart"]) }),
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

// ---- Harness: pi -----------------------------------------------------------

export const PI_APIS = ["anthropic-messages", "openai-completions", "openai-responses"] as const;
export const PI_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The per-model fields the Harness tab edits; everything else in pi's entry is preserved. */
export const piModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  contextWindow: z.number().int().positive(),
  maxTokens: z.number().int().positive(),
  reasoning: z.boolean(),
  images: z.boolean(),
});
export type PiModel = z.infer<typeof piModelSchema>;

const piProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  baseUrl: z.string(),
  api: z.string(),
  hasApiKey: z.boolean(),
  /** baseUrl has CLIProxyAPI's host and port. */
  pointsAtCpa: z.boolean(),
  models: z.array(piModelSchema),
});
export type PiProvider = z.infer<typeof piProviderSchema>;

const piStateSchema = z.object({
  installed: z.boolean(),
  agentDir: z.string(),
  /** Hash of models.json + settings.json; Apply is refused when the files changed since. */
  revision: z.string(),
  providers: z.array(piProviderSchema),
  defaults: z.object({ provider: z.string().nullable(), model: z.string().nullable(), thinking: z.string().nullable() }),
});
export type PiState = z.infer<typeof piStateSchema>;

export const piStateRpc = defineRpc({
  name: "cpa.harness.pi.state",
  input: z.object({}).default({}),
  output: z.object({ state: piStateSchema.nullable(), error: z.string().nullable() }),
});

const piApplyInputSchema = z.object({
  revision: z.string(),
  provider: z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i, "Use letters, digits, dot, dash or underscore"),
    name: z.string().min(1),
    baseUrl: z.string().url(),
    api: z.enum(PI_APIS),
    /** "keep" reuses the key already in models.json; "client" copies a CPA client key there. */
    apiKey: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("keep") }),
      z.object({ kind: z.literal("client"), index: z.number().int(), mask: z.string() }),
    ]),
  }),
  models: z.array(piModelSchema),
  /** null leaves pi's current default untouched. */
  defaults: z.object({ model: z.string().nullable(), thinking: z.enum(PI_THINKING).nullable() }),
});
export type PiApplyInput = z.infer<typeof piApplyInputSchema>;

export const piApplyRpc = defineRpc({
  name: "cpa.harness.pi.apply",
  input: piApplyInputSchema,
  output: z.object({ ok: z.boolean(), error: z.string().nullable() }),
});

// ---- Console UI state ------------------------------------------------------

/** Kept by the daemon (plugin screens have no client storage), so every device reopens on the last tab. */
const uiStateSchema = z.object({ tab: z.string().nullable() });

export const uiStateRpc = defineRpc({
  name: "cpa.ui.get",
  input: z.object({}).default({}),
  output: uiStateSchema,
});

export const saveUiStateRpc = defineRpc({
  name: "cpa.ui.set",
  input: uiStateSchema,
  output: z.object({ ok: z.boolean() }),
});
