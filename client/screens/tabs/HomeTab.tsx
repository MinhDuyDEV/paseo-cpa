import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { brewRunRpc, brewStatusRpc, refreshModelsRpc, setUsageStatisticsRpc } from "../../../shared/rpc";
import { newer } from "../../../shared/version";
import { accountName, accountState, useCredentials } from "../../data";
import {
  Badge, Banner, BigStat, Button, FadeIn, Grid, Inset, KV, PageHead, Panel, Pill, RuleStat, Segmented, Switch, T, alpha, clock, fmt, pct, providerLabel, r, Spin, until, useUi,
} from "../../components/ui";
import { DotMatrix, GlowProgress, PillBars, RangeBars, SERIES_COLORS, Swatch, TickStrip, Timeline } from "../../components/charts";
import type { Credential } from "../../../shared/rpc";
import { useUsage, type TabProps } from "../ConsoleScreen";
import { LiveRouting } from "./LiveRouting";


export function HomeTab({ status, go }: TabProps) {
  const { width } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const usage = useUsage();
  const refresh = useRpc(refreshModelsRpc);
  const refreshM = useMutation({
    mutationFn: async () => { const r = await refresh({}); if (!r.ok) throw new Error(r.error?.message ?? "Refresh failed"); },
    onSuccess: () => { toast.show("Model catalogs refreshed.", { variant: "success" }); void qc.invalidateQueries({ queryKey: ["cpa", "models"] }); },
    onError: (e) => toast.error(String((e as Error).message)),
  });
  const s = status.server!;
  const two = width >= 900;

  return (
    <View style={{ gap: 12 }}>
      <PageHead title="Overview" sub={usage.since ? `collecting since ${clock(usage.since)}` : undefined}>
        <Button icon="RefreshCw" label={refreshM.isPending ? "Refreshing…" : "Refresh catalogs"} spinning={refreshM.isPending} disabled={refreshM.isPending} onPress={() => refreshM.mutate()} />
      </PageHead>
      <OverviewGrid go={go} />
      <FadeIn index={6}><LiveRouting /></FadeIn>
      <Grid columns={two ? 2 : 1}>
        <ConnectCard baseUrl={status.baseUrl} keyMask={s.clientKeyMask} />
        <Panel icon="Server" iconColor={SERIES_COLORS[5]} title="Server">
          <Inset style={{ minHeight: 0 }}>
            <View style={{ marginVertical: -8 }}>
              <KV first label="Listening">{`${s.host || "0.0.0.0"}:${s.port}`}</KV>
              <KV label="TLS">{s.tls ? "On" : "Off"}</KV>
              <KV label="Management">{s.remoteManagement ? "Remote allowed" : "Localhost only"}</KV>
              <KV label="Usage statistics"><UsageSwitch enabled={s.usageStatisticsEnabled} /></KV>
              <KV label="Config">{s.configVersion !== null ? `v${s.configVersion}` : "—"}</KV>
              <CliVersion />
            </View>
          </Inset>
        </Panel>
      </Grid>
    </View>
  );
}

// ---- Overview cards (TavrixUI agent-overview layout) ----------------------------------------

const PINK = SERIES_COLORS[4];
const COLS = 14;
const percentile = (xs: number[], q: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]!;
};
const secs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const shortName = (c: Credential) => accountName(c).split("@")[0]!;

