import { useRpc } from "@getpaseo/plugin/client";
import { Modal, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import {
  PROVIDER_SECTIONS, addClientKeyRpc, checkProviderKeyRpc, deleteClientKeyRpc, deleteProviderKeyRpc, listClientKeysRpc, listProviderKeysRpc,
  revealClientKeyRpc, saveProviderKeyRpc, setProviderKeyDisabledRpc, type ProviderKey, type ProviderKeyInput,
} from "../../../shared/rpc";
import {
  Badge, Banner, Button, Card, Chip, Empty, FadeIn, Field, Ico, Input, LoadingCards, PageHead, ProviderTile, Segmented, SelectButton, Switch, T,
  providerLabel, r, useUi,
} from "../../components/ui";
import type { TabProps } from "../ConsoleScreen";

type Section = (typeof PROVIDER_SECTIONS)[number];
const CHECKABLE = new Set(["openai-compatibility", "codex", "claude"]);
const keyId = (k: ProviderKey) => `${k.section}:${k.index}`;
const DEFAULT_URL: Partial<Record<Section, string>> = {
  claude: "https://api.anthropic.com", codex: "https://api.openai.com/v1", gemini: "https://generativelanguage.googleapis.com", xai: "https://api.x.ai/v1",
};
type CheckResult = { ok: boolean; text: string };

export function KeysTab(_: TabProps) {
  const [view, setView] = useState<"providers" | "clients">("providers");
  return (
    <View style={{ gap: 12 }}>
      <PageHead title="API keys">
        <Segmented small items={[{ id: "providers", label: "Provider keys", icon: "Server" }, { id: "clients", label: "Client keys", icon: "KeyRound" }] as const} value={view} onChange={setView} />
      </PageHead>
      <T muted style={{ marginTop: -4 }}>
        {view === "providers" ? "Keys the proxy uses to call upstream providers (api-keys in the CLIProxyAPI config)." : "Keys your tools send to the proxy (access.api-keys). Any of them unlocks the proxy."}
      </T>
      {view === "providers" ? <ProviderKeys /> : <ClientKeys />}
    </View>
  );
}

// ---- Provider keys ------------------------------------------------------------------------

function ProviderKeys() {
  const { p } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const list = useRpc(listProviderKeysRpc);
  const setDisabled = useRpc(setProviderKeyDisabledRpc);
  const check = useRpc(checkProviderKeyRpc);
  const [section, setSection] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ProviderKey | null>(null);
  const [editing, setEditing] = useState<ProviderKey | "new" | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [checks, setChecks] = useState<Record<string, CheckResult | "pending">>({});
  const q = useQuery({ queryKey: ["cpa", "keys"], queryFn: () => list({}), refetchOnWindowFocus: false });

  const toggle = useMutation({
    mutationFn: async (k: ProviderKey) => {
      const r = await setDisabled({ section: k.section, index: k.index, name: k.name, disabled: !k.disabled });
      if (!r.ok) throw new Error(r.error?.message ?? "Update failed");
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["cpa"] }),
    onError: (e) => toast.error(String((e as Error).message)),
  });
  const runCheck = async (k: ProviderKey) => {
    setChecks((c) => ({ ...c, [keyId(k)]: "pending" }));
    const r = await check({ section: k.section, index: k.index, name: k.name }).catch((e: Error) => ({ ok: false, status: null, latencyMs: null, error: { message: e.message } }));
    setChecks((c) => ({ ...c, [keyId(k)]: { ok: r.ok, text: r.ok ? `OK · ${r.latencyMs}ms` : r.error?.message ?? `HTTP ${r.status}` } }));
  };

  const toolbar = (all: ProviderKey[]) => (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
      {all.length ? <Chip label="All" count={all.length} active={!section} onPress={() => setSection(null)} /> : null}
      {[...new Set(all.map((k) => k.section))].map((s) => (
        <Chip key={s} label={providerLabel(s)} count={all.filter((k) => k.section === s).length} active={section === s} onPress={() => setSection(section === s ? null : s)} />
      ))}
      <View style={{ flex: 1 }} />
      <Button icon="RefreshCw" accessibilityLabel="Refresh" spinning={q.isFetching} onPress={() => void q.refetch()} />
      <Button icon="Plus" label="Add provider" variant="primary" onPress={() => setEditing("new")} />
    </View>
  );
  const modals = (all: ProviderKey[]) => (
    <>
      <EditorModal target={editing} all={all} onClose={() => setEditing(null)} />
      <DeleteKeyModal k={deleting} onClose={() => setDeleting(null)} />
    </>
  );

  if (q.isPending) return <LoadingCards />;
  const loadError = q.error ? String((q.error as Error).message) : q.data?.error?.message;
  if (loadError) return <Banner title="Could not load provider keys" body={loadError} />;
  const all = q.data?.keys ?? [];
  if (all.length === 0) {
    return (
      <>
        <Card><Empty icon="Key" title="No provider keys yet" body="Add an Anthropic, OpenAI, Gemini or any OpenAI-compatible key so the proxy can call it."
          action={<Button icon="Plus" label="Add provider" variant="primary" onPress={() => setEditing("new")} />} /></Card>
        {modals(all)}
      </>
    );
  }
  const shown = section ? all.filter((k) => k.section === section) : all;
  const groups = [...new Set(shown.map((k) => k.section))];

  return (
    <>
      {toolbar(all)}
      {groups.map((s) => (
        <Card key={s}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, height: 48 }}>
            <ProviderTile provider={s} size={24} />
            <T v="title" style={{ flex: 1 }}>{providerLabel(s)}</T>
            <Badge tone="muted" dot={false} label={String(shown.filter((k) => k.section === s).length)} />
          </View>
          {shown.filter((k) => k.section === s).map((k, i) => {
            const c = checks[keyId(k)];
            const expanded = !!open[keyId(k)];
            return (
              <FadeIn key={keyId(k)} index={i} style={{ borderTopWidth: 1, borderTopColor: p.line }}>
                <Pressable onPress={() => setOpen((o) => ({ ...o, [keyId(k)]: !expanded }))} accessibilityRole="button" accessibilityLabel={`${expanded ? "Collapse" : "Expand"} ${k.name}`}
                  style={(st) => ({ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 12, backgroundColor: (st as { hovered?: boolean }).hovered ? p.hover : "transparent" })}>
                  <Ico name={expanded ? "ChevronDown" : "ChevronRight"} size={14} />
                  <View style={{ flex: 1, minWidth: 0, gap: 2, opacity: k.disabled ? 0.55 : 1 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <T style={{ fontWeight: "600" }} lines={1}>{k.name}</T>
                      {k.disabled ? <Badge tone="muted" label="Disabled" /> : null}
                      {k.prefix ? <Badge tone="plain" label={`${k.prefix}/`} /> : null}
                      {c && c !== "pending" ? <Badge tone={c.ok ? "ok" : "bad"} label={c.text} /> : null}
                    </View>
                    <T v="small" muted lines={1}>
                      {[k.baseUrl || "Default endpoint", `${k.keyCount} key${k.keyCount === 1 ? "" : "s"}`, k.modelCount ? `${k.modelCount} models` : "all models", k.priority !== null ? `priority ${k.priority}` : null].filter(Boolean).join(" · ")}
                    </T>
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    {CHECKABLE.has(k.section) ? <Button icon="HeartPulse" accessibilityLabel={`Check ${k.name}`} spinning={c === "pending"} disabled={c === "pending"} onPress={() => void runCheck(k)} /> : null}
                    <Button icon="Pencil" accessibilityLabel={`Edit ${k.name}`} onPress={() => setEditing(k)} />
                    {k.section === "openai-compatibility" || k.disabled ? <Switch value={!k.disabled} label={`Enable ${k.name}`} disabled={toggle.isPending} onChange={() => toggle.mutate(k)} /> : null}
                    <Button variant="ghost" icon="Trash2" accessibilityLabel={`Delete ${k.name}`} onPress={() => setDeleting(k)} />
                  </View>
                </Pressable>
                {expanded ? <KeyDetails k={k} /> : null}
              </FadeIn>
            );
          })}
        </Card>
      ))}
      {modals(all)}
    </>
  );
}

