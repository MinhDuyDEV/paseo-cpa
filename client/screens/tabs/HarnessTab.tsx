import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, PanResponder, Platform, Pressable, View, type ViewStyle } from "react-native";
import {
  PI_APIS, PI_THINKING, listClientKeysRpc, listModelsRpc, piApplyRpc, piStateRpc, type PiModel, type PiState,
} from "../../../shared/rpc";
import {
  Badge, Banner, Button, Card, CardHeader, Chip, Empty, FadeIn, Field, Ico, Input, LoadingCards, PageHead, SearchInput, SelectButton, Switch, T, alpha, fmt, r, useUi,
} from "../../components/ui";
import type { TabProps } from "../ConsoleScreen";

type Api = (typeof PI_APIS)[number];
type Thinking = (typeof PI_THINKING)[number];
const NEW = "__new";

const API_LABEL: Record<Api, string> = {
  "anthropic-messages": "Anthropic Messages",
  "openai-completions": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
};
/** CPA serves Anthropic's API at the root and OpenAI's under /v1. */
const urlFor = (cpaBase: string, api: Api) => (api === "anthropic-messages" ? cpaBase : `${cpaBase.replace(/\/$/, "")}/v1`);

const CTX_PRESETS = [128_000, 200_000, 400_000, 1_000_000];
const OUT_PRESETS = [16_384, 32_000, 64_000, 128_000];
const tokens = (n: number) => (n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));

/** "claude-sonnet-5-5" → "Claude Sonnet 5.5". */
function prettyName(id: string) {
  return id.split(/[-_]/).reduce<string[]>((out, w) => {
    const prev = out[out.length - 1];
    if (/^\d+$/.test(w) && prev && /\d$/.test(prev)) out[out.length - 1] = `${prev}.${w}`;
    else out.push(/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1));
    return out;
  }, []).join(" ");
}
const newModel = (id: string): PiModel => ({
  id, name: prettyName(id), contextWindow: 200_000, maxTokens: 32_000, reasoning: true, images: /claude|gpt|gemini/i.test(id),
});

// ---- Draft --------------------------------------------------------------------------

interface Draft {
  providerId: string;
  isNew: boolean;
  name: string;
  baseUrl: string;
  api: Api;
  /** "keep", "" (none chosen) or the index of a CPA client key. */
  key: string;
  models: PiModel[];
  /** null leaves pi's default where it is. */
  defaultModel: string | null;
  thinking: Thinking | null;
}

function draftFor(state: PiState, id: string, cpaBase: string): Draft {
  const thinking = (PI_THINKING as readonly string[]).includes(state.defaults.thinking ?? "") ? (state.defaults.thinking as Thinking) : null;
  const pv = state.providers.find((p) => p.id === id);
  if (pv) {
    return {
      providerId: id, isNew: false, name: pv.name, baseUrl: pv.baseUrl,
      api: (PI_APIS as readonly string[]).includes(pv.api) ? (pv.api as Api) : "anthropic-messages",
      key: pv.hasApiKey ? "keep" : "", models: pv.models,
      defaultModel: state.defaults.provider === id ? state.defaults.model : null, thinking,
    };
  }
  const taken = new Set(state.providers.map((p) => p.id));
  let fresh = "cliproxyapi";
  for (let i = 2; taken.has(fresh); i++) fresh = `cliproxyapi-${i}`;
  return { providerId: fresh, isNew: true, name: "CLIProxyAPI", baseUrl: cpaBase, api: "anthropic-messages", key: "", models: [], defaultModel: null, thinking };
}

