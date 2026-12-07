import type { RpcOutput } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { USAGE_RANGES, setUsageStatisticsRpc, usageSummaryRpc, type UsageRange, type UsageRecord, type UsageTotals } from "../../../shared/rpc";
import { accountName, useCredentials } from "../../data";
import { Delta, Donut, RankList, SERIES_COLORS, StackedBars, StatCard, Swatch, type Bucket, type Series } from "../../components/charts";
import {
  Badge, Banner, Bar, Button, Card, CardHeader, Empty, Grid, Ico, LoadingCards, PageHead, PulseDot, Segmented, SelectButton, T, clock, fmt, pct, r as radius, useUi,
} from "../../components/ui";
import { useUsage, type TabProps } from "../ConsoleScreen";

const RANGES = [
  { id: "15m", label: "15 min" },
  { id: "1h", label: "1 hour" },
  { id: "6h", label: "6 hours" },
  { id: "24h", label: "24 hours" },
  { id: "all", label: "All" },
] as const satisfies ReadonlyArray<{ id: UsageRange; label: string }>;
type RangeId = (typeof RANGES)[number]["id"];
/** The daemon recomputes the summary over the whole history; refresh it at most this often. */
const REFRESH_MS = 5000;

type Summary = RpcOutput<typeof usageSummaryRpc>;
type AccountLabel = (authIndex: string, provider: string) => string;

const secs = (ms: number | null) => (ms === null ? "—" : ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
const mean = (sum: number, n: number) => (n ? sum / n : null);

export function UsageTab({ status }: TabProps) {
  const { p, width, awake } = useUi();
  const qc = useQueryClient();
  const usage = useUsage();
  const creds = useCredentials();
  const [view, setView] = useState<"overview" | "requests">("overview");
  const [range, setRange] = useState<RangeId>("1h");
  const [model, setModel] = useState("all");
  const [client, setClient] = useState("all");
  const [account, setAccount] = useState("all");
  const [result, setResult] = useState<"all" | "ok" | "failed">("all");
  const enable = useRpc(setUsageStatisticsRpc);
  const enableM = useMutation({
    mutationFn: () => enable({ enabled: true }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["cpa", "status"] }),
  });

  // Totals, charts and the request list are computed by the daemon; the last answer stays on screen
  // while a new filter loads, and renders that do not change it reuse the cached result.
  const summarize = useRpc(usageSummaryRpc);
  const input = { range, model, client, account, result, trendBuckets: width < 640 ? 16 : 32 };
  const sq = useQuery({
    queryKey: ["cpa", "usage-summary", input],
    queryFn: () => summarize(input),
    placeholderData: keepPreviousData,
    refetchInterval: awake ? REFRESH_MS : false,
    refetchOnWindowFocus: false,
  });
  const s = sq.data;

  const nameByAuth = useMemo(() => new Map((creds.data?.credentials ?? []).map((c) => [c.authIndex, accountName(c)])), [creds.data]);
  const accountLabel: AccountLabel = (authIndex, provider) => nameByAuth.get(authIndex) ?? (provider || "upstream");
  const label = (x: UsageRecord) => accountLabel(x.authIndex, x.provider);
  /** Charts replay their intro whenever the filtered slice changes shape. */
  const filterKey = `${range}|${model}|${client}|${account}|${result}`;

  if (status.server && !status.server.usageStatisticsEnabled) {
    return (
      <View style={{ gap: 12 }}>
        <PageHead title="Usage" />
        <Banner tone="warn" title="Usage statistics are off" body="Turn them on so CLIProxyAPI reports each request to this plugin."
          action={<Button label={enableM.isPending ? "Turning on…" : "Turn on usage statistics"} variant="primary" disabled={enableM.isPending} onPress={() => enableM.mutate()} />} />
      </View>
    );
  }

  const rangeMs = USAGE_RANGES[range];
  const options = s?.options ?? { models: [], clients: [], accounts: [] };

  return (
    <View style={{ gap: 12 }}>
      <PageHead title="Usage">
        <Segmented small items={[{ id: "overview", label: "Overview" }, { id: "requests", label: "Requests", count: s?.matched || undefined }] as const} value={view} onChange={setView} />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: 10, borderRadius: radius.md, borderWidth: 1, borderColor: p.line }}>
          <PulseDot color={usage.live ? p.ok : p.muted} live={usage.live} />
          <T muted lines={1}>{usage.live ? "Collecting" : "Connecting"} · {fmt(s?.kept ?? 0)} kept</T>
        </View>
      </PageHead>
      {usage.error ? <Banner title="Usage collection failed" body={usage.error.message} /> : null}

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Segmented small items={RANGES} value={range} onChange={setRange} />
        <SelectButton title="Model" value={model} onChange={setModel} options={[{ value: "all", label: "All models" }, ...options.models.map((m) => ({ value: m, label: m }))]} />
        <SelectButton title="Client" value={client} onChange={setClient} options={[{ value: "all", label: "All clients" }, ...options.clients.map((c) => ({ value: c, label: c }))]} />
        <SelectButton title="Account" value={account} onChange={setAccount} options={[{ value: "all", label: "All accounts" }, ...options.accounts.map((a) => ({ value: a, label: nameByAuth.get(a) ?? a }))]} />
        <SelectButton title="Result" value={result} onChange={setResult} options={[{ value: "all", label: "All results" }, { value: "ok", label: "Succeeded" }, { value: "failed", label: "Failed" }] as const} />
      </View>

      {!s ? (
        sq.error ? <Banner title="Could not load usage" body={String((sq.error as Error).message ?? sq.error)} /> : <LoadingCards count={3} />
      ) : s.kept === 0 ? (
        <Card><Empty icon="Activity" title={usage.live ? "No requests yet" : "Connecting…"}
          body={`Requests appear here as they go through the proxy${usage.since ? ` (collecting since ${clock(usage.since)})` : ""}.`} /></Card>
      ) : view === "requests" ? (
        <RequestTable rows={s.rows} label={label} />
      ) : (
        <Overview s={s} replay={filterKey} width={width} accountLabel={accountLabel} />
      )}
      {s && s.kept > 0 && rangeMs > 0 && s.to - rangeMs < s.since ? (
        <T v="small" muted>Collecting since {clock(s.since)}; earlier requests in this range were not seen by the plugin.</T>
      ) : null}
    </View>
  );
}