function KeyDetails({ k }: { k: ProviderKey }) {
  const { p } = useUi();
  const row = (label: string, body: ReactNode) => (
    <View style={{ flexDirection: "row", gap: 12, paddingVertical: 6 }}>
      <T muted style={{ width: 110 }}>{label}</T>
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", gap: 6 }}>{body}</View>
    </View>
  );
  const chip = (text: string, key?: string) => (
    <View key={key ?? text} style={{ paddingHorizontal: 8, height: 22, justifyContent: "center", borderRadius: r.sm, backgroundColor: p.raised }}><T v="mono" lines={1}>{text}</T></View>
  );
  return (
    <FadeIn style={{ marginHorizontal: 16, marginBottom: 12, padding: 12, borderRadius: r.lg, backgroundColor: p.canvas, borderWidth: 1, borderColor: p.line }}>
      {row("API keys", k.keys.map((x, i) => chip(`${x.mask}${x.weight ? ` ×${x.weight}` : ""}`, `k${i}`)))}
      {row("Models", k.models.length ? k.models.map((m, i) => chip(m.alias ? `${m.name} → ${m.alias}` : m.name, `m${i}`)) : <T muted>Provider defaults</T>)}
      {k.excludedModels.length ? row("Excluded", k.excludedModels.map((m) => chip(m))) : null}
      {row("Routing", <T>{[k.prefix ? `prefix ${k.prefix}/` : "no prefix", k.priority !== null ? `priority ${k.priority}` : "default priority", k.requestRetry !== null ? `retry ${k.requestRetry}` : null,
        k.disableCooling === null ? null : k.disableCooling ? "cooling off" : "cooling on"].filter(Boolean).join(" · ")}</T>)}
      {k.proxyUrl ? row("Proxy", chip(k.proxyUrl)) : null}
      {k.headers.length ? row("Headers", k.headers.map((h) => chip(`${h.name}: ${h.value}`, h.name))) : null}
    </FadeIn>
  );
}