function problems(d: Draft, state: PiState): string[] {
  const out: string[] = [];
  if (d.isNew && !/^[a-z0-9][a-z0-9._-]*$/i.test(d.providerId)) out.push("Provider ID: letters, digits, dot, dash or underscore.");
  if (d.isNew && state.providers.some((p) => p.id === d.providerId)) out.push(`pi already has a provider "${d.providerId}".`);
  if (!d.name.trim()) out.push("Give the provider a name.");
  try { new URL(d.baseUrl); } catch { out.push("Base URL is not a valid URL."); }
  if (!d.key) out.push("Pick the CLIProxyAPI client key pi should send.");
  for (const m of d.models) {
    if (!m.name.trim()) out.push(`${m.id}: name is empty.`);
    if (m.contextWindow <= 0 || m.maxTokens <= 0) out.push(`${m.id}: token limits must be above 0.`);
    else if (m.maxTokens > m.contextWindow) out.push(`${m.id}: max output is larger than the context window.`);
  }
  return out;
}

// ---- Drag and drop (catalog row → pi list) ---------------------------------------------

interface Dnd { start: (id: string, x: number, y: number) => void; move: (x: number, y: number) => void; end: (x: number, y: number) => void }

function useDragRow(id: string, dnd: Dnd, enabled: boolean) {
  const ref = useRef({ dnd, enabled });
  ref.current = { dnd, enabled };
  return useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => ref.current.enabled,
    onMoveShouldSetPanResponder: () => ref.current.enabled,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: (e) => ref.current.dnd.start(id, e.nativeEvent.pageX, e.nativeEvent.pageY),
    onPanResponderMove: (e) => ref.current.dnd.move(e.nativeEvent.pageX, e.nativeEvent.pageY),
    onPanResponderRelease: (e) => ref.current.dnd.end(e.nativeEvent.pageX, e.nativeEvent.pageY),
    onPanResponderTerminate: () => ref.current.dnd.end(-1, -1),
  })).current;
}

const NO_SELECT = (Platform.OS === "web" ? { userSelect: "none", cursor: "grab" } : {}) as ViewStyle;

// ---- Tab ---------------------------------------------------------------------------------

