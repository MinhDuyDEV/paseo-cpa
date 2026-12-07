import { useEffect, useRef, useState, type ReactNode } from "react";
import { Animated, Pressable, View } from "react-native";
import { EASE, NATIVE, T, fmt, useUi } from "./ui";

/** Categorical colours that hold up on both light and dark Paseo themes. */
export const SERIES_COLORS = ["#3b82f6", "#10b981", "#8b5cf6", "#f59e0b", "#ec4899", "#06b6d4"] as const;

/** 0 → 1 over `duration`, restarted whenever `replay` changes. */
function useIntro(replay: unknown, duration: number, native = NATIVE) {
  const { still } = useUi();
  const v = useRef(new Animated.Value(still ? 1 : 0)).current;
  useEffect(() => {
    if (still) return v.setValue(1);
    v.setValue(0);
    const a = Animated.timing(v, { toValue: 1, duration, easing: EASE, useNativeDriver: native });
    a.start();
    return () => a.stop();
  }, [replay, still]);
  return v;
}

export function Swatch({ color, label }: { color: string; label: string }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, maxWidth: 220 }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
      <T v="small" muted lines={1} style={{ flexShrink: 1 }}>{label}</T>
    </View>
  );
}

// ---- Stacked bars ------------------------------------------------------------------

export interface Series { key: string; label: string; color: string }
export interface Bucket { from: number; to: number; values: Record<string, number> }

/** A round axis maximum: 1, 2 or 5 × 10^n, at or above `max`. */
function niceMax(max: number) {
  if (max <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 5, 10].find((m) => m * pow >= max) ?? 10) * pow;
}

/** Bars grow from the baseline left-to-right; hovering (or tapping) a bar reports it through `renderHover`. */
export function StackedBars({ buckets, series, height = 160, replay, xLabel, renderHover }: {
  buckets: Bucket[]; series: Series[]; height?: number; replay: unknown;
  xLabel: (b: Bucket) => string; renderHover: (b: Bucket | null) => ReactNode;
}) {
  const { p } = useUi();
  const [hover, setHover] = useState<number | null>(null);
  const v = useIntro(replay, 900);
  const totals = buckets.map((b) => series.reduce((s, x) => s + (b.values[x.key] ?? 0), 0));
  const top = niceMax(Math.max(0, ...totals));
  const n = buckets.length;
  const ticks = [1, 0.5, 0];

  return (
    <View style={{ gap: 8 }}>
      <View style={{ minHeight: 18 }}>{renderHover(hover === null ? null : buckets[hover] ?? null)}</View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ height, justifyContent: "space-between", alignItems: "flex-end", width: 40 }}>
          {ticks.map((f) => <T key={f} v="small" muted style={{ fontSize: 11, lineHeight: 12, marginTop: f === 1 ? -6 : 0, marginBottom: f === 0 ? -6 : 0 }}>{fmt(top * f)}</T>)}
        </View>
        <View style={{ flex: 1, height }}>
          {ticks.map((f) => (
            <View key={f} style={{ position: "absolute", left: 0, right: 0, top: (1 - f) * height, height: 1, backgroundColor: f === 0 ? p.line : p.hover }} />
          ))}
          <View style={{ flex: 1, flexDirection: "row", alignItems: "flex-end", gap: 3, overflow: "hidden" }}
            accessibilityLabel={`Token chart, ${fmt(totals.reduce((s, x) => s + x, 0))} tokens`}>
            {buckets.map((b, i) => {
              const h = (totals[i]! / top) * height;
              const start = (i / Math.max(1, n)) * 0.45;
              const dim = hover !== null && hover !== i;
              return (
                <Pressable key={i} style={{ flex: 1, minWidth: 0, height: "100%", justifyContent: "flex-end" }}
                  onHoverIn={() => setHover(i)} onHoverOut={() => setHover((x) => (x === i ? null : x))}
                  onPress={() => setHover((x) => (x === i ? null : i))}>
                  <Animated.View style={{
                    height: h, borderTopLeftRadius: 2, borderTopRightRadius: 2, overflow: "hidden", opacity: dim ? 0.45 : 1,
                    transform: [{ translateY: v.interpolate({ inputRange: [0, start, start + 0.55, 1], outputRange: [h, h, 0, 0] }) }],
                  }}>
                    {[...series].reverse().map((s) => {
                      const val = b.values[s.key] ?? 0;
                      return val > 0 ? <View key={s.key} style={{ height: (val / top) * height, backgroundColor: s.color }} /> : null;
                    })}
                  </Animated.View>
                </Pressable>
              );
            })}
          </View>
        </View>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between", marginLeft: 48 }}>
        {[0, Math.floor(n / 3), Math.floor((2 * n) / 3), n - 1].filter((i, k, a) => i >= 0 && a.indexOf(i) === k).map((i) => (
          <T key={i} v="small" muted style={{ fontSize: 11 }}>{xLabel(buckets[i]!)}</T>
        ))}
      </View>
    </View>
  );
}