// ---- Editor ---------------------------------------------------------------------------------

interface Draft {
  section: Section; name: string; baseUrl: string;
  keys: Array<{ keep?: number; mask?: string; apiKey: string; weight: string }>;
  models: Array<{ name: string; alias: string }>;
  headers: Array<{ name: string; value: string; keep?: boolean; mask?: string }>;
  priority: string; prefix: string; proxyUrl: string; requestRetry: string; cooling: "inherit" | "on" | "off"; excluded: string; disabled: boolean;
}

const toDraft = (k: ProviderKey | null): Draft => k ? {
  section: (PROVIDER_SECTIONS as readonly string[]).includes(k.section) ? (k.section as Section) : "openai-compatibility",
  name: k.name, baseUrl: k.baseUrl,
  keys: k.keys.map((x, i) => ({ keep: i, mask: x.mask, apiKey: "", weight: x.weight ? String(x.weight) : "" })),
  models: k.models.map((m) => ({ ...m })),
  headers: k.headers.map((h) => (h.secret ? { name: h.name, value: "", keep: true, mask: h.value } : { name: h.name, value: h.value })),
  priority: k.priority !== null ? String(k.priority) : "", prefix: k.prefix, proxyUrl: k.proxyUrl,
  requestRetry: k.requestRetry !== null ? String(k.requestRetry) : "",
  cooling: k.disableCooling === null ? "inherit" : k.disableCooling ? "off" : "on",
  excluded: k.excludedModels.join(", "), disabled: k.disabled,
} : { section: "openai-compatibility", name: "", baseUrl: "", keys: [{ apiKey: "", weight: "" }], models: [], headers: [], priority: "", prefix: "", proxyUrl: "", requestRetry: "", cooling: "inherit", excluded: "", disabled: false };

const int = (s: string) => (s.trim() === "" ? null : Number.isInteger(Number(s)) ? Number(s) : NaN);

