import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, AppState, Animated, Easing, Platform, Pressable, Text, TextInput, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ProviderIcon, TextInput as HostTextInput } from "@getpaseo/plugin/client/ui";

/**
 * Shapes follow TavrixUI (small radii, hairline borders, 13px text, 24/500 numerals);
 * colours come only from the Paseo host theme, so the plugin follows the user's theme.
 */
export const r = { sm: 5, md: 7, lg: 10, xl: 12, pill: 999 } as const;

/** Any CSS colour Paseo may hand us (#rgb, #rrggbb, rgb(), rgba()) with a new alpha. */
export function alpha(color: string, a: number): string {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color.trim());
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    const [rr, gg, bb] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return `rgba(${rr}, ${gg}, ${bb}, ${a})`;
  }
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(color.trim());
  if (rgb) {
    const [rr, gg, bb] = rgb[1]!.split(",").map((p) => p.trim());
    return `rgba(${rr}, ${gg}, ${bb}, ${a})`;
  }
  return color;
}

export const palette = (t: PluginTheme) => {
  const c = t.colors;
  return {
    canvas: c.surface0,
    surface: c.surface1,
    raised: c.surface2,
    line: c.border,
    track: alpha(c.foreground, 0.12),
    hover: alpha(c.foreground, 0.04),
    ink: c.foreground,
    muted: c.foregroundMuted,
    accent: c.accent,
    accentInk: c.accentForeground,
    ok: c.statusSuccess,
    warn: c.statusWarning,
    bad: c.statusDanger,
    okBg: alpha(c.statusSuccess, 0.11),
    warnBg: alpha(c.statusWarning, 0.14),
    badBg: alpha(c.statusDanger, 0.08),
    accentBg: alpha(c.accent, 0.14),
  };
};
export type Palette = ReturnType<typeof palette>;
export type Tone = "ok" | "warn" | "bad" | "muted" | "accent";

// ---- Theme + width context (set once by ConsoleScreen) ----------------------------

interface UiContext {
  theme: PluginTheme;
  p: Palette;
  /** Width of the plugin pane, not the window. */
  width: number;
  /** OS "reduce motion" is on: every animation below jumps straight to its end state. */
  still: boolean;
  /** The app is in the foreground (web: the tab is visible). Loops and live clocks stop otherwise. */
  awake: boolean;
}
const Ctx = createContext<UiContext | null>(null);
export function UiProvider({ theme, width, children }: { theme: PluginTheme; width: number; children: ReactNode }) {
  const [still, setStill] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled().then((v) => alive && setStill(v), () => {});
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", setStill);
    return () => { alive = false; sub.remove(); };
  }, []);
  const [awake, setAwake] = useState(AppState.currentState !== "background" && AppState.currentState !== "inactive");
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setAwake(s === "active"));
    return () => sub.remove();
  }, []);
  return <Ctx.Provider value={{ theme, p: palette(theme), width, still, awake }}>{children}</Ctx.Provider>;
}

/** Current time that ticks every `ms` while the plugin is visible; frozen otherwise. */
export function useNow(ms: number) {
  const { awake } = useUi();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!awake) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [awake, ms]);
  return now;
}
export function useUi(): UiContext {
  const v = useContext(Ctx);
  if (!v) throw new Error("UiProvider missing");
  return v;
}

export const toneColor = (p: Palette, tone: Tone) =>
  ({ ok: [p.ok, p.okBg], warn: [p.warn, p.warnBg], bad: [p.bad, p.badBg], muted: [p.muted, p.surface], accent: [p.accent, p.accentBg] })[tone];

// ---- Motion (TavrixUI tokens: ease-out-quint, 160–480ms, small back-out for toggles) ----

export const EASE = Easing.bezier(0.22, 1, 0.36, 1);
const BACK = Easing.bezier(0.34, 1.56, 0.64, 1);
export const NATIVE = Platform.OS !== "web";
/** Smooth hover/press colour changes; only react-native-web understands CSS transitions. */
const HOVER_T = (Platform.OS === "web"
  ? { transitionProperty: "background-color, border-color, opacity, transform", transitionDuration: "160ms", transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)" }
  : {}) as ViewStyle;
const PRESS = (pressed: boolean, disabled?: boolean): ViewStyle => ({ transform: [{ scale: pressed && !disabled ? 0.97 : 1 }] });

