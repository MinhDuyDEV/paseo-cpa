import { useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { listModelsRpc, refreshModelsRpc } from "../../../shared/rpc";
import { useUsageTotals } from "../../data";
import { SERIES_COLORS, Spark } from "../../components/charts";
import {
  Badge, Banner, BigStat, Button, Card, Chip, Empty, Grid, Ico, LoadingCards, PageHead, Panel, Inset, ProviderTile, SearchInput, Segmented, T, fmt, r, useNow, useUi,
} from "../../components/ui";
import { useUsage, type TabProps } from "../ConsoleScreen";

const OWNER_PROVIDER: Record<string, string> = { anthropic: "claude", openai: "codex", google: "gemini", moonshot: "kimi", xai: "xai" };
const providerFor = (owner: string) => OWNER_PROVIDER[owner.toLowerCase()] ?? owner.toLowerCase();
const HOUR = 60 * 60_000;
const SPARK = 12;

interface ModelStat { requests: number; tokens: number; last: number; spark: number[] }

function ago(ms: number, now: number) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function ModelsTab(_: TabProps) {
  const { width } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const usage = useUsage();
  const totals = useUsageTotals();
  const now = useNow(30_000);
  const list = useRpc(listModelsRpc);
  const refresh = useRpc(refreshModelsRpc);
  const [query, setQuery] = useState("");
  const [owner, setOwner] = useState<string | null>(null);
  const [sort, setSort] = useState<"popular" | "name">("popular");
  const q = useQuery({ queryKey: ["cpa", "models"], queryFn: () => list({}), staleTime: 60_000, refetchOnWindowFocus: false });
  const refreshM = useMutation({
    mutationFn: async () => { const r = await refresh({}); if (!r.ok) throw new Error(r.error?.message ?? "Refresh failed"); },
    onSuccess: () => { toast.show("Model catalogs refreshed.", { variant: "success" }); void qc.invalidateQueries({ queryKey: ["cpa", "models"] }); },
    onError: (e) => toast.error(String((e as Error).message)),
  });

  // Counts come from the daemon's whole-history totals; the last-hour sparkline from the recent tail.
  const stats = useMemo(() => {
    const m = new Map<string, ModelStat>();
    for (const [model, t] of Object.entries(totals.data?.models ?? {})) m.set(model, { ...t, spark: Array<number>(SPARK).fill(0) });
    for (const x of usage.records) {
      const s = m.get(x.model) ?? { requests: 0, tokens: 0, last: 0, spark: Array<number>(SPARK).fill(0) };
      s.last = Math.max(s.last, x.time);
      const i = Math.floor((x.time - (now - HOUR)) / (HOUR / SPARK));
      if (i >= 0 && i < SPARK) s.spark[i]! += 1;
      m.set(x.model, s);
    }
    return m;
  }, [totals.data, usage.records, now]);

  const head = (
    <PageHead title="Models">
      <Button icon="RefreshCw" label={refreshM.isPending ? "Refreshing…" : "Refresh catalog"} spinning={refreshM.isPending} disabled={refreshM.isPending} onPress={() => refreshM.mutate()} />
    </PageHead>
  );
  if (q.isPending) return <View style={{ gap: 12 }}>{head}<LoadingCards count={4} /></View>;
  const loadError = q.error ? String((q.error as Error).message) : q.data?.error?.message;
  if (loadError) return <View style={{ gap: 12 }}>{head}<Banner title="Could not load models" body={loadError} /></View>;
  const all = q.data?.models ?? [];
  if (all.length === 0) {
    return <View style={{ gap: 12 }}>{head}<Card><Empty icon="Boxes" title="No models exposed" body="Add an account or an API key, then refresh the catalog."
      action={<Button icon="RefreshCw" label="Refresh catalog" onPress={() => refreshM.mutate()} />} /></Card></View>;
  }

  const ownerOf = (m: (typeof all)[number]) => m.ownedBy ?? m.provider ?? "other";
  const owners = [...all.reduce((acc, m) => acc.set(ownerOf(m), (acc.get(ownerOf(m)) ?? 0) + 1), new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1]);
  const needle = query.trim().toLowerCase();
  const shown = all
    .filter((m) => (!owner || ownerOf(m) === owner) && (!needle || `${m.id} ${ownerOf(m)}`.toLowerCase().includes(needle)))
    .sort((a, b) => (sort === "name" ? a.id.localeCompare(b.id) : (stats.get(b.id)?.requests ?? 0) - (stats.get(a.id)?.requests ?? 0) || a.id.localeCompare(b.id)));
  const used = all.filter((m) => stats.has(m.id));
  const recent = all.filter((m) => (stats.get(m.id)?.last ?? 0) > now - HOUR).length;
  const top = [...stats.entries()].sort((a, b) => b[1].requests - a[1].requests)[0];
  const cols = width >= 1000 ? 3 : width >= 620 ? 2 : 1;

  return (
    <View style={{ gap: 12 }}>
      {head}
      <Grid columns={width >= 900 ? 4 : 2}>
        <SummaryCard icon="Boxes" color={SERIES_COLORS[0]} value={String(all.length)} unit="models" sub={`${owners.length} providers`} />
        <SummaryCard icon="Activity" color={SERIES_COLORS[1]} value={String(used.length)} unit="used" sub={`${recent} in the last hour`} />
        <SummaryCard icon="Flame" color={SERIES_COLORS[3]} value={top ? fmt(top[1].requests) : "—"} unit="requests" sub={top ? top[0] : "No requests yet"} mono={!!top} />
        <SummaryCard icon="Database" color={SERIES_COLORS[2]} value={fmt([...stats.values()].reduce((s, x) => s + x.tokens, 0))} unit="tokens" sub="across all models" />
      </Grid>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, flexShrink: 1 }}>
          <Chip label="All" count={all.length} active={!owner} onPress={() => setOwner(null)} />
          {owners.map(([o, n]) => <Chip key={o} label={o} count={n} active={owner === o} onPress={() => setOwner(owner === o ? null : o)} />)}
        </View>
        <View style={{ flex: 1 }} />
        <SearchInput value={query} onChange={setQuery} placeholder="Filter models" />
        <Segmented small items={[{ id: "popular", label: "Popular" }, { id: "name", label: "A–Z" }] as const} value={sort} onChange={setSort} />
      </View>

      {shown.length === 0 ? (
        <Card><Empty icon="SearchX" title="No matching models" body={needle ? `Nothing matches “${query}”.` : "No models from this provider."} /></Card>
      ) : (
        <Grid key={`${owner}|${sort}|${needle}`} columns={cols}>
          {shown.map((m) => <ModelTile key={m.id} id={m.id} owner={ownerOf(m)} stat={stats.get(m.id)} now={now} />)}
        </Grid>
      )}
    </View>
  );
}