// ---- Donut -------------------------------------------------------------------------

export interface Slice { key: string; value: number; color: string }

/**
 * Plugins get no SVG, so each slice is built from clipped, rotated half-discs (≤180° per piece).
 * Every angle scales with one 0→1 value, so the whole ring sweeps in from 12 o'clock.
 */
export function Donut({ slices, size = 168, thickness = 20, replay, children }: {
  slices: Slice[]; size?: number; thickness?: number; replay: unknown; children?: ReactNode;
}) {
  const { p } = useUi();
  const v = useIntro(replay, 880);
  const total = slices.reduce((s, x) => s + x.value, 0);
  const pieces: Array<{ key: string; start: number; deg: number; color: string }> = [];
  let at = 0;
  for (const s of slices) {
    let deg = total ? (s.value / total) * 360 : 0;
    let part = 0;
    while (deg > 0.05) {
      const d = Math.min(180, deg);
      pieces.push({ key: `${s.key}-${part++}`, start: at, deg: d, color: s.color });
      at += d; deg -= d;
    }
  }
  const half = size / 2;
  const spin = (deg: number) => v.interpolate({ inputRange: [0, 1], outputRange: ["0deg", `${deg}deg`] });
  return (
    <View style={{ width: size, height: size }}>
      <View style={{ position: "absolute", width: size, height: size, borderRadius: half, backgroundColor: p.track }} />
      {pieces.map((x) => (
        <Animated.View key={x.key} style={{ position: "absolute", width: size, height: size, transform: [{ rotate: spin(x.start) }] }}>
          <View style={{ position: "absolute", left: half, width: half, height: size, overflow: "hidden" }}>
            <Animated.View style={{ position: "absolute", left: -half, width: size, height: size, borderRadius: half, overflow: "hidden", transform: [{ rotate: spin(x.deg) }] }}>
              <View style={{ width: half, height: size, backgroundColor: x.color }} />
            </Animated.View>
          </View>
        </Animated.View>
      ))}
      <View style={{ position: "absolute", left: thickness, top: thickness, right: thickness, bottom: thickness, borderRadius: half, backgroundColor: p.surface, alignItems: "center", justifyContent: "center", padding: 8 }}>
        {children}
      </View>
    </View>
  );
}

// ---- TavrixUI agent-overview charts ----------------------------------------------------