function OverviewGrid({ go }: { go: TabProps["go"] }) {
  const { p, width } = useUi();
  const usage = useUsage();
  const creds = useCredentials();
  const two = width >= 900;
  const split = (two ? (width - 44) / 2 : width - 32) >= 460;
  const now = Date.now();
  const recs = usage.records;

  // One window for the time-based cards: the last 70 minutes, or since collection started.
  const from = Math.max(now - 70 * 60_000, Math.min(now - 14 * 60_000, usage.since ?? now));
  const span = now - from;
  const inWin = recs.filter((x) => x.time >= from);
  const col = (t: number) => Math.min(COLS - 1, Math.max(0, Math.floor(((t - from) / span) * COLS)));
  const xLabels = [0, 1 / 3, 2 / 3, 1].map((f) => clock(from + span * f));

  const modelRank = [...inWin.reduce((m, x) => m.set(x.model, (m.get(x.model) ?? 0) + 1), new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1]);
  const colorOf = new Map(modelRank.slice(0, 5).map(([m], i) => [m, SERIES_COLORS[i]!]));
  const mColor = (m: string) => colorOf.get(m) ?? p.muted;

  // Requests: models × time
  const dotRows = modelRank.slice(0, 5).map(([m]) => ({ key: m, label: m, color: mColor(m), cells: Array<number>(COLS).fill(0) }));
  for (const x of inWin) { const r = dotRows.find((d) => d.key === x.model); if (r) r.cells[col(x.time)]! += 1; }
  const last5 = recs.filter((x) => x.time >= now - 5 * 60_000).length;

  // Accounts
  const list = creds.data?.credentials ?? [];
  const kinds = { available: 0, cooling: 0, signin: 0, paused: 0 };
  for (const c of list) kinds[accountState(c).kind] += 1;
  const segs = [
    { key: "Available", color: p.ok, value: kinds.available },
    { key: "Cooling", color: p.warn, value: kinds.cooling },
    { key: "Sign-in", color: p.bad, value: kinds.signin },
    { key: "Paused", color: p.muted, value: kinds.paused },
  ];

  // Tokens per request
  const okRecs = recs.filter((x) => !x.failed);
  const lastRuns = okRecs.slice(-32);
  const avgTok = lastRuns.length ? lastRuns.reduce((s, x) => s + x.totalTokens, 0) / lastRuns.length : 0;
  const p90 = percentile(lastRuns.map((x) => x.totalTokens), 0.9);
  const above = lastRuns.filter((x) => x.totalTokens > p90).length;
  const runModels = [...new Set(lastRuns.map((x) => x.model))].slice(0, 4);

  // Response time
  const lat = inWin.filter((x) => !x.failed && x.latencyMs > 0);
  const buckets = Array.from({ length: 16 }, () => [] as number[]);
  for (const x of lat) buckets[Math.min(15, Math.floor(((x.time - from) / span) * 16))]!.push(x.latencyMs);
  const points = buckets.map((b) => (b.length ? { lo: percentile(b, 0.5), hi: percentile(b, 0.95) } : null));
  const p50 = percentile(lat.map((x) => x.latencyMs), 0.5);
  const p95 = percentile(lat.map((x) => x.latencyMs), 0.95);
  const latest = [...okRecs].reverse().find((x) => x.latencyMs > 0);

  // Quota
  const windows = list.filter((c) => !c.disabled).flatMap((c) => c.quota.map((w) => ({ c, w })));
  const lowest = [...windows].sort((a, b) => a.w.remaining - b.w.remaining)[0];
  const lowCount = windows.filter((x) => x.w.remaining < 40).length;
  const upcoming = windows.filter((x) => x.w.resetsAt && x.w.resetsAt > now && x.w.resetsAt < now + 24 * 3600_000).sort((a, b) => a.w.resetsAt! - b.w.resetsAt!);
  const horizon = Math.min(24 * 3600_000, Math.max(3 * 3600_000, (upcoming[Math.min(upcoming.length - 1, 3)]?.w.resetsAt ?? now) - now + 40 * 60_000));
  const tFrom = now - horizon * 0.12, tTo = now + horizon;
  const toneColor = (r: number) => (r < 15 ? p.bad : r < 40 ? p.warn : SERIES_COLORS[0]);
  const noTraffic = <T muted>No requests yet. Cards fill in as clients use the proxy.</T>;

  return (
    <Grid columns={two ? 2 : 1}>
      <Panel icon="Zap" iconColor={SERIES_COLORS[3]} title="Requests" onOpen={() => go("usage")}>
        <Inset split={split} left={
          <>
            <Pill label="Last 5m" value={String(last5)} />
            <BigStat value={fmt(inWin.length)} unit="requests" sub={`${Math.round(span / 60_000)} min · ${modelRank.length} models`} />
          </>
        }>
          {dotRows.length ? <DotMatrix rows={dotRows} xLabels={xLabels} replay={0} /> : noTraffic}
        </Inset>
      </Panel>

      <Panel icon="Users" iconColor={SERIES_COLORS[2]} title="Accounts" onOpen={() => go("accounts")}>
        <Inset>
          <View style={{ gap: 14 }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
              <BigStat value={String(list.length)} unit="accounts" />
              <View style={{ flex: 1 }} />
              {segs.map((x) => <Swatch key={x.key} color={x.color} label={x.key} />)}
            </View>
            <TickStrip segments={segs} replay={list.length} />
            <View style={{ flexDirection: "row", gap: 10 }}>
              {segs.map((x) => <RuleStat key={x.key} color={x.color} value={String(x.value)} sub={pct(x.value, list.length || 1)} />)}
            </View>
          </View>
        </Inset>
      </Panel>

      <Panel icon="Database" iconColor={SERIES_COLORS[1]} title="Tokens per request" onOpen={() => go("usage")}>
        <Inset>
          {lastRuns.length ? (
            <View style={{ gap: 12 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <BigStat value={fmt(avgTok)} unit="avg / request" />
                <View style={{ flex: 1, minWidth: 12, height: 1, backgroundColor: p.line }} />
                <Pill label="P90" value={fmt(p90)} color={PINK} />
                <View style={{ flex: 1, minWidth: 12, height: 1, backgroundColor: p.line }} />
                <T color={PINK}>{above} above</T>
              </View>
              <PillBars bars={lastRuns.map((x) => ({ value: x.totalTokens, color: mColor(x.model), label: `${x.model} ${fmt(x.totalTokens)} tokens` }))}
                line={p90} lineLabel={fmt(p90)} over={PINK} replay={0} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 12, rowGap: 4, marginLeft: 42 }}>
                {runModels.map((m) => <Swatch key={m} color={mColor(m)} label={m} />)}
              </View>
            </View>
          ) : noTraffic}
        </Inset>
      </Panel>

      <Panel icon="Activity" iconColor={PINK} title="Response time" onOpen={() => go("usage")}>
        <Inset split={split} left={
          <>
            <Pill label="Now" value={latest ? secs(latest.latencyMs) : "—"} color={PINK} />
            <BigStat value={lat.length ? `${secs(p50)} – ${secs(p95)}` : "—"} sub="p50 – p95" />
          </>
        }>
          {lat.length ? <RangeBars points={points} line={p95} xLabels={xLabels} base={alpha(SERIES_COLORS[5], 0.4)} hot={PINK} now={SERIES_COLORS[0]} replay={0} /> : noTraffic}
        </Inset>
      </Panel>

      <Panel icon="Gauge" iconColor={SERIES_COLORS[0]} title="Lowest quota" onOpen={() => go("accounts")}>
        <Inset>
          {lowest ? (
            <View style={{ gap: 16 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <View style={{ flexShrink: 1, minWidth: 0 }}>
                  <T style={{ fontSize: 18, lineHeight: 24, fontWeight: "500" }} lines={1}>{shortName(lowest.c)}</T>
                  <T muted lines={1}>{[providerLabel(lowest.c.provider), lowest.c.plan].filter(Boolean).join(" · ")}</T>
                </View>
                <View style={{ flex: 1, minWidth: 12, height: 1, backgroundColor: p.line }} />
                <Pill label="Left" value={`${lowest.w.remaining}%`} color={toneColor(lowest.w.remaining)} />
                <View style={{ flex: 1, minWidth: 12, height: 1, backgroundColor: p.line }} />
                <View style={{ alignItems: "flex-end", flexShrink: 0 }}>
                  <T style={{ fontSize: 18, lineHeight: 24, fontWeight: "500" }}>{lowest.w.label}</T>
                  <T muted>{lowest.w.resetsAt ? `resets ${until(lowest.w.resetsAt)}` : "window reset"}</T>
                </View>
              </View>
              <GlowProgress pct={lowest.w.remaining} color={toneColor(lowest.w.remaining)} replay={0} />
              <T v="small" muted>{lowCount > 1 ? `${lowCount - 1} more quota windows under 40%` : "Every other window has more than 40% left"}</T>
            </View>
          ) : <T muted>Quota appears after requests go through Claude or Codex accounts.</T>}
        </Inset>
      </Panel>

      <Panel icon="CalendarClock" iconColor={p.bad} title="Quota resets" onOpen={() => go("accounts")}>
        <Inset>
          {upcoming.length ? (
            <View style={{ gap: 10 }}>
              <Timeline from={tFrom} to={tTo} replay={0}
                ticks={[0, 1 / 3, 2 / 3, 1].map((f) => { const at = now + horizon * f * 0.95; return { at, label: clock(at) }; })}
                marks={upcoming.slice(0, 6).map(({ c, w }) => ({ key: `${c.name}-${w.label}`, at: w.resetsAt!, label: `${shortName(c)} · ${w.label}`, color: toneColor(w.remaining) }))} />
              <View style={{ flexDirection: "row", gap: 8 }}>
                <T lines={1} style={{ flex: 1 }}>{shortName(upcoming[0]!.c)} <T muted>· {upcoming[0]!.w.label} · {upcoming[0]!.w.remaining}% left</T></T>
                <T color={PINK}>Resets {until(upcoming[0]!.w.resetsAt)}</T>
              </View>
            </View>
          ) : <T muted>No quota window resets in the next 24 hours.</T>}
        </Inset>
      </Panel>
    </Grid>
  );
}

function UsageSwitch({ enabled }: { enabled: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const set = useRpc(setUsageStatisticsRpc);
  const m = useMutation({
    mutationFn: async (v: boolean) => { const r = await set({ enabled: v }); if (!r.ok) throw new Error(r.error?.message ?? "Failed"); },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["cpa", "status"] }),
    onError: (e) => toast.error(String((e as Error).message)),
  });
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <T style={{ fontWeight: "500" }}>{(m.isPending ? !!m.variables : enabled) ? "On" : "Off"}</T>
      <Switch label="Usage statistics" value={m.isPending ? !!m.variables : enabled} disabled={m.isPending} onChange={(v) => m.mutate(v)} />
    </View>
  );
}

// ---- Connect ------------------------------------------------------------------------------

const PROTOCOLS = [
  { id: "openai", label: "OpenAI", icon: "Hexagon", path: "/v1", hint: "OpenAI-compatible" },
  { id: "claude", label: "Claude", icon: "Asterisk", path: "", hint: "Anthropic Messages API" },
  { id: "gemini", label: "Gemini", icon: "Sparkle", path: "", hint: "Gemini API" },
] as const;

function ConnectCard({ baseUrl, keyMask }: { baseUrl: string; keyMask: string | null }) {
  const { p } = useUi();
  const toast = useToast();
  const [proto, setProto] = useState<(typeof PROTOCOLS)[number]["id"]>("openai");
  const cur = PROTOCOLS.find((x) => x.id === proto)!;
  const url = `${baseUrl.replace(/\/+$/, "")}${cur.path}`;
  const field = { flexDirection: "row" as const, alignItems: "center" as const, gap: 8, height: 32, paddingLeft: 10, paddingRight: 2, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.surface };
  return (
    <Panel icon="Plug" iconColor={SERIES_COLORS[1]} title="Connect a client" right={<Badge tone="ok" label="Reachable" />}>
      <Inset style={{ minHeight: 0 }}>
      <View style={{ gap: 12 }}>
        <Segmented items={PROTOCOLS} value={proto} onChange={setProto} />
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between" }}><T muted>Base URL</T><T muted>{cur.hint}</T></View>
          <View style={field}>
            <T v="mono" lines={1} style={{ flex: 1 }} selectable>{url}</T>
            <Button variant="ghost" icon="Copy" accessibilityLabel="Copy base URL"
              onPress={() => copyText(url).then(() => toast.show("Base URL copied.", { variant: "success" }), () => toast.error("Copy is not available here."))} />
          </View>
        </View>
        <View style={{ gap: 6 }}>
          <T muted>Client key</T>
          <View style={[field, { paddingRight: 10 }]}>
            <T v="mono" lines={1} style={{ flex: 1 }}>{keyMask ?? "No client key in access.api-keys"}</T>
            <T v="small" muted>stays in the daemon</T>
          </View>
        </View>
      </View>
      </Inset>
    </Panel>
  );
}

// ---- CLIProxyAPI version + Homebrew update ------------------------------------------------

const STEPS = { upgrade: ["Updating Homebrew", "Upgrading CLIProxyAPI", "Restarting service", "Waiting for CLIProxyAPI"], restart: ["Restarting service", "Waiting for CLIProxyAPI"] } as const;

function useBrew() {
  const status = useRpc(brewStatusRpc);
  return useQuery({
    queryKey: ["cpa", "brew"],
    queryFn: () => status({}),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchInterval: (q) => (q.state.data?.job.state === "running" ? 1000 : false),
  });
}

/** One KV row in the Server panel: what runs, what Homebrew offers, and the action that closes the gap. */
function CliVersion() {
  const { p } = useUi();
  const q = useBrew();
  const [open, setOpen] = useState<"upgrade" | "restart" | null>(null);
  const d = q.data;
  const running = d?.running ?? d?.installed ?? null;
  const canUpgrade = !!d?.available && !d.pinned && newer(d.brewLatest, d.installed);
  const needsRestart = !!d?.available && !canUpgrade && newer(d.installed, d.running);
  const busy = d?.job.state === "running";

  let state: React.ReactNode;
  if (q.isPending) state = <T muted>Checking…</T>;
  else if (busy) state = <Badge tone="accent" label={d!.job.step || "Updating…"} />;
  else if (canUpgrade) state = <Badge tone="warn" label={`${d!.brewLatest} available`} />;
  else if (needsRestart) state = <Badge tone="warn" label={`${d!.installed} installed, restart to apply`} />;
  else if (d?.available) state = <Badge tone="ok" label="Up to date" />;
  else state = null;

  const hint = !d ? null
    : !d.available ? d.reason
    : d.pinned ? "Pinned in Homebrew; run brew unpin cliproxyapi to allow updates."
    : newer(d.githubLatest, d.brewLatest) ? `GitHub already has ${d.githubLatest}; Homebrew has not published it yet.`
    : null;

  return (
    <View style={{ paddingVertical: 8, gap: 6, borderTopWidth: 1, borderTopColor: p.line }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 28, flexWrap: "wrap" }}>
        <T muted style={{ flex: 1 }}>CLIProxyAPI</T>
        <T style={{ fontWeight: "500" }}>{running ? `v${running}` : "—"}</T>
        {state}
        {busy ? <Button label="Show progress" onPress={() => setOpen(d!.job.action ?? "upgrade")} />
          : canUpgrade ? <Button icon="ArrowUpCircle" label="Update" variant="primary" onPress={() => setOpen("upgrade")} />
          : needsRestart ? <Button icon="RotateCw" label="Restart" variant="primary" onPress={() => setOpen("restart")} />
          : <Button icon="RefreshCw" accessibilityLabel="Check for updates" spinning={q.isFetching} disabled={q.isFetching} onPress={() => void q.refetch()} />}
      </View>
      {hint ? <T v="small" muted>{hint}</T> : null}
      <UpdateModal action={open} onClose={() => setOpen(null)} />
    </View>
  );
}