function toInput(d: Draft, ref: ProviderKey | null): ProviderKeyInput | string {
  const priority = int(d.priority), retry = int(d.requestRetry);
  if (Number.isNaN(priority)) return "Priority must be a whole number.";
  if (Number.isNaN(retry)) return "Request retry must be a whole number.";
  const keys = d.keys.filter((k) => k.keep !== undefined || k.apiKey.trim());
  if (!keys.length) return "Add at least one API key.";
  for (const k of keys) {
    const w = int(k.weight);
    if (Number.isNaN(w) || (w !== null && (w < 1 || w > 1_000_000))) return "Key weight must be between 1 and 1,000,000.";
  }
  return {
    ref: ref ? { section: ref.section, index: ref.index, name: ref.name } : null,
    section: d.section, name: d.name.trim(), baseUrl: d.baseUrl.trim(),
    keys: keys.map((k) => ({ keep: k.keep, apiKey: k.apiKey.trim() || undefined, weight: int(k.weight) })),
    priority, prefix: d.prefix.trim(), proxyUrl: d.section === "openai-compatibility" ? "" : d.proxyUrl.trim(), requestRetry: retry,
    disableCooling: d.cooling === "inherit" ? null : d.cooling === "off",
    models: d.models.filter((m) => m.name.trim()).map((m) => ({ name: m.name.trim(), alias: m.alias.trim() })),
    excludedModels: d.section === "openai-compatibility" ? [] : d.excluded.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean),
    headers: d.headers.filter((h) => h.name.trim()).map((h) => (h.keep && !h.value ? { name: h.name.trim(), keep: true } : { name: h.name.trim(), value: h.value })),
    disabled: d.disabled,
  };
}

function EditorModal({ target, all, onClose }: { target: ProviderKey | "new" | null; all: ProviderKey[]; onClose: () => void }) {
  const open = target !== null;
  const ref = target && target !== "new" ? target : null;
  return (
    <Modal title={ref ? `Edit ${ref.name}` : "Add provider"} open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      {open ? <Editor key={ref ? keyId(ref) : "new"} refKey={ref} all={all} onClose={onClose} /> : null}
    </Modal>
  );
}