/** Rows × columns of dots; brightness follows the count (Tool Activity). Columns fade in left to right. */
export function DotMatrix({ rows, xLabels, replay }: {
  rows: Array<{ key: string; label: string; color: string; cells: number[] }>; xLabels: string[]; replay: unknown;
}) {
  const { p } = useUi();
  const v = useIntro(replay, 900);
  const cols = rows[0]?.cells.length ?? 0;
  const max = Math.max(1, ...rows.flatMap((r) => r.cells));
  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 9 }}>
        {rows.map((r) => (
          <View key={r.key} accessibilityLabel={`${r.label}: ${r.cells.reduce((s, x) => s + x, 0)} requests`} style={{ flexDirection: "row", justifyContent: "space-between" }}>
            {r.cells.map((c, i) => {
              const at = (i / Math.max(1, cols)) * 0.5;
              return (
                <Animated.View key={i} style={{
                  width: 7, height: 7, borderRadius: 4, backgroundColor: c ? r.color : p.track,
                  opacity: v.interpolate({ inputRange: [0, at, at + 0.4, 1], outputRange: [0, 0, c ? 0.35 + 0.65 * (c / max) : 1, c ? 0.35 + 0.65 * (c / max) : 1] }),
                  transform: [{ scale: v.interpolate({ inputRange: [0, at, at + 0.4, 1], outputRange: [0.4, 0.4, 1, 1] }) }],
                }} />
              );
            })}
          </View>
        ))}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {xLabels.map((l, i) => <T key={i} v="small" muted style={{ fontSize: 11 }}>{l}</T>)}
      </View>
    </View>
  );
}

/** A strip of thin ticks split between segments by share (Agent Time Split). */
export function TickStrip({ segments, ticks = 44, height = 22, replay }: { segments: Array<{ key: string; color: string; value: number }>; ticks?: number; height?: number; replay: unknown }) {
  const { p } = useUi();
  const v = useIntro(replay, 900);
  const total = segments.reduce((s, x) => s + x.value, 0);
  // Largest-remainder split so the ticks always add up and every non-zero segment shows.
  const raw = segments.map((s) => (total ? (s.value / total) * ticks : 0));
  const counts = raw.map((x, i) => (segments[i]!.value > 0 ? Math.max(1, Math.floor(x)) : 0));
  let left = ticks - counts.reduce((s, x) => s + x, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0 && k < order.length; k++) if (segments[order[k]![1]]!.value > 0) { counts[order[k]![1]]! += 1; left -= 1; }
  const colors = counts.flatMap((n, i) => Array<string>(Math.max(0, n)).fill(segments[i]!.color)).slice(0, ticks);
  while (colors.length < ticks) colors.push(p.track);
  return (
    <View style={{ flexDirection: "row", gap: 2, height }}>
      {colors.map((c, i) => {
        const at = (i / ticks) * 0.55;
        return (
          <Animated.View key={i} style={{ flex: 1, borderRadius: 2, backgroundColor: c,
            opacity: v.interpolate({ inputRange: [0, at, at + 0.3, 1], outputRange: [0, 0, 1, 1] }),
            transform: [{ scaleY: v.interpolate({ inputRange: [0, at, at + 0.3, 1], outputRange: [0.2, 0.2, 1, 1] }) }] }} />
        );
      })}
    </View>
  );
}

