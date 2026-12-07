import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, Platform, View, type ViewStyle } from "react-native";
import type { UsageRecord } from "../../../shared/rpc";
import { accountName, useCredentials } from "../../data";
import { SERIES_COLORS } from "../../components/charts";
import { Button, EASE, FadeIn, Ico, Inset, NATIVE, Panel, ProviderTile, PulseDot, T, alpha, fmt, providerLabel, r, useNow, useUi } from "../../components/ui";
import { useUsage } from "../ConsoleScreen";

const WINDOW_MS = 5 * 60_000;
const BARS = 60; // 5-second buckets
const ROUTES = 4;
const FEED = 5;
const BLUE = SERIES_COLORS[0];
/** Height changes glide on web; native just redraws. */
const GROW = (Platform.OS === "web" ? { transitionProperty: "height, background-color", transitionDuration: "420ms", transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)" } : {}) as ViewStyle;

const ago = (ms: number, now: number) => {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
};
const secs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const short = (name: string) => name.split("@")[0]!;

interface Route { key: string; client: string; model: string; provider: string; account: string; count: number; last: number }

/**
 * Who is calling which model through which account, right now. Compact by design: one line per
 * route and per request. Ticks come from `useNow`, which stops while the plugin is hidden.
 */
export function LiveRouting() {
  const { p } = useUi();
  const usage = useUsage();
  const creds = useCredentials();
  const tick = useNow(2000);
  const [pausedAt, setPausedAt] = useState<number | null>(null);
  const now = pausedAt ?? tick;

  const byAuth = useMemo(() => new Map((creds.data?.credentials ?? []).map((c) => [c.authIndex, c])), [creds.data]);
  const seen = usage.records.filter((x) => x.time <= now);
  const recent = seen.filter((x) => x.time > now - WINDOW_MS);
  const nameOf = (x: UsageRecord) => { const c = byAuth.get(x.authIndex); return c ? accountName(c) : providerLabel(x.provider || "upstream"); };
  const routes = useMemo(() => {
    const m = new Map<string, Route>();
    for (const x of recent) {
      const key = `${x.client}|${x.model}|${x.authIndex}`;
      const g = m.get(key);
      if (g) { g.count += 1; g.last = Math.max(g.last, x.time); continue; }
      m.set(key, { key, client: x.client, model: x.model, provider: byAuth.get(x.authIndex)?.provider ?? x.provider, account: nameOf(x), count: 1, last: x.time });
    }
    return [...m.values()].sort((a, b) => b.count - a.count).slice(0, ROUTES);
  }, [recent.length, now, byAuth]);
  const bars = Array<number>(BARS).fill(0);
  for (const x of recent) bars[Math.min(BARS - 1, Math.floor((x.time - (now - WINDOW_MS)) / (WINDOW_MS / BARS)))]! += 1;
  const last = seen.at(-1);
  const feed = seen.slice(-FEED).reverse();
  const live = usage.live && !pausedAt;
  const rpm = recent.length / 5;

  return (
    <Panel icon="Route" iconColor={BLUE} title="Live routing" right={
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <PulseDot color={live ? p.ok : p.muted} live={live} />
        <T v="small" muted>{pausedAt ? "Paused" : usage.live ? "Live" : "Connecting"}</T>
        <Button variant="ghost" icon={pausedAt ? "Play" : "Pause"} accessibilityLabel={pausedAt ? "Resume" : "Pause"} onPress={() => setPausedAt(pausedAt ? null : Date.now())} />
      </View>
    }>
      <Inset style={{ minHeight: 0 }}>
        <View style={{ gap: 14 }}>
          {/* One line of numbers, one slim strip of 5-second buckets. */}
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 16 }}>
            <View style={{ gap: 2 }}>
              <T><T style={{ fontSize: 20, lineHeight: 24, fontWeight: "500" }}>{rpm.toFixed(rpm >= 10 ? 0 : 1)}</T><T muted> req/min</T></T>
              <T v="small" muted>{recent.length} in 5 min{last ? ` · last ${ago(last.time, now)} ago` : ""}</T>
            </View>
            <Strip values={bars} />
          </View>

          {routes.length === 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6 }}>
              <Ico name="Radio" size={14} />
              <T muted>No requests in the last 5 minutes.</T>
            </View>
          ) : (
            <View style={{ gap: 6 }}>
              {routes.map((rt) => <RouteRow key={rt.key} route={rt} share={rt.count / Math.max(1, recent.length)} />)}
            </View>
          )}

          {feed.length ? (
            <View style={{ borderTopWidth: 1, borderTopColor: p.line, paddingTop: 8 }}>
              {feed.map((x) => <FeedRow key={x.id} x={x} now={now} account={nameOf(x)} />)}
            </View>
          ) : null}
        </View>
      </Inset>
    </Panel>
  );
}

/** 5-second buckets over 5 minutes as thin ticks; the newest bucket is lit. */
function Strip({ values }: { values: number[] }) {
  const { p } = useUi();
  const max = Math.max(1, ...values);
  const H = 28;
  return (
    <View style={{ flex: 1, minWidth: 0, height: H, flexDirection: "row", alignItems: "flex-end", gap: 2 }} accessibilityLabel="Requests per 5 seconds, last 5 minutes">
      {values.map((v, i) => (
        <View key={i} style={{ flex: 1, maxWidth: 6, height: v ? Math.max(5, (v / max) * H) : 3, borderRadius: 2,
          backgroundColor: v ? (i === values.length - 1 ? BLUE : alpha(BLUE, 0.3 + 0.45 * (i / values.length))) : p.track, ...GROW }} />
      ))}
    </View>
  );
}