// ---- Overview ----------------------------------------------------------------------

function Overview({ s, replay, width, accountLabel }: { s: Summary; replay: string; width: number; accountLabel: AccountLabel }) {
  const { p } = useUi();
  const t = s.totals;
  const pt = s.prev;
  const ok = t.count - t.fail;
  const promptAll = t.in + t.read + t.write;
  const success = t.count ? ok / t.count : null;

  const tps = (x: UsageTotals) => (x.genMs ? x.genOut / (x.genMs / 1000) : null);
  const hitOf = (x: UsageTotals) => (x.in + x.read + x.write ? x.read / (x.in + x.read + x.write) : null);
  const okOf = (x: UsageTotals) => (x.count ? (x.count - x.fail) / x.count : null);
  const series = {
    req: s.spark.map((b) => b.count),
    tps: s.spark.map((b) => tps(b) ?? 0),
    tok: s.spark.map((b) => b.total),
    ok: s.spark.map((b) => okOf(b) ?? 0),
    hit: s.spark.map((b) => hitOf(b) ?? 0),
    lat: s.spark.map((b) => mean(b.latSum, b.latN) ?? 0),
  };
  const cols = width >= 1000 ? 3 : 2;
  const edge = [clock(s.from), clock(s.to)] as const;
  const card = (label: string, value: string, now: number | null, before: number | null, spark: number[], color: string, goodWhenUp = true, valueColor?: string) => (
    <StatCard key={label} label={label} value={value} color={valueColor} delta={<Delta now={now} prev={pt ? before : null} goodWhenUp={goodWhenUp} />}
      spark={spark} sparkColor={color} replay={replay} from={edge[0]} to={edge[1]} />
  );
  const items = (xs: Summary["top"]["models"], name: (key: string, provider: string) => string = (k) => k) =>
    xs.map((x) => ({ key: x.key, label: name(x.key, x.provider), value: x.value, display: fmt(x.value) }));

  return (
    <>
      <Grid columns={cols}>
        {[
          card("Requests", fmt(t.count), t.count, pt?.count ?? null, series.req, SERIES_COLORS[0]),
          card("TPS", tps(t)?.toFixed(1) ?? "—", tps(t), pt && tps(pt), series.tps, SERIES_COLORS[5]),
          card("Tokens", fmt(t.total), t.total, pt?.total ?? null, series.tok, SERIES_COLORS[2]),
          card("Success rate", success === null ? "—" : pct(ok, t.count), success, pt && okOf(pt), series.ok, p.ok, true,
            success === null ? undefined : success >= 0.95 ? p.ok : success >= 0.8 ? p.warn : p.bad),
          card("Cache hit", promptAll ? pct(t.read, promptAll) : "—", hitOf(t), pt && hitOf(pt), series.hit, SERIES_COLORS[3]),
          card("Avg latency", secs(mean(t.latSum, t.latN)), mean(t.latSum, t.latN), pt && mean(pt.latSum, pt.latN), series.lat, SERIES_COLORS[4], false),
        ]}
      </Grid>
      {t.count === 0 ? (
        <Card><Empty icon="SearchX" title="No requests match these filters" body="Pick a longer range or clear a filter." /></Card>
      ) : (
        <>
          <Grid columns={width >= 900 ? 2 : 1}>
            <TokenTrend trend={s.trend} replay={replay} />
            <TokenBreakdown t={t} replay={replay} ok={ok} minutes={s.minutes} />
          </Grid>
          <Grid columns={width >= 1000 ? 3 : 1}>
            <RankList title="Top models" unit="tokens" items={items(s.top.models)} color={SERIES_COLORS[0]} replay={replay} />
            <RankList title="Clients" unit="tokens" items={items(s.top.clients)} color={SERIES_COLORS[1]} replay={replay} />
            <RankList title="Accounts" unit="tokens" items={items(s.top.accounts, accountLabel)} color={SERIES_COLORS[2]} replay={replay} />
          </Grid>
        </>
      )}
    </>
  );
}