/** Rises 6px and fades in on mount; `index` staggers siblings by 40ms (capped). */
export function FadeIn({ index = 0, children, style }: { index?: number; children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { still } = useUi();
  const v = useRef(new Animated.Value(still ? 1 : 0)).current;
  useEffect(() => {
    if (still) return v.setValue(1);
    const a = Animated.timing(v, { toValue: 1, duration: 320, delay: Math.min(index, 8) * 40, easing: EASE, useNativeDriver: NATIVE });
    a.start();
    return () => a.stop();
  }, []);
  return (
    <Animated.View style={[style, { opacity: v, transform: [{ translateY: v.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) }] }]}>
      {children}
    </Animated.View>
  );
}

function useLoop(duration: number, still: boolean) {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (still) return;
    const a = Animated.loop(Animated.sequence([
      Animated.timing(v, { toValue: 1, duration: duration / 2, easing: Easing.inOut(Easing.ease), useNativeDriver: NATIVE }),
      Animated.timing(v, { toValue: 0, duration: duration / 2, easing: Easing.inOut(Easing.ease), useNativeDriver: NATIVE }),
    ]));
    a.start();
    return () => a.stop();
  }, [still]);
  return v;
}

/** Status dot that breathes while something is live. */
export function PulseDot({ color, size = 6, live = true }: { color: string; size?: number; live?: boolean }) {
  const { still, awake } = useUi();
  const v = useLoop(2000, still || !live || !awake);
  return <Animated.View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color, opacity: v.interpolate({ inputRange: [0, 1], outputRange: [1, 0.35] }) }} />;
}

// ---- Text ------------------------------------------------------------------------

type TextVariant = "body" | "small" | "label" | "title" | "h2" | "value" | "mono";
const TEXT: Record<TextVariant, TextStyle> = {
  body: { fontSize: 13, lineHeight: 20 },
  small: { fontSize: 12, lineHeight: 16 },
  label: { fontSize: 12, lineHeight: 16, fontWeight: "500" },
  title: { fontSize: 14, lineHeight: 20, fontWeight: "600" },
  h2: { fontSize: 16, lineHeight: 24, fontWeight: "600", letterSpacing: -0.16 },
  value: { fontSize: 24, lineHeight: 32, fontWeight: "500", letterSpacing: -0.24, fontVariant: ["tabular-nums"] },
  mono: { fontSize: 12, lineHeight: 18, fontFamily: "Menlo" },
};
export function T({ v = "body", muted, color, lines, style, children, selectable }: {
  v?: TextVariant; muted?: boolean; color?: string; lines?: number; style?: StyleProp<TextStyle>; children: ReactNode; selectable?: boolean;
}) {
  const { p } = useUi();
  return (
    <Text selectable={selectable} numberOfLines={lines} style={[TEXT[v], { color: color ?? (muted ? p.muted : p.ink) }, style]}>
      {children}
    </Text>
  );
}

// ---- Icons -------------------------------------------------------------------------

export function Ico({ name, size = 16, color }: { name: string; size?: number; color?: string }) {
  const { p } = useUi();
  return <Icon name={name} size={size} color={color ?? p.muted} />;
}

const PROVIDER_META: Record<string, { label: string; icon?: string; native?: boolean }> = {
  claude: { label: "Claude", native: true },
  codex: { label: "ChatGPT · Codex", native: true },
  antigravity: { label: "Antigravity", icon: "Triangle" },
  "gemini-cli": { label: "Gemini CLI", icon: "Sparkle" },
  gemini: { label: "Gemini", icon: "Sparkle" },
  kimi: { label: "Kimi", icon: "Moon" },
  xai: { label: "xAI", icon: "Slash" },
  mistral: { label: "Mistral Vibe", icon: "Wind" },
  copilot: { label: "GitHub Copilot", icon: "Github" },
  "openai-compatibility": { label: "OpenAI-compatible", icon: "Hexagon" },
  vertex: { label: "Vertex AI", icon: "Cloud" },
  interactions: { label: "Gemini Interactions", icon: "Sparkles" },
  meta: { label: "Meta", icon: "Infinity" },
};
export const providerLabel = (id: string) => PROVIDER_META[id]?.label ?? id;

export function ProviderTile({ provider, size = 32 }: { provider: string; size?: 24 | 32 }) {
  const { p } = useUi();
  const meta = PROVIDER_META[provider];
  const glyph = size === 32 ? 16 : 14;
  return (
    <View style={{ width: size, height: size, borderRadius: size === 32 ? r.md : r.sm, backgroundColor: p.raised, alignItems: "center", justifyContent: "center" }}>
      {meta?.native ? <ProviderIcon provider={provider} size={glyph} color={p.ink} /> : <Icon name={meta?.icon ?? "KeyRound"} size={glyph} color={p.ink} />}
    </View>
  );
}