function Editor({ refKey, all, onClose }: { refKey: ProviderKey | null; all: ProviderKey[]; onClose: () => void }) {
  const { p, width } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const save = useRpc(saveProviderKeyRpc);
  const [d, setD] = useState<Draft>(() => toDraft(refKey));
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));
  const m = useMutation({
    mutationFn: async (input: ProviderKeyInput) => { const r = await save(input); if (!r.ok) throw new Error(r.error?.message ?? "Save failed"); },
    onSuccess: () => { toast.show(refKey ? "Provider updated." : "Provider added.", { variant: "success" }); void qc.invalidateQueries({ queryKey: ["cpa"] }); onClose(); },
    onError: (e) => setError(String((e as Error).message)),
  });
  const submit = () => {
    if (!d.name.trim()) return setError("Give this provider a name.");
    if (all.some((k) => k.section === d.section && k.name === d.name.trim() && !(refKey && keyId(k) === keyId(refKey)))) return setError(`Another ${providerLabel(d.section)} entry is already called “${d.name.trim()}”.`);
    const input = toInput(d, refKey);
    if (typeof input === "string") return setError(input);
    setError(null);
    m.mutate(input);
  };
  const two = width >= 560;
  const pair = (a: ReactNode, b: ReactNode) => <View style={{ flexDirection: two ? "row" : "column", gap: 12 }}><View style={{ flex: 1 }}>{a}</View><View style={{ flex: 1 }}>{b}</View></View>;
  const rowBtn = (label: string, onPress: () => void) => <View style={{ flexDirection: "row" }}><Button icon="Plus" label={label} variant="ghost" onPress={onPress} /></View>;
  const section = (title: string, children: ReactNode, hint?: string) => (
    <View style={{ gap: 10, paddingTop: 14, borderTopWidth: 1, borderTopColor: p.line }}>
      <View style={{ gap: 2 }}><T v="title">{title}</T>{hint ? <T v="small" muted>{hint}</T> : null}</View>
      {children}
    </View>
  );

  return (
    <Modal.Content contentContainerStyle={{ gap: 14 }}>
      {pair(
        <Field label="Provider"><SelectButton title="Provider" value={d.section} onChange={(v) => setD((x) => ({ ...x, section: v, disabled: v === "openai-compatibility" && x.disabled }))} options={PROVIDER_SECTIONS.map((s) => ({ value: s, label: providerLabel(s) }))} /></Field>,
        <Field label="Name" hint="Shown in the proxy and in request logs."><Input value={d.name} onChange={(v) => set("name", v)} placeholder="e.g. openrouter" /></Field>,
      )}
      <Field label="Base URL" hint={d.section === "openai-compatibility" ? "Required. The OpenAI-compatible endpoint, usually ending in /v1." : "Leave empty to use the provider's official endpoint."}>
        <Input value={d.baseUrl} onChange={(v) => set("baseUrl", v)} placeholder={DEFAULT_URL[d.section] ?? "https://api.example.com/v1"} mono />
      </Field>

      {section("API keys", (
        <>
          {d.keys.map((k, i) => (
            <View key={i} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <View style={{ flex: 1 }}>
                <Input value={k.apiKey} secure mono onChange={(v) => set("keys", d.keys.map((x, j) => (j === i ? { ...x, apiKey: v } : x)))}
                  placeholder={k.keep !== undefined ? `${k.mask} (unchanged; type to replace)` : "Paste the API key"} accessibilityLabel={`API key ${i + 1}`} />
              </View>
              <Input value={k.weight} numeric onChange={(v) => set("keys", d.keys.map((x, j) => (j === i ? { ...x, weight: v } : x)))} placeholder="weight" style={{ width: 80 }} accessibilityLabel={`Weight for key ${i + 1}`} />
              <Button variant="ghost" icon="X" accessibilityLabel={`Remove key ${i + 1}`} disabled={d.keys.length === 1} onPress={() => set("keys", d.keys.filter((_, j) => j !== i))} />
            </View>
          ))}
          {rowBtn("Add key", () => set("keys", [...d.keys, { apiKey: "", weight: "" }]))}
        </>
      ), "Several keys share this endpoint; weight sets each key's share of traffic (default 1).")}

      {section("Models", (
        <>
          {d.models.map((mm, i) => (
            <View key={i} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <View style={{ flex: 1 }}><Input value={mm.name} mono onChange={(v) => set("models", d.models.map((x, j) => (j === i ? { ...x, name: v } : x)))} placeholder="upstream model, e.g. moonshotai/kimi-k2" /></View>
              <Ico name="ArrowRight" size={14} />
              <View style={{ flex: 1 }}><Input value={mm.alias} mono onChange={(v) => set("models", d.models.map((x, j) => (j === i ? { ...x, alias: v } : x)))} placeholder="alias clients use (optional)" /></View>
              <Button variant="ghost" icon="X" accessibilityLabel={`Remove model ${i + 1}`} onPress={() => set("models", d.models.filter((_, j) => j !== i))} />
            </View>
          ))}
          {rowBtn("Add model", () => set("models", [...d.models, { name: "", alias: "" }]))}
          {d.section !== "openai-compatibility" ? (
            <Field label="Excluded models" hint="Comma-separated; wildcards allowed, e.g. gemini-2.5-*, *-preview">
              <Input value={d.excluded} onChange={(v) => set("excluded", v)} placeholder="none" mono />
            </Field>
          ) : null}
        </>
      ), "Empty means the provider's default model list. Repeat an alias to pool several upstream models behind it.")}

      {section("Routing", (
        <>
          {pair(
            <Field label="Priority" hint="Higher wins when several credentials match."><Input value={d.priority} numeric onChange={(v) => set("priority", v)} placeholder="0" /></Field>,
            <Field label="Prefix" hint="Optional: clients call “prefix/model” to force this entry."><Input value={d.prefix} onChange={(v) => set("prefix", v)} placeholder="none" mono /></Field>,
          )}
          {pair(
            d.section !== "openai-compatibility"
              ? <Field label="Proxy URL" hint="socks5://, http(s)://, or “direct”. Empty uses the global proxy."><Input value={d.proxyUrl} onChange={(v) => set("proxyUrl", v)} placeholder="global default" mono /></Field>
              : <Field label="Proxy URL" hint="OpenAI-compatible entries set a proxy per key in the config file."><T muted>Per key only</T></Field>,
            <Field label="Request retry" hint="Extra rounds on failure; empty inherits."><Input value={d.requestRetry} numeric onChange={(v) => set("requestRetry", v)} placeholder="inherit" /></Field>,
          )}
          <Field label="Cooling after errors" hint="Pause this entry for a while after rate limits.">
            <Segmented small items={[{ id: "inherit", label: "Inherit" }, { id: "on", label: "On" }, { id: "off", label: "Off" }] as const} value={d.cooling} onChange={(v) => set("cooling", v)} />
          </Field>
        </>
      ))}

      {section("Headers", (
        <>
          {d.headers.map((h, i) => (
            <View key={i} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <View style={{ flex: 1 }}><Input value={h.name} mono onChange={(v) => set("headers", d.headers.map((x, j) => (j === i ? { ...x, name: v } : x)))} placeholder="X-Header-Name" /></View>
              <View style={{ flex: 1.4 }}><Input value={h.value} mono secure={!!h.keep} onChange={(v) => set("headers", d.headers.map((x, j) => (j === i ? { ...x, value: v } : x)))}
                placeholder={h.keep ? `${h.mask} (unchanged)` : "value, or $Client-Header to copy it"} /></View>
              <Button variant="ghost" icon="X" accessibilityLabel={`Remove header ${i + 1}`} onPress={() => set("headers", d.headers.filter((_, j) => j !== i))} />
            </View>
          ))}
          {rowBtn("Add header", () => set("headers", [...d.headers, { name: "", value: "" }]))}
        </>
      ), "Sent with every upstream request from this entry.")}

      {d.section === "openai-compatibility" ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingTop: 14, borderTopWidth: 1, borderTopColor: p.line }}>
          <Switch value={!d.disabled} label="Enabled" onChange={(v) => set("disabled", !v)} />
          <T style={{ flex: 1 }}>{d.disabled ? "Disabled — kept in the config, not used" : "Enabled"}</T>
        </View>
      ) : null}
      {error ? <Banner title="Not saved" body={error} /> : null}
      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Button label="Cancel" variant="ghost" onPress={onClose} />
        <Button label={m.isPending ? "Saving…" : refKey ? "Save changes" : "Add provider"} icon="Check" variant="primary" disabled={m.isPending} onPress={submit} />
      </View>
    </Modal.Content>
  );
}