function TokenTrend({ trend, replay }: { trend: Summary["trend"]; replay: string }) {
  const { p } = useUi();
  const [room, setRoom] = useState(240);
  const series: Series[] = trend.series.map((x, i) => ({ ...x, color: x.key === "__other" ? p.muted : SERIES_COLORS[i]! }));
  const buckets: Bucket[] = trend.buckets;

  const hoverLine = (b: Bucket | null): ReactNode => {
    if (!b) return <T v="small" muted>Hover a bar for details</T>;
    const parts = series.filter((s) => b.values[s.key]).map((s) => (
      <View key={s.key} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: s.color }} />
        <T v="small" muted lines={1} style={{ maxWidth: 160 }}>{s.label}</T>
        <T v="small" style={{ fontWeight: "600" }}>{fmt(b.values[s.key])}</T>
      </View>
    ));
    const sum = Object.values(b.values).reduce((s, v) => s + v, 0);
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 10, rowGap: 2 }}>
        <T v="small" style={{ fontWeight: "600" }}>{clock(b.from)}–{clock(b.to)} · {fmt(sum)} tokens</T>
        {parts}
      </View>
    );
  };

  return (
    <Card>
      <CardHeader title="Token trend" />
      <View style={{ flexGrow: 1, paddingHorizontal: 16, paddingBottom: 16, gap: 10 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 4 }}>
          {series.map((s) => <Swatch key={s.key} color={s.color} label={s.label} />)}
        </View>
        {/* Fills whatever height the row gives it (the breakdown card next to it is taller). */}
        <View style={{ flexGrow: 1, minHeight: 240 }} onLayout={(e) => setRoom(e.nativeEvent.layout.height)}>
          <StackedBars buckets={buckets} series={series} height={Math.max(160, room - 66)} replay={replay} xLabel={(b) => clock(b.from)} renderHover={hoverLine} />
        </View>
      </View>
    </Card>
  );
}

function TokenBreakdown({ t, replay, ok, minutes }: { t: UsageTotals; replay: string; ok: number; minutes: number }) {
  const { p, width } = useUi();
  const slices = [
    { key: "Uncached input", value: t.in, color: SERIES_COLORS[0] },
    { key: "Cache read", value: t.read, color: SERIES_COLORS[3] },
    { key: "Cache write", value: t.write, color: SERIES_COLORS[4] },
    { key: "Output", value: t.out, color: SERIES_COLORS[1] },
  ];
  const sum = slices.reduce((s, x) => s + x.value, 0);
  const promptAll = t.in + t.read + t.write;
  const stacked = width < 520;
  return (
    <Card>
      <CardHeader title="Token breakdown" />
      <View style={{ paddingHorizontal: 16, gap: 16, flexDirection: stacked ? "column" : "row", alignItems: "center" }}>
        <Donut slices={slices} replay={replay}>
          <T v="value" style={{ textAlign: "center" }}>{sum ? pct(t.read, sum) : "—"}</T>
          <T v="small" muted style={{ textAlign: "center" }}>Cache read share</T>
        </Donut>
        <View style={{ flex: 1, alignSelf: "stretch", justifyContent: "center", gap: 12, minWidth: 0 }}>
          {slices.map((s) => (
            <View key={s.key} style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View style={{ flex: 1 }}><Swatch color={s.color} label={s.key} /></View>
                <T style={{ fontWeight: "600" }}>{fmt(s.value)}</T>
                <T muted style={{ width: 44, textAlign: "right" }}>{pct(s.value, sum)}</T>
              </View>
              <Bar pct={sum ? (s.value / sum) * 100 : 0} tone="muted" replay={replay} color={s.color} />
            </View>
          ))}
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 16, borderTopWidth: 1, borderTopColor: p.line }}>
        <Cell label="Input" value={fmt(promptAll)} />
        <Cell label="Output" value={fmt(t.out)} />
        <Cell label="Reasoning" value={fmt(t.reason)} />
        <Cell label="Cache hit rate" value={promptAll ? pct(t.read, promptAll) : "—"} />
      </View>
      <View style={{ flexDirection: stacked ? "column" : "row", gap: 8, padding: 12, paddingTop: 0 }}>
        <MiniCard icon="Activity" title="Request results">
          <Cell label="Success" value={fmt(ok)} color={p.ok} bare />
          <Cell label="Failed" value={fmt(t.fail)} color={t.fail ? p.bad : undefined} bare />
        </MiniCard>
        <MiniCard icon="Gauge" title="Performance">
          <Cell label="RPM" value={((ok + t.fail) / minutes).toFixed(2)} bare />
          <Cell label="Avg latency" value={secs(mean(t.latSum, t.latN))} bare />
          {t.ttftN ? <Cell label="First token" value={secs(mean(t.ttftSum, t.ttftN))} bare /> : null}
        </MiniCard>
      </View>
    </Card>
  );
}