function SummaryCard({ icon, color, value, unit, sub, mono }: { icon: string; color: string; value: string; unit: string; sub: string; mono?: boolean }) {
  return (
    <Panel icon={icon} iconColor={color} title={unit[0]!.toUpperCase() + unit.slice(1)}>
      <Inset style={{ minHeight: 0 }}>
        <BigStat value={value} unit={unit} />
        <T v={mono ? "mono" : "small"} muted lines={1} style={{ marginTop: 2 }}>{sub}</T>
      </Inset>
    </Panel>
  );
}

function ModelTile({ id, owner, stat, now }: { id: string; owner: string; stat?: ModelStat; now: number }) {
  const { p } = useUi();
  const toast = useToast();
  const hot = !!stat && stat.last > now - 5 * 60_000;
  const copy = () => copyText(id).then(() => toast.show(`Copied ${id}`, { variant: "success" }), () => toast.error("Copy is not available here."));
  return (
    <Pressable onPress={copy} accessibilityRole="button" accessibilityLabel={`Copy ${id}`}
      style={(s) => ({
        flexGrow: 1, gap: 12, padding: 14, borderRadius: r.xl, borderWidth: 1,
        borderColor: (s as { hovered?: boolean }).hovered ? p.track : p.line,
        backgroundColor: p.surface,
        transform: [{ scale: s.pressed ? 0.99 : 1 }],
      })}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <ProviderTile provider={providerFor(owner)} />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <T v="mono" lines={2} style={{ fontSize: 13, lineHeight: 18, fontWeight: "500" }}>{id}</T>
          <T v="small" muted lines={1}>{owner}</T>
        </View>
        {hot ? <Badge tone="ok" label="Live" /> : null}
        <Ico name="Copy" size={14} />
      </View>
      <View style={{ flexGrow: 1 }} />
      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 12, paddingTop: 10, borderTopWidth: 1, borderTopColor: p.line }}>
        {stat ? (
          <>
            <View style={{ gap: 2 }}>
              <T style={{ fontWeight: "600" }}>{fmt(stat.requests)} <T muted style={{ fontWeight: "400" }}>req</T> · {fmt(stat.tokens)} <T muted style={{ fontWeight: "400" }}>tok</T></T>
              <T v="small" muted>last {ago(stat.last, now)}</T>
            </View>
            <View style={{ flex: 1, minWidth: 40 }}><Spark values={stat.spark} color={SERIES_COLORS[0]} height={26} replay={0} /></View>
          </>
        ) : <T v="small" muted>Not used yet</T>}
      </View>
    </Pressable>
  );
}