// ---- Layout ------------------------------------------------------------------------

export function Card({ children, style, pad = 0 }: { children: ReactNode; style?: StyleProp<ViewStyle>; pad?: number }) {
  const { p } = useUi();
  // flexGrow lets cards in one Grid row share the tallest card's height; it is inert in plain stacks.
  return <View style={[{ flexGrow: 1, backgroundColor: p.surface, borderRadius: r.lg, borderWidth: 1, borderColor: p.line, padding: pad }, style]}>{children}</View>;
}

export function CardHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 12, minHeight: 48 }}>
      <T v="title" lines={1} style={{ flexShrink: 1 }}>{title}</T>
      <View style={{ flex: 1 }} />
      {children}
    </View>
  );
}

export function PageHead({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, minHeight: 32 }}>
      <T v="h2">{title}</T>
      {sub ? <T muted lines={1} style={{ flexShrink: 1 }}>{sub}</T> : null}
      <View style={{ flex: 1 }} />
      {children}
    </View>
  );
}

// ---- Panel (TavrixUI agent-overview card: header strip + inset body) ----------------

/** Outer shell with an icon tile, a title and an optional "Open →"; the body sits in an `Inset`. */
export function Panel({ icon, iconColor, title, onOpen, right, children, style }: {
  icon: string; iconColor?: string; title: string; onOpen?: () => void; right?: ReactNode; children: ReactNode; style?: StyleProp<ViewStyle>;
}) {
  const { p } = useUi();
  return (
    <View style={[{ flex: 1, backgroundColor: p.surface, borderRadius: r.xl, borderWidth: 1, borderColor: p.line, padding: 3 }, style]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 9, paddingRight: 7, height: 44 }}>
        <View style={{ width: 26, height: 26, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.canvas, alignItems: "center", justifyContent: "center" }}>
          <Icon name={icon} size={14} color={iconColor ?? p.ink} />
        </View>
        <T style={{ fontWeight: "500", flex: 1 }} lines={1}>{title}</T>
        {right}
        {onOpen ? <OpenButton onPress={onOpen} label={`Open ${title}`} /> : null}
      </View>
      {children}
    </View>
  );
}

function OpenButton({ onPress, label }: { onPress: () => void; label: string }) {
  const { p } = useUi();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 4, height: 26, paddingHorizontal: 9, borderRadius: r.md, borderWidth: 1, borderColor: p.line,
        backgroundColor: (s as PressState).hovered ? p.raised : p.canvas, ...HOVER_T, ...PRESS(s.pressed) })}>
      <Text style={{ color: p.ink, fontSize: 12, fontWeight: "500" }}>Open</Text>
      <Icon name="ArrowRight" size={12} color={p.muted} />
    </Pressable>
  );
}

/** The recessed body of a Panel; `left` turns it into a summary | chart split (stacked when narrow). */
export function Inset({ left, children, split = true, style }: { left?: ReactNode; children?: ReactNode; split?: boolean; style?: StyleProp<ViewStyle> }) {
  const { p } = useUi();
  const row = !!left && split;
  return (
    <View style={[{ flex: 1, minHeight: 150, flexDirection: row ? "row" : "column", backgroundColor: p.canvas, borderRadius: r.lg, borderWidth: 1, borderColor: p.line, overflow: "hidden" }, style]}>
      {left ? (
        <View style={{ width: row ? "38%" : undefined, padding: 16, justifyContent: "center", gap: 6, borderRightWidth: row ? 1 : 0, borderBottomWidth: row || !children ? 0 : 1, borderColor: p.line }}>{left}</View>
      ) : null}
      {children ? <View style={{ flex: 1, minWidth: 0, padding: 16, justifyContent: "center" }}>{children}</View> : null}
    </View>
  );
}

/** `LABEL · value` chip; the value takes the accent (or `color`). */
export function Pill({ label, value, color }: { label: string; value: string; color?: string }) {
  const { p } = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 5, height: 22, paddingHorizontal: 8, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.surface }}>
      <Text style={{ color: p.ink, fontSize: 10.5, fontWeight: "600", letterSpacing: 0.6 }}>{label.toUpperCase()}</Text>
      <Text style={{ color: p.muted, fontSize: 10.5 }}>·</Text>
      <Text style={{ color: color ?? p.accent, fontSize: 10.5, fontWeight: "600", letterSpacing: 0.6 }}>{value.toUpperCase()}</Text>
    </View>
  );
}