export function HarnessTab({ status, go, hostLabel }: TabProps) {
  const { p, width } = useUi();
  const toast = useToast();
  const qc = useQueryClient();
  const getState = useRpc(piStateRpc);
  const listModels = useRpc(listModelsRpc);
  const listKeys = useRpc(listClientKeysRpc);
  const apply = useRpc(piApplyRpc);
  const stateQ = useQuery({ queryKey: ["cpa", "harness", "pi"], queryFn: () => getState({}), refetchOnWindowFocus: false });
  const modelsQ = useQuery({ queryKey: ["cpa", "models"], queryFn: () => listModels({}), staleTime: 60_000, refetchOnWindowFocus: false });
  const keysQ = useQuery({ queryKey: ["cpa", "access"], queryFn: () => listKeys({}), refetchOnWindowFocus: false });
  const state = stateQ.data?.state ?? null;
  const cpaBase = status.baseUrl.replace(/\/$/, "");

  const [providerId, setProviderId] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ key: string; d: Draft } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [flash, setFlash] = useState<string | null>(null);

  // First provider that already talks to CPA, preferring pi's current default.
  const pickId = (s: PiState) => {
    const cpa = s.providers.filter((x) => x.pointsAtCpa);
    return cpa.find((x) => x.id === s.defaults.provider)?.id ?? cpa[0]?.id ?? NEW;
  };
  const chosen = state ? (providerId && (providerId === NEW || state.providers.some((x) => x.id === providerId)) ? providerId : pickId(state)) : null;
  // Edits belong to one file revision + provider; a re-read with the same content keeps them.
  const baseKey = `${state?.revision}|${chosen}`;
  const base = useMemo(() => (state && chosen ? draftFor(state, chosen, cpaBase) : null), [baseKey, cpaBase]);
  const draft = edit?.key === baseKey ? edit.d : base;
  const setDraft = (next: Draft | null | ((d: Draft | null) => Draft | null)) =>
    setEdit((e) => {
      const cur = e?.key === baseKey ? e.d : base;
      const d = typeof next === "function" ? next(cur) : next;
      return d ? { key: baseKey, d } : null;
    });

  const add = (id: string) => {
    setDraft((d) => (d && !d.models.some((m) => m.id === id) ? { ...d, models: [...d.models, newModel(id)] } : d));
    setFlash(id);
  };
  const patch = (id: string, next: Partial<PiModel>) => setDraft((d) => d && { ...d, models: d.models.map((m) => (m.id === id ? { ...m, ...next } : m)) });

  // Drag state lives in refs; only "dragging" and "over the drop zone" re-render.
  const rootRef = useRef<View>(null);
  const dropRef = useRef<View>(null);
  const geo = useRef({ rx: 0, ry: 0, dx: 0, dy: 0, dw: 0, dh: 0, id: "" });
  const ghost = useRef(new Animated.ValueXY()).current;
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const inside = (x: number, y: number) => { const g = geo.current; return x >= g.dx && x <= g.dx + g.dw && y >= g.dy && y <= g.dy + g.dh; };
  const dnd: Dnd = {
    start: (id, x, y) => {
      geo.current.id = id;
      rootRef.current?.measureInWindow((rx, ry) => { Object.assign(geo.current, { rx, ry }); ghost.setValue({ x: x - rx + 8, y: y - ry - 14 }); });
      dropRef.current?.measureInWindow((dx, dy, dw, dh) => Object.assign(geo.current, { dx, dy, dw, dh }));
      setDragging(id);
    },
    move: (x, y) => {
      ghost.setValue({ x: x - geo.current.rx + 8, y: y - geo.current.ry - 14 });
      const now = inside(x, y);
      setOver((o) => (o === now ? o : now));
    },
    end: (x, y) => {
      if (inside(x, y)) add(geo.current.id);
      setDragging(null);
      setOver(false);
    },
  };

  const applyM = useMutation({
    mutationFn: async (d: Draft) => {
      if (!state) throw new Error("pi's config is not loaded.");
      const key = d.key === "keep" ? { kind: "keep" as const } : (() => {
        const k = keysQ.data?.keys.find((x) => String(x.index) === d.key);
        if (!k) throw new Error("That client key no longer exists.");
        return { kind: "client" as const, index: k.index, mask: k.mask };
      })();
      const res = await apply({
        revision: state.revision,
        provider: { id: d.providerId, name: d.name.trim(), baseUrl: d.baseUrl.trim(), api: d.api, apiKey: key },
        models: d.models.map((m) => ({ ...m, name: m.name.trim() })),
        defaults: { model: d.defaultModel, thinking: d.thinking },
      });
      if (!res.ok) throw new Error(res.error ?? "Apply failed");
      return d.providerId;
    },
    onSuccess: (id) => {
      toast.show("Applied to pi. New pi sessions use it; run /reload in open ones.", { variant: "success" });
      setProviderId(id);
      void qc.invalidateQueries({ queryKey: ["cpa", "harness", "pi"] });
    },
    onError: (e) => toast.error((e as Error).message),
  });

  const dirty = !!draft && !!base && JSON.stringify(draft) !== JSON.stringify(base);
  const issues = draft && state ? problems(draft, state) : [];

  const head = (
    <PageHead title="Harness" sub={`Put CLIProxyAPI models into the coding agent on ${hostLabel}`}>
      {dirty ? <Badge tone="warn" label="Unsaved changes" /> : null}
      {dirty ? <Button variant="ghost" icon="Undo2" label="Revert" onPress={() => setDraft(base)} /> : null}
      <Button variant="primary" icon="Check" label={applyM.isPending ? "Applying…" : "Apply to pi"}
        disabled={!dirty || issues.length > 0 || applyM.isPending} onPress={() => draft && applyM.mutate(draft)} />
    </PageHead>
  );

  const picker = <HarnessPicker installed={state?.installed ?? null} dir={state?.agentDir} />;
  if (stateQ.isPending) return <View style={{ gap: 12 }}>{head}{picker}<LoadingCards count={2} /></View>;
  const loadError = stateQ.error ? (stateQ.error as Error).message : stateQ.data?.error;
  if (loadError || !state || !draft) {
    return <View style={{ gap: 12 }}>{head}{picker}<Banner title="Could not read pi's config" body={loadError ?? undefined}
      action={<Button icon="RefreshCw" label="Try again" onPress={() => void stateQ.refetch()} />} /></View>;
  }

  const catalog = modelsQ.data?.models ?? [];
  const inCatalog = new Set(catalog.map((m) => m.id));
  const added = new Set(draft.models.map((m) => m.id));
  const needle = query.trim().toLowerCase();
  const shown = catalog.filter((m) => !needle || `${m.id} ${m.ownedBy ?? ""}`.toLowerCase().includes(needle));
  const wide = width >= 860;
  const cpaProviders = state.providers.filter((x) => x.pointsAtCpa);
  const keyOptions = [
    ...(base?.key === "keep" ? [{ value: "keep", label: "Keep the key pi has now" }] : []),
    ...(keysQ.data?.keys ?? []).map((k) => ({ value: String(k.index), label: `Client key ${k.mask}` })),
  ];

  return (
    <View ref={rootRef} style={{ gap: 12 }}>
      {head}
      {picker}
      {!state.installed ? <Banner tone="warn" title="pi is not installed here" body={`No ${state.agentDir} folder. Apply creates it, but install pi to use these models.`} /> : null}

      <Card>
        <CardHeader title="Provider">
          <SelectButton title="pi provider" value={chosen ?? NEW}
            options={[...cpaProviders.map((x) => ({ value: x.id, label: `${x.name} · ${x.id}` })), { value: NEW, label: "New provider…" }]}
            onChange={(v) => setProviderId(v)} />
        </CardHeader>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, paddingHorizontal: 16, paddingBottom: 16 }}>
          {draft.isNew ? (
            <Field label="Provider ID" hint="pi's name for it, e.g. --model cliproxyapi/…" style={{ flexBasis: 200, flexGrow: 1 }}>
              <Input mono value={draft.providerId} onChange={(v) => setDraft({ ...draft, providerId: v.trim() })} />
            </Field>
          ) : null}
          <Field label="Display name" style={{ flexBasis: 200, flexGrow: 1 }}>
            <Input value={draft.name} onChange={(v) => setDraft({ ...draft, name: v })} />
          </Field>
          <Field label="API" hint="Claude models work best on Anthropic Messages" style={{ flexBasis: 200, flexGrow: 1 }}>
            <SelectButton title="API" value={draft.api} options={PI_APIS.map((a) => ({ value: a, label: API_LABEL[a] }))}
              onChange={(api) => setDraft({ ...draft, api, baseUrl: draft.baseUrl === urlFor(cpaBase, draft.api) ? urlFor(cpaBase, api) : draft.baseUrl })} />
          </Field>
          <Field label="Base URL" style={{ flexBasis: 240, flexGrow: 2 }}
            hint={draft.baseUrl !== urlFor(cpaBase, draft.api) ? `CLIProxyAPI serves this API at ${urlFor(cpaBase, draft.api)}` : undefined}>
            <Input mono value={draft.baseUrl} onChange={(v) => setDraft({ ...draft, baseUrl: v })} />
          </Field>
          <Field label="API key" style={{ flexBasis: 240, flexGrow: 1 }}
            hint={keyOptions.length === 0 ? "CLIProxyAPI has no client keys yet." : "A key from CLIProxyAPI's api-keys; written into models.json."}>
            {keyOptions.length ? (
              <SelectButton title="API key" value={draft.key || "none"} options={draft.key ? keyOptions : [{ value: "none", label: "Choose a key…" }, ...keyOptions]}
                onChange={(v) => setDraft({ ...draft, key: v === "none" ? "" : v })} />
            ) : <Button icon="Key" label="Add one in API keys" onPress={() => go("keys")} />}
          </Field>
        </View>
      </Card>

      <View style={{ flexDirection: wide ? "row" : "column", gap: 12, alignItems: wide ? "flex-start" : "stretch" }}>
        <Card style={{ flex: wide ? 2 : undefined, flexGrow: wide ? 2 : 1, minWidth: 0 }}>
          <CardHeader title="CLIProxyAPI models"><T v="small" muted>{`${catalog.length - [...added].filter((id) => inCatalog.has(id)).length} not in pi`}</T></CardHeader>
          <View style={{ flexDirection: "row", paddingHorizontal: 12, paddingBottom: 8 }}>
            <SearchInput value={query} onChange={setQuery} placeholder="Search models" />
          </View>
          {modelsQ.isPending ? <View style={{ padding: 12 }}><LoadingCards count={1} /></View> : shown.length === 0 ? (
            <Empty icon="Boxes" title={catalog.length ? "No match" : "No models in CLIProxyAPI"} />
          ) : (
            <View style={{ paddingHorizontal: 6, paddingBottom: 8 }}>
              <T v="small" muted style={{ paddingHorizontal: 6, paddingBottom: 4 }}>Drag a model into pi, or press +</T>
              {shown.map((m) => <CatalogRow key={m.id} id={m.id} owner={m.ownedBy} added={added.has(m.id)} dnd={dnd} onAdd={() => add(m.id)} />)}
            </View>
          )}
        </Card>

        <View ref={dropRef} collapsable={false} style={{ flex: wide ? 3 : undefined, flexGrow: wide ? 3 : 1, minWidth: 0 }}>
          <Card style={[
            dragging ? { borderStyle: "dashed", borderColor: p.accent } : null,
            over ? { backgroundColor: alpha(p.accent, 0.08) } : null,
          ]}>
            <CardHeader title={`In pi · ${draft.models.length}`}>
              <T v="small" muted>{over ? "Release to add" : `${draft.providerId}/…`}</T>
            </CardHeader>
            {draft.models.length === 0 ? (
              <Empty icon="MousePointerClick" title={dragging ? "Drop here" : "No models yet"} body="Drag models from the CLIProxyAPI list to add them to pi." />
            ) : (
              <View style={{ paddingHorizontal: 8, paddingBottom: 8, gap: 4 }}>
                {draft.models.map((m) => (
                  <PiModelRow key={m.id} m={m} open={open === m.id} flash={flash === m.id} missing={catalog.length > 0 && !inCatalog.has(m.id)}
                    isDefault={draft.defaultModel === m.id}
                    onToggle={() => setOpen(open === m.id ? null : m.id)}
                    onChange={(next) => patch(m.id, next)}
                    onDefault={() => setDraft({ ...draft, defaultModel: m.id })}
                    onRemove={() => setDraft({ ...draft, models: draft.models.filter((x) => x.id !== m.id), defaultModel: draft.defaultModel === m.id ? null : draft.defaultModel })} />
                ))}
              </View>
            )}
          </Card>
        </View>
      </View>

      <Card>
        <CardHeader title="Defaults" />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, paddingHorizontal: 16, paddingBottom: 16 }}>
          <Field label="Default model" style={{ flexBasis: 240, flexGrow: 1 }}
            hint={draft.defaultModel ? "pi starts new sessions on this model." : state.defaults.model ? `Unchanged: ${state.defaults.provider}/${state.defaults.model}` : "pi picks one itself."}>
            <SelectButton title="Default model" value={draft.defaultModel ?? ""}
              options={[{ value: "", label: "Leave as is" }, ...draft.models.map((m) => ({ value: m.id, label: m.name }))]}
              onChange={(v) => setDraft({ ...draft, defaultModel: v || null })} />
          </Field>
          <Field label="Default thinking level" style={{ flexBasis: 240, flexGrow: 1 }} hint="Applies to every pi session, not only this provider.">
            <SelectButton title="Default thinking level" value={draft.thinking ?? ""}
              options={[{ value: "", label: "pi default (medium)" }, ...PI_THINKING.map((t) => ({ value: t, label: t }))]}
              onChange={(v) => setDraft({ ...draft, thinking: (v || null) as Thinking | null })} />
          </Field>
        </View>
      </Card>

      {dirty && issues.length ? <Banner tone="warn" title="Fix before applying" body={issues.join("\n")} /> : null}
      <T v="small" muted>{`Apply writes ${state.agentDir}/models.json (and settings.json for defaults), keeping a .bak-paseo-cpa copy of each.`}</T>

      {dragging ? (
        <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, zIndex: 50, transform: ghost.getTranslateTransform(),
          flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: 10, borderRadius: r.md, backgroundColor: p.raised, borderWidth: 1, borderColor: p.accent,
          shadowColor: "#000", shadowOpacity: 0.25, shadowRadius: 12, shadowOffset: { width: 0, height: 6 } }}>
          <Ico name={over ? "CirclePlus" : "GripVertical"} size={14} color={over ? p.accent : p.muted} />
          <T v="mono">{dragging}</T>
        </Animated.View>
      ) : null}
    </View>
  );
}