/** Thin rounded bars against a labelled threshold; the part above it turns `over` (Token Budget). */
export function PillBars({ bars, line, lineLabel, over, height = 92, replay }: {
  bars: Array<{ value: number; color: string; label: string }>; line: number; lineLabel: string; over: string; height?: number; replay: unknown;
}) {
  const { p } = useUi();
  const v = useIntro(replay, 900);
  const top = Math.max(line * 1.15, ...bars.map((b) => b.value), 1);
  const y = (x: number) => (x / top) * height;
  const n = bars.length;
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <View style={{ width: 34, height }}>
        <T v="small" color={over} style={{ position: "absolute", top: height - y(line) - 8, fontSize: 11 }}>{lineLabel}</T>
        <T v="small" muted style={{ position: "absolute", bottom: -4, fontSize: 11 }}>0</T>
      </View>
      <View style={{ flex: 1, height }}>
        <View style={{ position: "absolute", left: 0, right: 0, bottom: y(line), height: 1, backgroundColor: over, opacity: 0.7 }} />
        <View style={{ flex: 1, flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", overflow: "hidden" }}>
          {bars.map((b, i) => {
            const h = Math.max(3, y(b.value));
            const cap = b.value > line ? h - y(line) : 0;
            const at = (i / Math.max(1, n)) * 0.45;
            return (
              <Animated.View key={i} accessibilityLabel={b.label} style={{ width: 5, height: h, borderRadius: 3, overflow: "hidden", backgroundColor: b.color,
                transform: [{ translateY: v.interpolate({ inputRange: [0, at, at + 0.55, 1], outputRange: [h, h, 0, 0] }) }] }}>
                {cap ? <View style={{ height: cap, backgroundColor: over }} /> : null}
              </Animated.View>
            );
          })}
        </View>
      </View>
    </View>
  );
}

/** Floating low–high bars per bucket against a threshold; the newest bar is highlighted (Latency Range). */
export function RangeBars({ points, line, xLabels, height = 92, base, hot, now, replay }: {
  points: Array<{ lo: number; hi: number } | null>; line: number; xLabels: string[]; height?: number; base: string; hot: string; now: string; replay: unknown;
}) {
  const { p } = useUi();
  const v = useIntro(replay, 900);
  const top = Math.max(line * 1.2, ...points.map((x) => x?.hi ?? 0), 1);
  const y = (x: number) => (x / top) * height;
  const last = points.length - 1 - [...points].reverse().findIndex((x) => x);
  return (
    <View style={{ gap: 8 }}>
      <View style={{ height }}>
        <View style={{ position: "absolute", left: 0, right: 0, bottom: y(line), height: 1, backgroundColor: hot, opacity: 0.7 }} />
        <View style={{ flex: 1, flexDirection: "row", justifyContent: "space-between" }}>
          {points.map((pt, i) => {
            if (!pt) return <View key={i} style={{ width: 6 }} />;
            const lo = y(pt.lo), hi = Math.max(lo + 6, y(pt.hi));
            const above = Math.max(0, hi - Math.max(lo, y(line)));
            const at = (i / points.length) * 0.45;
            return (
              <Animated.View key={i} style={{ width: 6, position: "relative", height: "100%",
                opacity: v.interpolate({ inputRange: [0, at, at + 0.4, 1], outputRange: [0, 0, 1, 1] }),
                transform: [{ translateY: v.interpolate({ inputRange: [0, at, at + 0.4, 1], outputRange: [8, 8, 0, 0] }) }] }}>
                <View style={{ position: "absolute", bottom: lo, height: hi - lo, width: 6, borderRadius: 3, overflow: "hidden", backgroundColor: i === last ? now : base }}>
                  {above && i !== last ? <View style={{ height: above, backgroundColor: hot }} /> : null}
                </View>
              </Animated.View>
            );
          })}
        </View>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        {xLabels.map((l, i) => <T key={i} v="small" muted style={{ fontSize: 11 }}>{l}</T>)}
      </View>
    </View>
  );
}

/** Thick track with a glowing fill that slides in (Run Transit). */
export function GlowProgress({ pct, color, replay }: { pct: number; color: string; replay: unknown }) {
  const { p, still } = useUi();
  const target = Math.max(0, Math.min(100, pct));
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (still) return v.setValue(target);
    v.setValue(0);
    const a = Animated.timing(v, { toValue: target, duration: 1100, easing: EASE, useNativeDriver: false });
    a.start();
    return () => a.stop();
  }, [target, replay, still]);
  return (
    <View style={{ height: 18, borderRadius: 9, backgroundColor: p.raised, borderWidth: 1, borderColor: p.line }}>
      <Animated.View style={{ width: v.interpolate({ inputRange: [0, 100], outputRange: ["0%", "100%"] }), minWidth: 18, height: "100%", borderRadius: 9, backgroundColor: color,
        shadowColor: color, shadowOpacity: 0.6, shadowRadius: 8, shadowOffset: { width: 0, height: 0 }, alignItems: "flex-end", justifyContent: "center", paddingRight: 5 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: "rgba(255,255,255,0.85)" }} />
      </Animated.View>
    </View>
  );
}