/** Big number with a quiet unit: `1,786 calls`. */
export function BigStat({ value, unit, sub }: { value: string; unit?: string; sub?: string }) {
  const { p } = useUi();
  return (
    <View style={{ gap: 2 }}>
      <Text numberOfLines={1} style={{ color: p.ink, fontSize: 24, lineHeight: 30, fontWeight: "500", letterSpacing: -0.3, fontVariant: ["tabular-nums"] }}>
        {value}{unit ? <Text style={{ color: p.muted, fontSize: 15, fontWeight: "400", letterSpacing: 0 }}> {unit}</Text> : null}
      </Text>
      {sub ? <T muted lines={1}>{sub}</T> : null}
    </View>
  );
}

/** Value + share with a coloured rule on the left, as under TavrixUI's time split. */
export function RuleStat({ color, value, sub }: { color: string; value: string; sub: string }) {
  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", gap: 8 }}>
      <View style={{ width: 2, borderRadius: 1, backgroundColor: color }} />
      <View style={{ minWidth: 0 }}>
        <T style={{ fontSize: 14, fontWeight: "500" }} lines={1}>{value}</T>
        <T v="small" muted lines={1}>{sub}</T>
      </View>
    </View>
  );
}

export function Divider() {
  const { p } = useUi();
  return <View style={{ height: 1, backgroundColor: p.line }} />;
}

/** Equal-width columns that collapse when the pane is narrow. */
export function Grid({ columns, gap = 12, children }: { columns: number; gap?: number; children: ReactNode[] }) {
  const rows: ReactNode[][] = [];
  children.forEach((c, i) => {
    if (i % columns === 0) rows.push([]);
    rows[rows.length - 1]!.push(c);
  });
  return (
    <View style={{ gap }}>
      {rows.map((row, i) => (
        <View key={i} style={{ flexDirection: "row", gap }}>
          {row.map((c, j) => <FadeIn key={j} index={i * columns + j} style={{ flex: 1, minWidth: 0, flexDirection: "column" }}>{c}</FadeIn>)}
          {row.length < columns && Array.from({ length: columns - row.length }, (_, k) => <View key={`f${k}`} style={{ flex: 1 }} />)}
        </View>
      ))}
    </View>
  );
}

// ---- Controls ----------------------------------------------------------------------

type PressState = { pressed: boolean; hovered?: boolean };

export function Button({ label, icon, onPress, variant = "secondary", disabled, accessibilityLabel, spinning }: {
  label?: string; icon?: string; onPress: () => void; variant?: "primary" | "secondary" | "ghost" | "danger"; disabled?: boolean; accessibilityLabel?: string;
  /** Rotates the icon (e.g. RefreshCw while a refresh is in flight). */
  spinning?: boolean;
}) {
  const { p } = useUi();
  const fg = variant === "primary" ? p.accentInk : variant === "danger" ? p.bad : variant === "ghost" ? p.muted : p.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={(s) => {
        const { hovered, pressed } = s as PressState;
        const hot = !disabled && (hovered || pressed);
        return {
          flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, height: 28,
          minWidth: label ? undefined : 28, paddingHorizontal: label ? 10 : 0, borderRadius: r.md,
          borderWidth: variant === "secondary" ? 1 : 0, borderColor: p.line,
          backgroundColor: variant === "primary" ? p.accent : hot ? p.raised : variant === "secondary" ? p.surface : "transparent",
          opacity: disabled ? 0.5 : pressed && variant === "primary" ? 0.85 : 1,
          ...HOVER_T, ...PRESS(pressed, disabled),
        };
      }}
    >
      {icon ? <Spin on={!!spinning}><Icon name={icon} size={16} color={fg} /></Spin> : null}
      {label ? <Text numberOfLines={1} style={{ color: fg, fontSize: 13, fontWeight: "500" }}>{label}</Text> : null}
    </Pressable>
  );
}

export function Spin({ on, children }: { on: boolean; children: ReactNode }) {
  const { still, awake } = useUi();
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!on || still || !awake) return;
    v.setValue(0);
    const a = Animated.loop(Animated.timing(v, { toValue: 1, duration: 880, easing: Easing.linear, useNativeDriver: NATIVE }));
    a.start();
    return () => { a.stop(); v.setValue(0); };
  }, [on, still, awake]);
  return <Animated.View style={{ transform: [{ rotate: v.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }] }}>{children}</Animated.View>;
}