// ---- Pieces ------------------------------------------------------------------------------

const HARNESSES = [
  { id: "pi", label: "pi", icon: "Pi", ready: true },
  { id: "claude-code", label: "Claude Code", icon: "Terminal", ready: false },
  { id: "codex", label: "Codex CLI", icon: "SquareTerminal", ready: false },
  { id: "opencode", label: "OpenCode", icon: "Code", ready: false },
] as const;

function HarnessPicker({ installed, dir }: { installed: boolean | null; dir?: string }) {
  const { p } = useUi();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {HARNESSES.map((h) => {
        const active = h.ready;
        return (
          <View key={h.id} accessibilityState={{ selected: active, disabled: !h.ready }}
            style={{ flexDirection: "row", alignItems: "center", gap: 10, minWidth: 180, flexGrow: 1, flexBasis: 180, paddingHorizontal: 12, paddingVertical: 10, borderRadius: r.lg,
              borderWidth: 1, borderColor: active ? p.accent : p.line, backgroundColor: active ? alpha(p.accent, 0.06) : p.surface, opacity: h.ready ? 1 : 0.55 }}>
            <View style={{ width: 28, height: 28, borderRadius: r.md, backgroundColor: p.raised, alignItems: "center", justifyContent: "center" }}>
              <Ico name={h.icon} size={15} color={active ? p.ink : p.muted} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <T v="label">{h.label}</T>
              <T v="small" muted lines={1}>{h.ready ? (installed === false ? "Not found" : dir ?? "…") : "Coming soon"}</T>
            </View>
            {active ? <Ico name="CircleCheck" size={16} color={p.accent} /> : null}
          </View>
        );
      })}
    </View>
  );
}