/** Time axis with a "now" line and labelled blocks at future moments (Run Window). */
export function Timeline({ from, to, marks, ticks, replay }: {
  from: number; to: number; ticks: Array<{ at: number; label: string }>; replay: unknown;
  marks: Array<{ key: string; at: number; label: string; color: string }>;
}) {
  const { p } = useUi();
  const v = useIntro(replay, 900);
  const [w, setW] = useState(0);
  const x = (t: number) => ((t - from) / Math.max(1, to - from)) * w;
  const BLOCK = 120;
  // Two lanes so nearby resets do not cover each other.
  const lanes: number[] = [];
  const placed = [...marks].sort((a, b) => a.at - b.at).map((m) => {
    const left = Math.min(Math.max(0, x(m.at) - 4), Math.max(0, w - BLOCK));
    let lane = lanes.findIndex((end) => end < left);
    if (lane === -1) lane = lanes.length < 2 ? lanes.length : 1;
    lanes[lane] = left + BLOCK + 4;
    return { ...m, left, lane };
  });
  return (
    <View onLayout={(e) => setW(e.nativeEvent.layout.width)} style={{ gap: 6 }}>
      <View style={{ height: 26 }}>
        {w ? ticks.map((t) => (
          <View key={t.at} style={{ position: "absolute", left: Math.min(w - 36, Math.max(0, x(t.at) - 18)), width: 36, alignItems: "center", gap: 4 }}>
            <T v="small" muted style={{ fontSize: 11 }}>{t.label}</T>
            <View style={{ width: 1, height: 5, backgroundColor: p.muted }} />
          </View>
        )) : null}
      </View>
      <View style={{ height: 66, borderRadius: 8, backgroundColor: p.surface }}>
        {Array.from({ length: 12 }, (_, i) => <View key={i} style={{ position: "absolute", left: `${(i / 12) * 100}%`, top: 26, width: 1, height: 14, backgroundColor: p.line }} />)}
        {w ? <View style={{ position: "absolute", left: x(Date.now()), top: -4, bottom: -4, width: 1.5, backgroundColor: p.ink }} /> : null}
        {w ? placed.map((m, i) => (
          <Animated.View key={m.key} style={{ position: "absolute", left: m.left, top: 6 + m.lane * 30, width: BLOCK, height: 24, borderRadius: 6, backgroundColor: m.color,
            flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8,
            opacity: v.interpolate({ inputRange: [0, Math.min(0.6, i * 0.12), Math.min(1, i * 0.12 + 0.4)], outputRange: [0, 0, 1], extrapolate: "clamp" }),
            transform: [{ translateX: v.interpolate({ inputRange: [0, 1], outputRange: [-12, 0] }) }] }}>
            <View style={{ width: 2, height: 12, borderRadius: 1, backgroundColor: "rgba(255,255,255,0.9)" }} />
            <T v="small" color="#ffffff" lines={1} style={{ flex: 1, fontWeight: "600" }}>{m.label}</T>
          </Animated.View>
        )) : null}
      </View>
    </View>
  );
}

// ---- KPI card with sparkline + delta (TavrixUI kpi-board) --------------------------------

/** Tiny bar sparkline; bars rise left to right on mount. */
export function Spark({ values, color, height = 34, replay }: { values: number[]; color: string; height?: number; replay: unknown }) {
  const v = useIntro(replay, 800);
  const max = Math.max(...values, 0) || 1;
  return (
    <View style={{ height, flexDirection: "row", alignItems: "flex-end", gap: 2, overflow: "hidden" }}>
      {values.map((x, i) => {
        const h = Math.max(2, (x / max) * height);
        const at = (i / values.length) * 0.5;
        return (
          <Animated.View key={i} style={{ flex: 1, height: h, borderTopLeftRadius: 2, borderTopRightRadius: 2, backgroundColor: color, opacity: x ? 0.75 : 0.18,
            transform: [{ translateY: v.interpolate({ inputRange: [0, at, at + 0.5, 1], outputRange: [h, h, 0, 0] }) }] }} />
        );
      })}
    </View>
  );
}