export function Switch({ value, onChange, disabled, label }: { value: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  const { p, still } = useUi();
  const v = useRef(new Animated.Value(value ? 1 : 0)).current;
  useEffect(() => {
    if (still) return v.setValue(value ? 1 : 0);
    const a = Animated.timing(v, { toValue: value ? 1 : 0, duration: 220, easing: BACK, useNativeDriver: false });
    a.start();
    return () => a.stop();
  }, [value, still]);
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      hitSlop={4}
      style={{ width: 32, height: 24, justifyContent: "center", opacity: disabled ? 0.5 : 1 }}
    >
      <Animated.View style={{ height: 18, borderRadius: 9, padding: 2, backgroundColor: v.interpolate({ inputRange: [0, 1], outputRange: [p.track, p.accent], extrapolate: "clamp" }) }}>
        <Animated.View style={{ width: 14, height: 14, borderRadius: 7, backgroundColor: value ? p.accentInk : "#ffffff", transform: [{ translateX: v.interpolate({ inputRange: [0, 1], outputRange: [0, 14] }) }] }} />
      </Animated.View>
    </Pressable>
  );
}

export function Badge({ tone = "muted", label, dot = true }: { tone?: Tone | "plain"; label: string; dot?: boolean }) {
  const { p } = useUi();
  const [fg, bg] = tone === "plain" ? [p.ink, p.raised] : toneColor(p, tone);
  const outlined = tone === "muted";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, height: 20, paddingHorizontal: 6, borderRadius: r.sm, backgroundColor: bg, borderWidth: outlined ? 1 : 0, borderColor: p.line, alignSelf: "flex-start" }}>
      {dot && tone !== "plain" ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: fg }} /> : null}
      <Text numberOfLines={1} style={{ color: fg, fontSize: 12, fontWeight: "500" }}>{label}</Text>
    </View>
  );
}

/** Fills from empty on mount, then glides to new values. Changing `replay` refills it from empty
 *  (e.g. after a manual refresh), so an unchanged value still visibly "re-reads". */
export function Bar({ pct, tone = "ok", height = 4, replay = 0, color }: { pct: number; tone?: Tone; height?: number; replay?: unknown; color?: string }) {
  const { p, still } = useUi();
  const fg = color ?? toneColor(p, tone)[0];
  const target = Math.max(0, Math.min(100, pct));
  const v = useRef(new Animated.Value(still ? target : 0)).current;
  const lastReplay = useRef(replay);
  useEffect(() => {
    if (still) return v.setValue(target);
    if (lastReplay.current !== replay) { lastReplay.current = replay; v.setValue(0); }
    const a = Animated.timing(v, { toValue: target, duration: 640, easing: EASE, useNativeDriver: false });
    a.start();
    return () => a.stop();
  }, [target, still, replay]);
  return (
    <View style={{ height, borderRadius: height / 2, backgroundColor: p.track, overflow: "hidden" }}>
      <Animated.View style={{ width: v.interpolate({ inputRange: [0, 100], outputRange: ["0%", "100%"] }), height: "100%", borderRadius: height / 2, backgroundColor: fg }} />
    </View>
  );
}