/** client → model → account as compact chips; a dot runs along the arrows for each new request. */
function RouteRow({ route, share }: { route: Route; share: number }) {
  const { p } = useUi();
  const pulse = route.last; // changes exactly when a new request lands on this route
  const rate = (route.count / 5).toFixed(route.count >= 25 ? 0 : 1).replace(/\.0$/, "");
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
      <Chip pulse={pulse} icon="SquareTerminal" label={route.client} flex={0.8} />
      <Flow pulse={pulse} />
      <Chip pulse={pulse} provider={route.provider} label={route.model} mono flex={1.2} />
      <Flow pulse={pulse} delay={220} />
      <Chip pulse={pulse} provider={route.provider} label={short(route.account)} flex={1} />
      <View style={{ width: 64, alignItems: "flex-end", gap: 3 }}>
        <T v="small" style={{ fontWeight: "600" }}>{rate}/min</T>
        <View style={{ width: 48, height: 2, borderRadius: 1, backgroundColor: p.track }}>
          <View style={{ width: `${Math.round(share * 100)}%`, height: 2, borderRadius: 1, backgroundColor: BLUE, ...GROW }} />
        </View>
      </View>
    </View>
  );
}

/** Replays whenever `pulse` changes (not on mount), unless motion is off or the plugin is hidden. */
function usePulse(pulse: unknown, duration: number, delay = 0) {
  const { still, awake } = useUi();
  const v = useRef(new Animated.Value(0)).current;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (still || !awake) return;
    v.setValue(0);
    const a = Animated.timing(v, { toValue: 1, duration, delay, easing: EASE, useNativeDriver: NATIVE });
    a.start();
    return () => a.stop();
  }, [pulse]);
  return v;
}

function Flow({ pulse, delay = 0 }: { pulse: unknown; delay?: number }) {
  const { p } = useUi();
  const v = usePulse(pulse, 480, delay);
  const W = 18;
  return (
    <View style={{ width: W, height: 28, justifyContent: "center" }}>
      <View style={{ height: 1, backgroundColor: p.track }} />
      <Animated.View style={{ position: "absolute", width: 5, height: 5, borderRadius: 3, backgroundColor: BLUE,
        opacity: v.interpolate({ inputRange: [0, 0.15, 0.85, 1], outputRange: [0, 1, 1, 0] }),
        transform: [{ translateX: v.interpolate({ inputRange: [0, 1], outputRange: [-2, W - 3] }) }] }} />
    </View>
  );
}

function Chip({ pulse, icon, provider, label, mono, flex }: { pulse: unknown; icon?: string; provider?: string; label: string; mono?: boolean; flex: number }) {
  const { p } = useUi();
  const v = usePulse(pulse, 800);
  return (
    <View style={{ flex, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: 8, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.surface }}>
      <Animated.View pointerEvents="none" style={{ position: "absolute", top: -1, left: -1, right: -1, bottom: -1, borderRadius: r.md, borderWidth: 1, borderColor: BLUE,
        opacity: v.interpolate({ inputRange: [0, 0.2, 1], outputRange: [0, 1, 0] }) }} />
      {provider ? <ProviderTile provider={provider} size={24} /> : <Ico name={icon ?? "Circle"} size={14} />}
      <T v={mono ? "mono" : "small"} lines={1} style={{ flex: 1, fontWeight: mono ? "400" : "500" }}>{label}</T>
    </View>
  );
}

/** One request per line, newest on top; new lines fade in. */
function FeedRow({ x, now, account }: { x: UsageRecord; now: number; account: string }) {
  const { p, width } = useUi();
  const wide = width >= 700;
  return (
    <FadeIn style={{ flexDirection: "row", alignItems: "center", gap: 10, height: 28 }}>
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: x.failed ? p.bad : p.ok }} />
      <T v="small" muted style={{ width: 30, fontVariant: ["tabular-nums"] }}>{ago(x.time, now)}</T>
      <T v="small" lines={1} style={{ width: 70, fontWeight: "500" }}>{x.client}</T>
      <T v="mono" lines={1} style={{ flex: 1, minWidth: 0 }}>{x.model}</T>
      {wide ? <T v="small" muted lines={1} style={{ width: 140 }}>{short(account)}</T> : null}
      <T v="small" muted style={{ width: wide ? 120 : 70, textAlign: "right", fontVariant: ["tabular-nums"] }} lines={1}>
        {x.failed ? `failed ${x.failStatus || ""}`.trim() : wide ? `${fmt(x.inputTokens + x.cacheReadTokens + x.cacheWriteTokens)} → ${fmt(x.outputTokens)}` : fmt(x.totalTokens)}
      </T>
      <T v="small" muted style={{ width: 40, textAlign: "right", fontVariant: ["tabular-nums"] }}>{x.latencyMs ? secs(x.latencyMs) : "—"}</T>
    </FadeIn>
  );
}
