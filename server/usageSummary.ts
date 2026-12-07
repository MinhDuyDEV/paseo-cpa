import type { RpcOutput } from "@getpaseo/plugin";
import { USAGE_RANGES, type UsageFilter, type UsageRecord, type UsageTotals, type usageSummaryRpc, type usageTotalsRpc } from "../shared/rpc";

const SPARK_BUCKETS = 24;
const TOP = 5;
const TREND_SERIES = 5;
const ROWS = 100;

const emptyTotals = (): UsageTotals => ({
  count: 0, fail: 0, in: 0, out: 0, reason: 0, read: 0, write: 0, total: 0, genOut: 0, genMs: 0, latSum: 0, latN: 0, ttftSum: 0, ttftN: 0,
});

function add(t: UsageTotals, x: UsageRecord) {
  t.count += 1;
  t.fail += x.failed ? 1 : 0;
  t.in += x.inputTokens; t.out += x.outputTokens; t.reason += x.reasoningTokens;
  t.read += x.cacheReadTokens; t.write += x.cacheWriteTokens; t.total += x.totalTokens;
  if (x.failed) return;
  if (x.latencyMs > 0) {
    t.latSum += x.latencyMs; t.latN += 1;
    if (x.outputTokens > 0) { t.genOut += x.outputTokens; t.genMs += x.latencyMs; }
  }
  if (x.ttftMs > 0) { t.ttftSum += x.ttftMs; t.ttftN += 1; }
}

const sorted = (s: Set<string>) => [...s].filter(Boolean).sort();

function ranked(m: Map<string, { value: number; provider: string }>, limit: number) {
  return [...m.entries()].sort((a, b) => b[1].value - a[1].value).slice(0, limit).map(([key, v]) => ({ key, ...v }));
}

function bump(m: Map<string, { value: number; provider: string }>, key: string, x: UsageRecord) {
  const v = m.get(key);
  if (v) v.value += x.totalTokens;
  else m.set(key, { value: x.totalTokens, provider: x.provider });
}

/** Everything the Usage tab shows, over the whole history. Records are in time order. */
export function summarize(
  records: readonly UsageRecord[], since: number, input: UsageFilter & { trendBuckets: number }, now = Date.now(),
): RpcOutput<typeof usageSummaryRpc> {
  const ms = USAGE_RANGES[input.range];
  const keep = (x: UsageRecord) => (input.model === "all" || x.model === input.model) && (input.client === "all" || x.client === input.client)
    && (input.account === "all" || x.authIndex === input.account) && (input.result === "all" || (input.result === "failed") === x.failed);
  const withPrev = ms > 0 && since <= now - 2 * ms;

  const models = new Set<string>(), clients = new Set<string>(), accounts = new Set<string>();
  const rows: UsageRecord[] = [];
  const prev = withPrev ? emptyTotals() : null;
  for (const x of records) {
    models.add(x.model); clients.add(x.client); accounts.add(x.authIndex);
    if (!keep(x)) continue;
    if (!ms || x.time >= now - ms) rows.push(x);
    else if (prev && x.time >= now - 2 * ms) add(prev, x);
  }

  let from = now - ms;
  if (!ms) { from = now - 60_000; for (const x of rows) if (x.time < from) from = x.time; }
  const span = Math.max(1, now - from);
  const slot = (t: number, n: number) => Math.min(n - 1, Math.max(0, Math.floor(((t - from) / span) * n)));

  const totals = emptyTotals();
  const spark = Array.from({ length: SPARK_BUCKETS }, emptyTotals);
  const byModel = new Map<string, { value: number; provider: string }>();
  const byClient = new Map<string, { value: number; provider: string }>();
  const byAuth = new Map<string, { value: number; provider: string }>();
  for (const x of rows) {
    add(totals, x);
    add(spark[slot(x.time, SPARK_BUCKETS)]!, x);
    bump(byModel, x.model, x); bump(byClient, x.client, x); bump(byAuth, x.authIndex, x);
  }

  // Token trend: the top models by tokens, the rest folded into one series.
  const modelRank = ranked(byModel, Infinity);
  const series = modelRank.slice(0, TREND_SERIES).map((m) => ({ key: m.key, label: m.key }));
  if (modelRank.length > TREND_SERIES) series.push({ key: "__other", label: `${modelRank.length - TREND_SERIES} other models` });
  const shown = new Set(series.map((s) => s.key));
  const n = input.trendBuckets;
  const buckets = Array.from({ length: n }, (_, i) => ({ from: from + (span * i) / n, to: from + (span * (i + 1)) / n, values: {} as Record<string, number> }));
  for (const x of rows) {
    const key = shown.has(x.model) ? x.model : "__other";
    const b = buckets[slot(x.time, n)]!;
    b.values[key] = (b.values[key] ?? 0) + x.totalTokens;
  }

  return {
    kept: records.length,
    since,
    options: { models: sorted(models), clients: sorted(clients), accounts: sorted(accounts) },
    from,
    to: now,
    minutes: Math.max(1, (now - Math.max(from, since)) / 60_000),
    totals,
    prev,
    spark,
    trend: { series, buckets },
    top: { models: modelRank.slice(0, TOP), clients: ranked(byClient, TOP), accounts: ranked(byAuth, TOP) },
    rows: rows.slice(-ROWS).reverse(),
    matched: rows.length,
  };
}

/** Whole-history totals per account and per model. */
export function usageTotals(records: readonly UsageRecord[]): RpcOutput<typeof usageTotalsRpc> {
  const tokensByAuth: Record<string, number> = {};
  const models: Record<string, { requests: number; tokens: number; last: number }> = {};
  for (const x of records) {
    if (x.authIndex) tokensByAuth[x.authIndex] = (tokensByAuth[x.authIndex] ?? 0) + x.totalTokens;
    const m = (models[x.model] ??= { requests: 0, tokens: 0, last: 0 });
    m.requests += 1; m.tokens += x.totalTokens; if (x.time > m.last) m.last = x.time;
  }
  return { tokensByAuth, models };
}