export interface SegItem<Id extends string> { id: Id; label: string; icon?: string; count?: number }
/** The selected pill slides between items (220ms) instead of jumping, like TavrixUI's segmented control. */
export function Segmented<Id extends string>({ items, value, onChange, small }: { items: readonly SegItem<Id>[]; value: Id; onChange: (id: Id) => void; small?: boolean }) {
  const { p, still } = useUi();
  // Only widths are measured: react-native-web reports onLayout on resize, not when an item is pushed
  // sideways (e.g. a neighbour's count badge loads), so x is derived from the widths before it.
  const GAP = 2;
  const [widths, setWidths] = useState<Record<string, number>>({});
  const index = items.findIndex((it) => it.id === value);
  const measured = items.every((it) => widths[it.id] !== undefined);
  const targetX = measured ? items.slice(0, index).reduce((s, it) => s + widths[it.id]! + GAP, 0) : 0;
  const targetW = measured ? widths[value] ?? 0 : 0;
  const ready = measured && index >= 0;
  const x = useRef(new Animated.Value(0)).current;
  const w = useRef(new Animated.Value(0)).current;
  const placed = useRef(false);
  useEffect(() => {
    if (!ready) return;
    if (!placed.current || still) {
      x.setValue(targetX); w.setValue(targetW); placed.current = true;
      return;
    }
    const a = Animated.parallel([
      Animated.timing(x, { toValue: targetX, duration: 220, easing: EASE, useNativeDriver: false }),
      Animated.timing(w, { toValue: targetW, duration: 220, easing: EASE, useNativeDriver: false }),
    ]);
    a.start();
    return () => a.stop();
  }, [ready, targetX, targetW, still]);
  return (
    <View style={{ padding: 2, borderRadius: 8, backgroundColor: p.surface, borderWidth: 1, borderColor: p.line, alignSelf: "flex-start" }}>
    <View style={{ flexDirection: "row", gap: GAP }}>
      {ready ? <Animated.View pointerEvents="none" style={{ position: "absolute", top: 0, bottom: 0, left: x, width: w, borderRadius: r.md, backgroundColor: p.raised }} /> : null}
      {items.map((it) => {
        const active = it.id === value;
        return (
          <Pressable
            key={it.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(it.id)}
            onLayout={(e) => { const lw = e.nativeEvent.layout.width; setWidths((m) => (m[it.id] === lw ? m : { ...m, [it.id]: lw })); }}
            style={(s) => ({
              flexDirection: "row", alignItems: "center", gap: 6, height: small ? 24 : 28, paddingHorizontal: small ? 8 : 10, borderRadius: r.md,
              backgroundColor: active ? (ready ? "transparent" : p.raised) : (s as PressState).hovered ? p.hover : "transparent",
              ...HOVER_T,
            })}
          >
            {it.icon ? <Icon name={it.icon} size={16} color={active ? p.ink : p.muted} /> : null}
            <Text numberOfLines={1} style={{ color: active ? p.ink : p.muted, fontSize: small ? 12 : 13, fontWeight: "500" }}>{it.label}</Text>
            {it.count !== undefined ? (
              <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, backgroundColor: p.track, alignItems: "center", justifyContent: "center" }}>
                <Text style={{ color: p.ink, fontSize: 11 }}>{it.count}</Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
    </View>
  );
}

export function Chip({ label, icon, count, active, onPress }: { label: string; icon?: string; count?: number; active: boolean; onPress: () => void }) {
  const { p } = useUi();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={(s) => ({
        flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: 10, borderRadius: r.md,
        borderWidth: 1, borderColor: active ? p.track : p.line,
        backgroundColor: active ? p.raised : (s as PressState).hovered ? p.hover : "transparent",
        ...HOVER_T, ...PRESS(s.pressed),
      })}
    >
      {icon ? <Icon name={icon} size={14} color={active ? p.ink : p.muted} /> : null}
      <Text numberOfLines={1} style={{ color: active ? p.ink : p.muted, fontSize: 13, fontWeight: active ? "500" : "400" }}>{label}</Text>
      {count !== undefined ? <Text style={{ color: active ? p.ink : p.muted, fontSize: 11 }}>{count}</Text> : null}
    </Pressable>
  );
}

export function SearchInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  const { p } = useUi();
  const [focus, setFocus] = useState(false);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, height: 32, paddingHorizontal: 10, borderRadius: r.md, borderWidth: 1, borderColor: focus ? p.accent : p.line, backgroundColor: p.surface, flexGrow: 1, width: 220, maxWidth: 360, minWidth: 0, ...HOVER_T }}>
      <Icon name="Search" size={16} color={p.muted} />
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={p.muted}
        autoCapitalize="none"
        autoCorrect={false}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        style={{ flex: 1, minWidth: 0, color: p.ink, fontSize: 13, paddingVertical: 0, outlineStyle: "none" } as unknown as TextStyle}
      />
    </View>
  );
}

// ---- Forms ---------------------------------------------------------------------------