/** `▲ 12.4%` chip; `goodWhenUp` decides whether a rise is green or red. Hidden when there is nothing to compare. */
export function Delta({ now, prev, goodWhenUp = true }: { now: number | null; prev: number | null; goodWhenUp?: boolean }) {
  const { p } = useUi();
  if (now === null || prev === null || prev === 0) return <T v="small" muted>no earlier period</T>;
  const change = (now - prev) / Math.abs(prev);
  const flat = Math.abs(change) < 0.005;
  const good = flat ? null : (change > 0) === goodWhenUp;
  const fg = good === null ? p.muted : good ? p.ok : p.bad;
  const bg = good === null ? p.raised : good ? p.okBg : p.badBg;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3, height: 20, paddingHorizontal: 6, borderRadius: 5, backgroundColor: bg }}>
        <T v="small" color={fg} style={{ fontSize: 10 }}>{flat ? "●" : change > 0 ? "▲" : "▼"}</T>
        <T v="small" color={fg} style={{ fontWeight: "600" }}>{`${Math.abs(change * 100).toFixed(1)}%`}</T>
      </View>
      <T v="small" muted>vs. previous</T>
    </View>
  );
}

export function StatCard({ label, value, color, delta, spark, sparkColor, replay, from, to }: {
  label: string; value: string; color?: string; delta: ReactNode; spark: number[]; sparkColor: string; replay: unknown; from: string; to: string;
}) {
  const { p } = useUi();
  return (
    <View style={{ flex: 1, padding: 14, gap: 6, borderRadius: 12, borderWidth: 1, borderColor: p.line, backgroundColor: p.surface }}>
      <T muted lines={1}>{label}</T>
      <T v="value" color={color} lines={1}>{value}</T>
      {delta}
      <View style={{ marginTop: 6 }}><Spark values={spark} color={sparkColor} replay={replay} /></View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <T v="small" muted style={{ fontSize: 11 }}>{from}</T>
        <T v="small" muted style={{ fontSize: 11 }}>{to}</T>
      </View>
    </View>
  );
}

// ---- Ranked list with share bars (TavrixUI metrics-dashboard) ------------------------------

export function RankList({ title, unit, items, color, replay }: {
  title: string; unit: string; items: Array<{ key: string; label: string; value: number; display: string }>; color: string; replay: unknown;
}) {
  const { p } = useUi();
  const v = useIntro(replay, 900, false); // width cannot run on the native driver
  const max = Math.max(1, ...items.map((x) => x.value));
  return (
    <View style={{ flex: 1, borderRadius: 12, borderWidth: 1, borderColor: p.line, backgroundColor: p.surface, padding: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 8, height: 36 }}>
        <T style={{ fontWeight: "500", flex: 1 }}>{title}</T>
        <T v="small" muted style={{ fontSize: 10.5, letterSpacing: 0.6, fontWeight: "600" }}>{unit.toUpperCase()}</T>
      </View>
      {items.length === 0 ? <T muted style={{ padding: 8 }}>Nothing yet.</T> : null}
      <View style={{ gap: 3 }}>
        {items.map((x) => (
          <View key={x.key} style={{ height: 30, justifyContent: "center", paddingHorizontal: 8 }}>
            <Animated.View style={{ position: "absolute", left: 0, top: 0, bottom: 0, borderRadius: 6, backgroundColor: color, opacity: 0.16,
              width: v.interpolate({ inputRange: [0, 1], outputRange: ["0%", `${Math.max(4, (x.value / max) * 100)}%`] }) }} />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <T lines={1} style={{ flex: 1 }}>{x.label}</T>
              <T style={{ fontWeight: "500", fontVariant: ["tabular-nums"] }}>{x.display}</T>
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}