function Cell({ label, value, color, bare }: { label: string; value: string; color?: string; bare?: boolean }) {
  return (
    <View style={{ flexGrow: 1, flexBasis: bare ? 0 : 110, minWidth: 0, paddingHorizontal: bare ? 0 : 16, paddingVertical: bare ? 0 : 12, gap: 2 }}>
      <T v="small" muted lines={1}>{label}</T>
      <T style={{ fontSize: 16, lineHeight: 22, fontWeight: "600" }} color={color} lines={1}>{value}</T>
    </View>
  );
}

function MiniCard({ icon, title, children }: { icon: string; title: string; children: ReactNode }) {
  const { p } = useUi();
  return (
    <View style={{ flex: 1, gap: 10, padding: 12, borderRadius: radius.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.canvas }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Ico name={icon} size={14} />
        <T v="label">{title}</T>
      </View>
      <View style={{ flexDirection: "row", gap: 12 }}>{children}</View>
    </View>
  );
}

function RequestTable({ rows, label }: { rows: UsageRecord[]; label: (x: UsageRecord) => string }) {
  const { p, width } = useUi();
  const wide = width >= 900;
  const sec = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);
  return (
    <Card>
      <CardHeader title="Requests"><T muted>newest first</T></CardHeader>
      {rows.length === 0 ? <T muted style={{ paddingHorizontal: 16, paddingBottom: 16 }}>No requests match these filters.</T> : null}
      {wide && rows.length > 0 ? (
        <View style={{ flexDirection: "row", gap: 12, paddingHorizontal: 16, paddingVertical: 8 }}>
          {["Time", "Model", "Account", "Tokens in / out", "Latency", "Result"].map((h, i) => (
            <T key={h} v="label" muted style={{ ...COLS[i] }}>{h}</T>
          ))}
        </View>
      ) : null}
      {rows.map((x) => {
        const status = <Badge tone={x.failed ? "bad" : "ok"} label={x.failed ? String(x.failStatus || "Error") : "OK"} />;
        const tokens = `${fmt(x.inputTokens + x.cacheReadTokens)} / ${fmt(x.outputTokens)}`;
        return (
          <View key={x.id} style={{ paddingHorizontal: 16, paddingVertical: 10, borderTopWidth: 1, borderTopColor: p.line, gap: 6 }}>
            {wide ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <T v="mono" muted style={COLS[0]}>{clock(x.time, true)}</T>
                <T v="mono" lines={1} style={COLS[1]}>{x.model}</T>
                <T muted lines={1} style={COLS[2]}>{label(x)} · {x.client}</T>
                <T style={COLS[3]}>{tokens}</T>
                <T style={COLS[4]}>{x.latencyMs ? sec(x.latencyMs) : "—"}</T>
                <View style={COLS[5]}>{status}</View>
              </View>
            ) : (
              <View style={{ flexDirection: "row", gap: 8 }}>
                <T v="mono" muted style={{ width: 64 }}>{clock(x.time, true)}</T>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                    <T v="mono" lines={1} style={{ flex: 1 }}>{x.model}</T>
                    {status}
                  </View>
                  <T muted lines={1}>{label(x)} · {x.client}</T>
                  <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                    <T muted>{tokens}</T>
                    <T muted>{x.latencyMs ? sec(x.latencyMs) : "—"}</T>
                  </View>
                </View>
              </View>
            )}
            {x.failed && x.error ? (
              <View style={{ marginLeft: wide ? 0 : 72, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: p.badBg }}>
                <T v="small" color={p.bad} selectable lines={3}>{x.error}</T>
              </View>
            ) : null}
          </View>
        );
      })}
    </Card>
  );
}

const COLS = [
  { width: 72 },
  { flex: 1.4, minWidth: 0 },
  { flex: 1.3, minWidth: 0 },
  { width: 120 },
  { width: 72 },
  { width: 72 },
] as const;