function CatalogRow({ id, owner, added, dnd, onAdd }: { id: string; owner?: string; added: boolean; dnd: Dnd; onAdd: () => void }) {
  const { p } = useUi();
  const pan = useDragRow(id, dnd, !added);
  const [hover, setHover] = useState(false);
  return (
    <View {...pan.panHandlers}
      {...({ onMouseEnter: () => setHover(true), onMouseLeave: () => setHover(false) } as object)}
      style={[{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36, paddingLeft: 6, paddingRight: 4, borderRadius: r.md, backgroundColor: hover && !added ? p.hover : "transparent" },
        added ? null : NO_SELECT]}>
      <Ico name={added ? "Check" : "GripVertical"} size={14} color={added ? p.ok : p.muted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <T v="mono" lines={1} color={added ? p.muted : p.ink}>{id}</T>
      </View>
      {owner ? <T v="small" muted lines={1}>{owner}</T> : null}
      {added ? <T v="small" muted>In pi</T> : <Button variant="ghost" icon="Plus" accessibilityLabel={`Add ${id} to pi`} onPress={onAdd} />}
    </View>
  );
}

function PiModelRow({ m, open, flash, missing, isDefault, onToggle, onChange, onDefault, onRemove }: {
  m: PiModel; open: boolean; flash: boolean; missing: boolean; isDefault: boolean;
  onToggle: () => void; onChange: (next: Partial<PiModel>) => void; onDefault: () => void; onRemove: () => void;
}) {
  const { p, still } = useUi();
  // A just-added row glows once so the drop is easy to follow.
  const glow = useRef(new Animated.Value(flash && !still ? 1 : 0)).current;
  useEffect(() => {
    if (!flash || still) return;
    glow.setValue(1);
    const a = Animated.timing(glow, { toValue: 0, duration: 1200, useNativeDriver: false });
    a.start();
    return () => a.stop();
  }, [flash, still]);
  const over = m.maxTokens > m.contextWindow;
  return (
    <FadeIn>
      <Animated.View style={{ borderRadius: r.md, borderWidth: 1, borderColor: open ? p.track : p.line,
        backgroundColor: glow.interpolate({ inputRange: [0, 1], outputRange: [p.canvas, alpha(p.accent, 0.18)] }) }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={onToggle}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44, paddingHorizontal: 10 }}>
          <Ico name={isDefault ? "Star" : "Box"} size={14} color={isDefault ? p.warn : p.muted} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <T v="label" lines={1}>{m.name}</T>
            <T v="small" muted lines={1}>{m.id}</T>
          </View>
          {missing ? <Badge tone="warn" label="Not in CPA" /> : null}
          <Badge tone="plain" dot={false} label={`${tokens(m.contextWindow)} ctx`} />
          <Badge tone={over ? "bad" : "plain"} dot={false} label={`${tokens(m.maxTokens)} out`} />
          <Ico name={open ? "ChevronUp" : "ChevronDown"} size={16} />
        </Pressable>
        {open ? (
          <View style={{ gap: 12, paddingHorizontal: 12, paddingBottom: 12, paddingTop: 4, borderTopWidth: 1, borderColor: p.line }}>
            <Field label="Display name" hint="Shown in pi's model picker">
              <Input value={m.name} onChange={(name) => onChange({ name })} />
            </Field>
            <TokenField label="Context window" hint="Tokens pi may fill before it compacts" value={m.contextWindow} presets={CTX_PRESETS} onChange={(contextWindow) => onChange({ contextWindow })} />
            <TokenField label="Max output" value={m.maxTokens} presets={OUT_PRESETS} onChange={(maxTokens) => onChange({ maxTokens })}
              error={over ? "Larger than the context window" : null} />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
              <Toggle label="Thinking" hint="pi offers thinking levels" value={m.reasoning} onChange={(reasoning) => onChange({ reasoning })} />
              <Toggle label="Images" hint="pi may send screenshots" value={m.images} onChange={(images) => onChange({ images })} />
            </View>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button icon="Star" label={isDefault ? "Default model" : "Make default"} disabled={isDefault} onPress={onDefault} />
              <View style={{ flex: 1 }} />
              <Button variant="danger" icon="Trash2" label="Remove from pi" onPress={onRemove} />
            </View>
          </View>
        ) : null}
      </Animated.View>
    </FadeIn>
  );
}

function TokenField({ label, hint, value, presets, onChange, error }: {
  label: string; hint?: string; value: number; presets: number[]; onChange: (n: number) => void; error?: string | null;
}) {
  return (
    <Field label={label} hint={hint} error={error}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <Input numeric mono value={value ? String(value) : ""} accessibilityLabel={label} style={{ width: 120 }}
          onChange={(v) => onChange(Number(v.replace(/\D/g, "")) || 0)} />
        <T v="small" muted style={{ minWidth: 44 }}>{value ? `≈ ${fmt(value)}` : ""}</T>
        {presets.map((n) => <Chip key={n} label={tokens(n)} active={value === n} onPress={() => onChange(n)} />)}
      </View>
    </Field>
  );
}

function Toggle({ label, hint, value, onChange }: { label: string; hint: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexBasis: 200, flexGrow: 1 }}>
      <Switch value={value} onChange={onChange} label={label} />
      <View><T v="label">{label}</T><T v="small" muted>{hint}</T></View>
    </View>
  );
}