function DeleteKeyModal({ k, onClose }: { k: ProviderKey | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const remove = useRpc(deleteProviderKeyRpc);
  const del = useMutation({
    mutationFn: async (key: ProviderKey) => {
      const r = await remove({ section: key.section, index: key.index, name: key.name });
      if (!r.ok) throw new Error(r.error?.message ?? "Delete failed");
    },
    onSuccess: () => { toast.show("Provider deleted.", { variant: "success" }); onClose(); },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["cpa"] }),
    onError: (e) => toast.error(String((e as Error).message)),
  });
  return (
    <Modal title="Delete provider" open={!!k} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Modal.Content>
        <T>Delete <T style={{ fontWeight: "600" }}>{k?.name ?? ""}</T> and its {k?.keyCount ?? 0} key{k?.keyCount === 1 ? "" : "s"}?</T>
        <T muted>The entry is removed from the CLIProxyAPI config. Requests stop routing through it right away.</T>
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Button label="Cancel" variant="ghost" onPress={onClose} />
          <Button label={del.isPending ? "Deleting…" : "Delete"} variant="danger" icon="Trash2" disabled={del.isPending} onPress={() => k && del.mutate(k)} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---- Client keys ----------------------------------------------------------------------------

function ClientKeys() {
  const { p } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const list = useRpc(listClientKeysRpc);
  const add = useRpc(addClientKeyRpc);
  const reveal = useRpc(revealClientKeyRpc);
  const remove = useRpc(deleteClientKeyRpc);
  const [adding, setAdding] = useState(false);
  const [custom, setCustom] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ index: number; mask: string } | null>(null);
  const q = useQuery({ queryKey: ["cpa", "access"], queryFn: () => list({}), refetchOnWindowFocus: false });
  const done = () => void qc.invalidateQueries({ queryKey: ["cpa"] });

  const addM = useMutation({
    mutationFn: async (value?: string) => { const r = await add({ value }); if (!r.ok) throw new Error(r.error?.message ?? "Could not add the key"); return r.key; },
    onSuccess: (key) => { setAdding(false); setCustom(""); if (key) setCreated(key); else toast.show("Client key added.", { variant: "success" }); done(); },
    onError: (e) => toast.error(String((e as Error).message)),
  });
  const delM = useMutation({
    mutationFn: async (ref: { index: number; mask: string }) => { const r = await remove(ref); if (!r.ok) throw new Error(r.error?.message ?? "Delete failed"); },
    onSuccess: () => { toast.show("Client key deleted.", { variant: "success" }); setDeleting(null); },
    onSettled: done,
    onError: (e) => toast.error(String((e as Error).message)),
  });
  const copy = async (ref: { index: number; mask: string }) => {
    const r = await reveal(ref);
    if (!r.key) return toast.error(r.error?.message ?? "Could not read the key.");
    copyText(r.key).then(() => toast.show("Client key copied.", { variant: "success" }), () => toast.error("Copy is not available here."));
  };

  if (q.isPending) return <LoadingCards count={1} />;
  if (q.error || q.data?.error) return <Banner title="Could not load client keys" body={q.data?.error?.message ?? String((q.error as Error)?.message)} />;
  const keys = q.data?.keys ?? [];

  return (
    <>
      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Button icon="PenLine" label="Add existing key" onPress={() => setAdding(true)} />
        <Button icon="Sparkles" label={addM.isPending ? "Generating…" : "Generate key"} variant="primary" disabled={addM.isPending} onPress={() => addM.mutate(undefined)} />
      </View>
      {keys.length === 0 ? (
        <Banner tone="warn" title="No client keys" body="Without one, CLIProxyAPI may accept requests from anything that can reach it. Generate a key and give it to your tools." />
      ) : (
        <Card>
          {keys.map((k, i) => (
            <FadeIn key={`${k.index}:${k.mask}`} index={i} style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 16, minHeight: 48, borderTopWidth: i ? 1 : 0, borderTopColor: p.line }}>
              <Ico name="KeyRound" />
              <T v="mono" style={{ flex: 1 }} lines={1}>{k.mask}</T>
              {i === 0 ? <Badge tone="muted" label="Shown in Connect" /> : null}
              <Button icon="Copy" label="Copy" onPress={() => void copy(k)} />
              <Button variant="ghost" icon="Trash2" accessibilityLabel={`Delete ${k.mask}`} onPress={() => setDeleting(k)} />
            </FadeIn>
          ))}
        </Card>
      )}

      <Modal title="Add a client key" open={adding} onOpenChange={setAdding}>
        <Modal.Content>
          <Field label="Key" hint="Any string your tools will send as the API key."><Input value={custom} onChange={setCustom} secure mono placeholder="sk-…" /></Field>
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Button label="Cancel" variant="ghost" onPress={() => setAdding(false)} />
            <Button label="Add" variant="primary" icon="Check" disabled={!custom.trim() || addM.isPending} onPress={() => addM.mutate(custom.trim())} />
          </View>
        </Modal.Content>
      </Modal>

      <Modal title="New client key" open={!!created} onOpenChange={(o) => { if (!o) setCreated(null); }}>
        <Modal.Content>
          <T>Copy it now and paste it into your tool as the API key. You can copy it again later from this list.</T>
          <View style={{ padding: 10, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.canvas }}><T v="mono" selectable>{created ?? ""}</T></View>
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Button label="Done" variant="ghost" onPress={() => setCreated(null)} />
            <Button label="Copy" icon="Copy" variant="primary" onPress={() => created && copyText(created).then(() => toast.show("Client key copied.", { variant: "success" }), () => toast.error("Copy is not available here."))} />
          </View>
        </Modal.Content>
      </Modal>

      <Modal title="Delete client key" open={!!deleting} onOpenChange={(o) => { if (!o) setDeleting(null); }}>
        <Modal.Content>
          <T>Delete <T v="mono">{deleting?.mask}</T>?</T>
          <T muted>Tools using this key get “unauthorized” right away.</T>
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Button label="Cancel" variant="ghost" onPress={() => setDeleting(null)} />
            <Button label={delM.isPending ? "Deleting…" : "Delete"} variant="danger" icon="Trash2" disabled={delM.isPending} onPress={() => deleting && delM.mutate(deleting)} />
          </View>
        </Modal.Content>
      </Modal>
    </>
  );
}