export function Field({ label, hint, error, children, style }: { label: string; hint?: string; error?: string | null; children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const { p } = useUi();
  return (
    <View style={[{ gap: 6, minWidth: 0 }, style]}>
      <T v="label">{label}</T>
      {children}
      {error ? <T v="small" color={p.bad}>{error}</T> : hint ? <T v="small" muted>{hint}</T> : null}
    </View>
  );
}

/** Single-line input in the plugin's style; built on Paseo's TextInput so modals keep keyboard handling. */
export function Input({ value, onChange, placeholder, secure, mono, numeric, style, accessibilityLabel }: {
  value: string; onChange: (v: string) => void; placeholder?: string; secure?: boolean; mono?: boolean; numeric?: boolean; style?: StyleProp<ViewStyle>; accessibilityLabel?: string;
}) {
  const { p } = useUi();
  const [focus, setFocus] = useState(false);
  return (
    <View style={[{ height: 32, justifyContent: "center", paddingHorizontal: 10, borderRadius: r.md, borderWidth: 1, borderColor: focus ? p.accent : p.line, backgroundColor: p.surface, minWidth: 0, ...HOVER_T }, style]}>
      <HostTextInput
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={p.muted}
        secureTextEntry={secure}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType={numeric ? "number-pad" : "default"}
        accessibilityLabel={accessibilityLabel ?? placeholder}
        onFocus={() => setFocus(true)}
        onBlur={() => setFocus(false)}
        style={{ color: p.ink, fontSize: mono ? 12 : 13, fontFamily: mono ? "Menlo" : undefined, paddingVertical: 0, outlineStyle: "none" } as unknown as TextStyle}
      />
    </View>
  );
}

/** A select that opens Paseo's Modal; the platform has no dropdown primitive for plugins. */
export function SelectButton<V extends string>({ title, value, options, onChange }: { title: string; value: V; options: readonly { value: V; label: string }[]; onChange: (v: V) => void }) {
  const { p } = useUi();
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value)?.label ?? title;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}: ${current}`}
        onPress={() => setOpen(true)}
        style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 8, height: 32, paddingLeft: 10, paddingRight: 8, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: (s as PressState).hovered ? p.raised : p.surface, ...HOVER_T, ...PRESS(s.pressed) })}
      >
        <Text numberOfLines={1} style={{ color: p.ink, fontSize: 13, maxWidth: 200 }}>{current}</Text>
        <Icon name="ChevronDown" size={16} color={p.muted} />
      </Pressable>
      <Modal title={title} open={open} onOpenChange={setOpen}>
        <Modal.Content contentContainerStyle={{ padding: 8, gap: 2 }}>
          {options.map((o) => (
            <Pressable
              key={o.value}
              onPress={() => { onChange(o.value); setOpen(false); }}
              style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36, paddingHorizontal: 10, borderRadius: r.md, backgroundColor: o.value === value ? p.raised : (s as PressState).hovered ? p.hover : "transparent", ...HOVER_T })}
            >
              <Text numberOfLines={1} style={{ flex: 1, color: p.ink, fontSize: 13, fontWeight: o.value === value ? "500" : "400" }}>{o.label}</Text>
              {o.value === value ? <Icon name="Check" size={16} color={p.ink} /> : null}
            </Pressable>
          ))}
        </Modal.Content>
      </Modal>
    </>
  );
}

// ---- Data display ------------------------------------------------------------------

export interface KpiItem { label: string; value: string; hint?: string; icon?: string; bar?: ReactNode; valueColor?: string }
export function KpiStrip({ items }: { items: KpiItem[] }) {
  const { p, width } = useUi();
  const perRow = width < 640 ? 2 : items.length > 4 && width < 960 ? 3 : items.length;
  const rows: KpiItem[][] = [];
  items.forEach((it, i) => {
    if (i % perRow === 0) rows.push([]);
    rows[rows.length - 1]!.push(it);
  });
  return (
    <Card>
      {rows.map((row, ri) => (
        <View key={ri} style={{ flexDirection: "row", borderTopWidth: ri ? 1 : 0, borderTopColor: p.line }}>
          {row.map((it, i) => (
            <View key={it.label} style={{ flex: 1, minWidth: 0, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 16, gap: 4, borderLeftWidth: i ? 1 : 0, borderLeftColor: p.line }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {it.icon ? <Icon name={it.icon} size={14} color={p.muted} /> : null}
                <T muted lines={1}>{it.label}</T>
              </View>
              <T v="value" lines={1} color={it.valueColor}>{it.value}</T>
              {it.bar ? <View style={{ marginVertical: 2 }}>{it.bar}</View> : null}
              {it.hint ? <T v="small" muted lines={2}>{it.hint}</T> : null}
            </View>
          ))}
          {row.length < perRow && <View style={{ flex: perRow - row.length }} />}
        </View>
      ))}
    </Card>
  );
}

export function KV({ label, children, first }: { label: string; children: ReactNode; first?: boolean }) {
  const { p } = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, borderTopWidth: first ? 0 : 1, borderTopColor: p.line, minHeight: 40 }}>
      <T muted style={{ flex: 1 }}>{label}</T>
      {typeof children === "string" ? <T style={{ fontWeight: "500", textAlign: "right", flexShrink: 1 }} lines={1}>{children}</T> : children}
    </View>
  );
}

export function Empty({ icon, title, body, action, tone }: { icon: string; title: string; body?: string; action?: ReactNode; tone?: "bad" }) {
  const { p } = useUi();
  return (
    <FadeIn style={{ alignItems: "center", gap: 8, paddingVertical: 48, paddingHorizontal: 16 }}>
      <View style={{ width: 40, height: 40, borderRadius: r.lg, backgroundColor: tone === "bad" ? p.badBg : p.raised, alignItems: "center", justifyContent: "center" }}>
        <Icon name={icon} size={20} color={tone === "bad" ? p.bad : p.muted} />
      </View>
      <T v="title" style={{ marginTop: 4, textAlign: "center" }}>{title}</T>
      {body ? <T muted style={{ textAlign: "center", maxWidth: 400 }}>{body}</T> : null}
      {action ? <View style={{ marginTop: 4, flexDirection: "row", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>{action}</View> : null}
    </FadeIn>
  );
}

export function Banner({ tone = "bad", title, body, action }: { tone?: "bad" | "warn"; title: string; body?: string; action?: ReactNode }) {
  const { p } = useUi();
  const [fg, bg] = toneColor(p, tone);
  return (
    <View style={{ flexDirection: "row", gap: 10, padding: 12, borderRadius: r.lg, backgroundColor: bg, borderWidth: 1, borderColor: alpha(fg, 0.25) }}>
      <View style={{ paddingTop: 2 }}><Icon name="CircleAlert" size={16} color={fg} /></View>
      <View style={{ flex: 1, gap: 2 }}>
        <T style={{ fontWeight: "600" }}>{title}</T>
        {body ? <T muted>{body}</T> : null}
        {action ? <View style={{ marginTop: 6, flexDirection: "row", gap: 8 }}>{action}</View> : null}
      </View>
    </View>
  );
}

/** Placeholder that pulses (1.6s) so loading reads as "working", not "broken". */
export function Skeleton({ w, h }: { w: number | `${number}%`; h: number }) {
  const { p, still, awake } = useUi();
  const v = useLoop(1600, still || !awake);
  return <Animated.View style={{ width: w, height: h, borderRadius: 4, backgroundColor: p.raised, opacity: v.interpolate({ inputRange: [0, 1], outputRange: [1, 0.45] }) }} />;
}

export function LoadingCards({ count = 2 }: { count?: number }) {
  const { width } = useUi();
  return (
    <Grid columns={width >= 900 ? 2 : 1}>
      {Array.from({ length: count }, (_, i) => (
        <Card key={i} pad={16} style={{ gap: 10 }}>
          <View style={{ flexDirection: "row", gap: 10 }}>
            <Skeleton w={32} h={32} />
            <View style={{ flex: 1, gap: 6 }}><Skeleton w="60%" h={14} /><Skeleton w="40%" h={10} /></View>
          </View>
          <Skeleton w="100%" h={6} />
          <Skeleton w="100%" h={40} />
        </Card>
      ))}
    </Grid>
  );
}

// ---- Formatting ----------------------------------------------------------------------

export function fmt(n: number | undefined | null): string {
  if (n === undefined || n === null || Number.isNaN(n)) return "—";
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(0)}K`;
  if (abs >= 1000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export const pct = (n: number, d: number) => (d > 0 ? `${((n / d) * 100).toFixed(1).replace(/\.0$/, "")}%` : "—");

/** "in 4h 32m", "in 6d 20h", "in 12m". */
export function until(ms: number | null, now = Date.now()): string {
  if (ms === null) return "";
  const m = Math.max(0, Math.round((ms - now) / 60_000));
  if (m >= 1440) return `in ${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `in ${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return `in ${m}m`;
}

export const clock = (ms: number, seconds = false) => {
  const d = new Date(ms);
  const two = (v: number) => String(v).padStart(2, "0");
  return `${two(d.getHours())}:${two(d.getMinutes())}${seconds ? `:${two(d.getSeconds())}` : ""}`;
};

export const quotaTone = (remaining: number): Tone => (remaining < 15 ? "bad" : remaining < 40 ? "warn" : "ok");

export function errorText(e: { message: string } | null | undefined): string | null {
  return e ? e.message : null;
}