function UpdateModal({ action, onClose }: { action: "upgrade" | "restart" | null; onClose: () => void }) {
  const { p } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useBrew();
  const runRpc = useRpc(brewRunRpc);
  const d = q.data;
  const job = d?.job;
  const mine = !!job && job.action === action && job.state !== "idle" && (job.startedAt ?? 0) > 0;
  const start = useMutation({
    mutationFn: async () => { const r = await runRpc({ action: action! }); if (!r.ok) throw new Error(r.error ?? "Could not start"); },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["cpa", "brew"] }),
    onError: (e) => toast.error(String((e as Error).message)),
  });
  const [started, setStarted] = useState(false);
  const showProgress = started || (mine && job!.state === "running");
  const finished = showProgress && (job?.state === "done" || job?.state === "failed");
  const close = () => {
    if (finished) void qc.invalidateQueries({ queryKey: ["cpa"] });
    setStarted(false);
    onClose();
  };
  const steps = action ? STEPS[action] : [];
  const current = job?.step ? steps.indexOf(job.step as never) : job?.state === "done" ? steps.length : -1;

  return (
    <Modal title={action === "restart" ? "Restart CLIProxyAPI" : "Update CLIProxyAPI"} open={!!action} onOpenChange={(o) => { if (!o) close(); }}>
      <Modal.Content>
        {!showProgress ? (
          <>
            <T>
              {action === "restart"
                ? <>Restart the Homebrew service so <T style={{ fontWeight: "600" }}>v{d?.installed}</T> replaces the running v{d?.running}.</>
                : <>Update from <T style={{ fontWeight: "600" }}>v{d?.installed}</T> to <T style={{ fontWeight: "600" }}>v{d?.brewLatest}</T> with Homebrew.</>}
            </T>
            <T muted>Runs {action === "upgrade" ? "brew update, brew upgrade cliproxyapi, then " : ""}brew services restart cliproxyapi. The proxy is down for a few seconds and requests in flight fail.</T>
            <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
              <Button label="Cancel" variant="ghost" onPress={close} />
              <Button label={action === "restart" ? "Restart" : "Update"} icon={action === "restart" ? "RotateCw" : "ArrowUpCircle"} variant="primary"
                disabled={start.isPending} onPress={() => { setStarted(true); start.mutate(); }} />
            </View>
          </>
        ) : (
          <>
            <View style={{ gap: 8 }}>
              {steps.map((s, i) => {
                const done = current > i || job?.state === "done";
                const now = current === i && job?.state === "running";
                const failed = job?.state === "failed" && current === i;
                return (
                  <View key={s} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Spin on={now}><Icon name={done ? "CircleCheck" : now ? "LoaderCircle" : failed ? "CircleX" : "Circle"} size={16} color={done ? p.ok : failed ? p.bad : now ? p.accent : p.muted} /></Spin>
                    <T muted={!done && !now}>{s}</T>
                  </View>
                );
              })}
            </View>
            <ScrollView style={{ maxHeight: 220, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.canvas }} contentContainerStyle={{ padding: 10 }}>
              {(job?.log ?? []).slice(-120).map((l, i) => <T key={i} v="mono" muted={!l.startsWith("$")} color={l.startsWith("Error") ? p.bad : undefined} selectable>{l}</T>)}
            </ScrollView>
            {job?.state === "done" ? <T color={p.ok} style={{ fontWeight: "500" }}>CLIProxyAPI is running {d?.running ? `v${d.running}` : "again"}. Accounts and usage reconnect on their own.</T> : null}
            {job?.state === "failed" ? <Banner title="Update failed" body={job.error ?? undefined} /> : null}
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Button label={finished ? "Close" : "Hide"} variant={finished ? "primary" : "ghost"} onPress={close} />
            </View>
          </>
        )}
      </Modal.Content>
    </Modal>
  );
}
