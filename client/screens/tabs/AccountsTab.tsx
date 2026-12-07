import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View, type TextStyle } from "react-native";
import {
  OAUTH_PROVIDERS, credentialModelsRpc, deleteCredentialRpc, oauthCallbackRpc, oauthStartRpc, oauthStatusRpc, setCredentialDisabledRpc,
  type Credential, type OAuthProvider,
} from "../../../shared/rpc";
import { accountName, accountState, useCredentials, type AccountKind } from "../../data";
import {
  Badge, Banner, Bar, Button, Card, Chip, Empty, Grid, Ico, LoadingCards, PageHead, ProviderTile, SearchInput, SelectButton, Switch, T,
  fmt, pct, providerLabel, quotaTone, r, until, useUi,
} from "../../components/ui";
import { useUsage, type TabProps } from "../ConsoleScreen";

const STATUS_OPTIONS = [
  { value: "all", label: "All statuses" },
  { value: "available", label: "Available" },
  { value: "cooling", label: "Cooling down" },
  { value: "signin", label: "Sign-in needed" },
  { value: "paused", label: "Paused" },
] as const;

export function AccountsTab(_: TabProps) {
  const { width } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useCredentials();
  const usage = useUsage();
  const setDisabled = useRpc(setCredentialDisabledRpc);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<string>("all");
  const [statusF, setStatusF] = useState<(typeof STATUS_OPTIONS)[number]["value"]>("all");
  const [signIn, setSignIn] = useState<{ open: boolean; provider: OAuthProvider | null }>({ open: false, provider: null });
  const [deleting, setDeleting] = useState<Credential | null>(null);
  const [modelsOf, setModelsOf] = useState<Credential | null>(null);
  /** Bumped after a manual refresh lands; quota bars refill from empty so the re-read is visible.
   *  "*" is the page-level Refresh, other keys are single cards. */
  const [replay, setReplay] = useState<Record<string, number>>({});
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const refreshNow = async (key: string) => {
    setRefreshing(key);
    try { await qc.refetchQueries({ queryKey: ["cpa", "credentials"] }); }
    finally { setRefreshing(null); setReplay((r) => ({ ...r, [key]: (r[key] ?? 0) + 1 })); }
  };

  const toggle = useMutation({
    mutationFn: async (v: { name: string; disabled: boolean }) => { const r = await setDisabled(v); if (!r.ok) throw new Error(r.error?.message ?? "Failed"); },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["cpa"] }),
    onError: (e) => toast.error(String((e as Error).message)),
  });

  const tokensByAuth = useMemo(() => {
    const m = new Map<string, number>();
    for (const x of usage.records) if (x.authIndex) m.set(x.authIndex, (m.get(x.authIndex) ?? 0) + x.totalTokens);
    return m;
  }, [usage.records]);

  const head = (
    <PageHead title="Accounts" sub={q.data?.credentials.length ? `${q.data.credentials.length} accounts` : undefined}>
      <Button icon="RefreshCw" label={refreshing === "*" ? "Refreshing…" : "Refresh"} spinning={refreshing === "*"} disabled={!!refreshing} onPress={() => void refreshNow("*")} />
      <Button icon="Plus" label="Add account" variant="primary" onPress={() => setSignIn({ open: true, provider: null })} />
    </PageHead>
  );
  const modal = <SignInModal state={signIn} onClose={() => setSignIn({ open: false, provider: null })} />;

  if (q.isPending) return <View style={{ gap: 12 }}>{head}<LoadingCards count={4} /></View>;
  const loadError = q.error ? String((q.error as Error).message ?? q.error) : q.data?.error?.message;
  if (loadError) return <View style={{ gap: 12 }}>{head}<Banner title="Could not load accounts" body={loadError} /></View>;

  const all = q.data?.credentials ?? [];
  if (all.length === 0) {
    return (
      <View style={{ gap: 12 }}>
        <PageHead title="Accounts" />
        <Card><Empty icon="KeyRound" title="No accounts yet" body="Sign in with Claude, ChatGPT, Antigravity, Kimi, xAI or Mistral to start routing requests."
          action={<Button icon="Plus" label="Add account" variant="primary" onPress={() => setSignIn({ open: true, provider: null })} />} /></Card>
        {modal}
      </View>
    );
  }

  const providers = [...new Set(all.map((c) => c.provider))];
  const needle = query.trim().toLowerCase();
  const shown = all
    .filter((c) => provider === "all" || c.provider === provider)
    .filter((c) => statusF === "all" || accountState(c).kind === (statusF as AccountKind))
    .filter((c) => !needle || `${c.email} ${c.name} ${c.provider}`.toLowerCase().includes(needle))
    .sort((a, b) => Number(a.disabled) - Number(b.disabled) || a.priority - b.priority);

  return (
    <View style={{ gap: 12 }}>
      {head}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <SearchInput value={query} onChange={setQuery} placeholder="Search accounts or files" />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ gap: 4 }}>
          <Chip label="All" count={all.length} active={provider === "all"} onPress={() => setProvider("all")} />
          {providers.map((pv) => (
            <Chip key={pv} label={providerLabel(pv)} count={all.filter((c) => c.provider === pv).length} active={provider === pv} onPress={() => setProvider(pv)} />
          ))}
        </ScrollView>
        <SelectButton title="Status" value={statusF} options={STATUS_OPTIONS} onChange={setStatusF} />
      </View>

      {shown.length === 0 ? (
        <Card><Empty icon="SearchX" title="No matching accounts" body="Clear the search or pick another provider or status."
          action={<Button label="Clear filters" onPress={() => { setQuery(""); setProvider("all"); setStatusF("all"); }} />} /></Card>
      ) : (
        <Grid columns={width >= 900 ? 2 : 1}>
          {shown.map((c) => (
            <AccountCard key={c.id || c.name} c={c} tokens={tokensByAuth.get(c.authIndex)}
              busy={toggle.isPending && toggle.variables?.name === c.name}
              onToggle={(on) => toggle.mutate({ name: c.name, disabled: !on })}
              onDelete={() => setDeleting(c)}
              onModels={() => setModelsOf(c)}
              onSignIn={() => setSignIn({ open: true, provider: (OAUTH_PROVIDERS as readonly string[]).includes(c.provider) ? (c.provider as OAuthProvider) : null })}
              replay={(replay["*"] ?? 0) + (replay[c.name] ?? 0)} refreshing={refreshing === "*" || refreshing === c.name}
              onRefresh={() => void refreshNow(c.name)} />
          ))}
        </Grid>
      )}
      {modal}
      <DeleteModal cred={deleting} onClose={() => setDeleting(null)} />
      <ModelsModal cred={modelsOf} onClose={() => setModelsOf(null)} />
    </View>
  );
}

// ---- Card -------------------------------------------------------------------------------

function AccountCard({ c, tokens, busy, replay, refreshing, onToggle, onDelete, onModels, onSignIn, onRefresh }: {
  c: Credential; tokens?: number; busy: boolean; replay: number; refreshing: boolean;
  onToggle: (on: boolean) => void; onDelete: () => void; onModels: () => void; onSignIn: () => void; onRefresh: () => void;
}) {
  const { p, width } = useUi();
  const st = accountState(c);
  const dim = c.disabled ? 0.45 : 1;
  const requests = c.success + c.failed;
  const first = c.recent[0]?.time.split("-")[0];
  const last = c.recent[c.recent.length - 1]?.time.split("-")[1];
  const anyRecent = c.recent.some((b) => b.success + b.failed > 0);
  const sub = [providerLabel(c.provider), c.plan, c.email && c.name !== c.email ? c.name : ""].filter(Boolean).join(" · ");

  return (
    <Card style={{ paddingTop: 14, paddingHorizontal: 16, gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
        <View style={{ opacity: dim }}><ProviderTile provider={c.provider} /></View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <T v="title" lines={1}>{accountName(c)}</T>
          <T v="small" muted lines={1}>{sub}</T>
        </View>
        <Badge tone={st.tone} label={st.label} />
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 14, rowGap: 4 }}>
        <T v="small" muted><T v="small" style={{ fontWeight: "600" }}>{fmt(requests)}</T> requests</T>
        {tokens ? <T v="small" muted><T v="small" style={{ fontWeight: "600" }}>{fmt(tokens)}</T> tokens</T> : null}
        <T v="small" muted><T v="small" style={{ fontWeight: "600" }}>{pct(c.success, requests)}</T> success</T>
      </View>

      {c.recent.length > 0 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }} accessibilityLabel="Requests in the last 200 minutes, 10 minutes per bar">
          {c.recent.map((b, i) => (
            <View key={i} style={{ flex: 1, height: 6, borderRadius: 2, opacity: dim, backgroundColor: b.failed > 0 ? p.bad : b.success > 0 ? p.ok : p.track }} />
          ))}
          <T v="small" muted style={{ marginLeft: 6, fontSize: 11 }}>{anyRecent && first && last ? `${first}–${last}` : "no requests"}</T>
        </View>
      ) : null}

      <View style={{ borderTopWidth: 1, borderTopColor: p.line, paddingTop: 10, flexDirection: width < 420 ? "column" : "row", gap: width < 420 ? 10 : 16 }}>
        {c.requiresSignIn || c.status === "error" ? (
          <T v="small" color={p.bad} style={{ flex: 1 }}>{c.statusMessage || "Sign in again to restore this account."}</T>
        ) : c.quota.length ? (
          c.quota.map((w) => (
            <View key={w.label} style={{ flex: 1, gap: 6, opacity: c.disabled ? 0.7 : 1 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <T style={{ fontWeight: "500" }}>{w.label}</T>
                <T muted><T color={c.disabled ? undefined : (quotaTone(w.remaining) === "ok" ? p.ok : quotaTone(w.remaining) === "warn" ? p.warn : p.bad)} style={{ fontWeight: "600" }}>{w.remaining}%</T> left</T>
              </View>
              <Bar pct={w.remaining} tone={c.disabled ? "muted" : quotaTone(w.remaining)} replay={replay} />
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                {w.money ? <T v="small" muted><T v="small" style={{ fontWeight: "600" }}>{money(w.money.used, w.money.currency)}</T> / {money(w.money.total, w.money.currency)}</T> : <View />}
                <T v="small" muted style={{ textAlign: "right" }}>{w.resetsAt ? `Resets ${until(w.resetsAt)}` : "Window reset"}</T>
              </View>
            </View>
          ))
        ) : (
          <T v="small" muted>{c.statusMessage || (c.provider === "claude" || c.provider === "codex" ? "Quota appears after the next request through this account." : "Quota is not available for this provider.")}</T>
        )}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, borderTopWidth: 1, borderTopColor: p.line, marginHorizontal: -8, paddingHorizontal: 8, paddingTop: 8, paddingBottom: 10 }}>
        <Button variant="ghost" icon="RefreshCw" accessibilityLabel="Refresh account" spinning={refreshing} disabled={refreshing} onPress={onRefresh} />
        <Button variant="ghost" icon="List" label="Models" onPress={onModels} />
        {!c.runtimeOnly ? <Button variant="ghost" icon="Trash2" label="Delete" onPress={onDelete} /> : null}
        <View style={{ flex: 1 }} />
        {c.requiresSignIn || c.status === "error" ? (
          <Button icon="LogIn" label="Sign in" onPress={onSignIn} />
        ) : (
          <Switch label={`Use ${accountName(c)}`} value={!c.disabled} disabled={busy || c.runtimeOnly} onChange={onToggle} />
        )}
      </View>
    </Card>
  );
}

function money(amount: number, currency: string): string {
  try { return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount); }
  catch { return `${amount.toFixed(2)} ${currency}`; }
}

// ---- Modals -------------------------------------------------------------------------------

function DeleteModal({ cred, onClose }: { cred: Credential | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const remove = useRpc(deleteCredentialRpc);
  const del = useMutation({
    mutationFn: async (name: string) => { const r = await remove({ name }); if (!r.ok) throw new Error(r.error?.message ?? "Delete failed"); },
    onSuccess: () => { toast.show("Account deleted.", { variant: "success" }); onClose(); },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["cpa"] }),
    onError: (e) => toast.error(String((e as Error).message)),
  });
  return (
    <Modal title="Delete account" open={!!cred} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Modal.Content>
        <T>Delete <T style={{ fontWeight: "600" }}>{cred ? accountName(cred) : ""}</T>?</T>
        <T muted>The credential file is removed from CLIProxyAPI. You can sign in again later.</T>
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Button label="Cancel" variant="ghost" onPress={onClose} />
          <Button label={del.isPending ? "Deleting…" : "Delete"} variant="primary" icon="Trash2" disabled={del.isPending} onPress={() => cred && del.mutate(cred.name)} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function ModelsModal({ cred, onClose }: { cred: Credential | null; onClose: () => void }) {
  const { p } = useUi();
  const list = useRpc(credentialModelsRpc);
  const q = useQuery({ queryKey: ["cpa", "credential-models", cred?.name], queryFn: () => list({ name: cred!.name }), enabled: !!cred, staleTime: 60_000 });
  return (
    <Modal title={cred ? `Models · ${accountName(cred)}` : "Models"} open={!!cred} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Modal.Content contentContainerStyle={{ padding: 12, gap: 0 }}>
        {q.isPending ? <T muted style={{ padding: 8 }}>Loading models…</T>
          : q.data?.error ? <Banner title="Could not load models" body={q.data.error.message} />
          : q.data?.models.length === 0 ? <T muted style={{ padding: 8 }}>This account exposes no models.</T>
          : q.data?.models.map((m, i) => (
            <View key={m.id} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 4, borderTopWidth: i ? 1 : 0, borderTopColor: p.line }}>
              <T v="mono" lines={1} style={{ flex: 1 }} selectable>{m.id}</T>
              {m.name !== m.id ? <T v="small" muted lines={1}>{m.name}</T> : null}
            </View>
          ))}
      </Modal.Content>
    </Modal>
  );
}

const PROVIDER_HINT: Record<OAuthProvider, string> = {
  claude: "Anthropic account (Pro / Max)",
  codex: "OpenAI account (Plus / Pro)",
  antigravity: "Google account",
  kimi: "Moonshot account",
  xai: "X / Grok account",
  mistral: "Mistral Pro or higher · bills the Vibe Code allowance",
};
const DONE = new Set(["ok", "success", "completed", "ready", "authorized"]);
type Phase = "pick" | "waiting" | "paste" | "done" | "error";

/** Pick a provider, open its sign-in page, poll until CPA has the account; paste fallback. */
function SignInModal({ state, onClose }: { state: { open: boolean; provider: OAuthProvider | null }; onClose: () => void }) {
  const { p } = useUi();
  const qc = useQueryClient();
  const creds = useCredentials();
  const start = useRpc(oauthStartRpc);
  const status = useRpc(oauthStatusRpc);
  const callback = useRpc(oauthCallbackRpc);
  const [phase, setPhase] = useState<Phase>("pick");
  const [provider, setProvider] = useState<OAuthProvider>("claude");
  const [message, setMessage] = useState("");
  const [pasted, setPasted] = useState("");
  /** The provider's sign-in page, kept so it can be copied into another browser or profile. */
  const [url, setUrl] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const stop = () => { if (timer.current) clearInterval(timer.current); timer.current = null; };
  useEffect(() => stop, []);

  /** CPA's id for this sign-in; status and the pasted callback must carry it. */
  const signInState = useRef<string | null>(null);

  /** Polls until CPA has saved the account. With a state, an error from status is final (denied, expired, exchange failed). */
  const poll = (pv: OAuthProvider, pasteOnTimeout: boolean) => {
    stop();
    let ticks = 0;
    timer.current = setInterval(async () => {
      ticks += 1;
      if (ticks > 60) {
        stop();
        if (pasteOnTimeout && pv !== "mistral") { setPhase("paste"); setMessage("No callback arrived within 5 minutes. Paste the redirect URL from the browser address bar."); }
        else { setPhase("error"); setMessage("No sign-in arrived within 5 minutes. Try again."); }
        return;
      }
      const res = await status({ provider: pv, state: signInState.current });
      if (res.error) { stop(); setPhase("error"); setMessage(res.error.message); return; }
      if (DONE.has(res.status.toLowerCase())) {
        stop(); setPhase("done"); setMessage(`${providerLabel(pv)} account connected.`);
        void qc.invalidateQueries({ queryKey: ["cpa"] });
      }
    }, 5000);
  };

  const begin = useMutation({
    mutationFn: async (pv: OAuthProvider) => {
      const res = await start({ provider: pv });
      if (res.error) throw new Error(res.error.message);
      if (!res.url) throw new Error("CLIProxyAPI returned no sign-in URL.");
      signInState.current = res.state;
      return res.url;
    },
    onMutate: (pv) => { setProvider(pv); setUrl(null); setPhase("waiting"); setMessage("Finish signing in in your browser. This window updates on its own."); },
    onSuccess: async (url, pv) => {
      setUrl(url);
      try { await openExternalUrl(url); } catch {
        // Mistral has no redirect to paste; its sign-in finishes on the daemon, so the link below is the way in.
        if (pv === "mistral") setMessage("Could not open a browser. Copy the link below and open it to sign in; this window updates on its own.");
        else { setPhase("paste"); setMessage("Could not open a browser. After signing in, paste the redirect URL below."); }
      }
      poll(pv, true);
    },
    onError: (e) => { setPhase("error"); setMessage(String((e as Error).message)); },
  });

  const submit = useMutation({
    mutationFn: async () => {
      const res = await callback({ provider, state: signInState.current, callbackUrl: pasted.trim() });
      if (res.error || !res.ok) throw new Error(res.error?.message ?? "Callback rejected.");
    },
    // CPA exchanges the code after accepting the callback; wait for status before saying "connected".
    onSuccess: () => { setPasted(""); setPhase("waiting"); setMessage("Callback received. Finishing sign-in…"); poll(provider, false); },
    onError: (e) => setMessage(String((e as Error).message)),
  });

  // Opening from a card's "Sign in" goes straight to that provider.
  useEffect(() => {
    if (!state.open) { stop(); setPhase("pick"); setMessage(""); setPasted(""); setUrl(null); return; }
    if (state.provider) begin.mutate(state.provider);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.open, state.provider]);

  const counts = new Map<string, number>();
  for (const c of creds.data?.credentials ?? []) counts.set(c.provider, (counts.get(c.provider) ?? 0) + 1);

  return (
    <Modal title="Add account" open={state.open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <Modal.Content contentContainerStyle={{ padding: 12, gap: 8 }}>
        {phase === "pick" && OAUTH_PROVIDERS.map((pv) => (
          <Pressable key={pv} accessibilityRole="button" onPress={() => begin.mutate(pv)}
            style={(s) => ({ flexDirection: "row", alignItems: "center", gap: 10, padding: 8, borderRadius: r.md, backgroundColor: (s as { hovered?: boolean }).hovered ? p.raised : "transparent" })}>
            <ProviderTile provider={pv} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <T style={{ fontWeight: "500" }}>{providerLabel(pv)}</T>
              <T v="small" muted>{PROVIDER_HINT[pv]}</T>
            </View>
            {counts.get(pv) ? <Badge tone="muted" dot={false} label={`${counts.get(pv)} account${counts.get(pv) === 1 ? "" : "s"}`} /> : null}
            <Ico name="ChevronRight" />
          </Pressable>
        ))}

        {phase === "waiting" && (
          <View style={{ gap: 8, padding: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <ProviderTile provider={provider} />
              <T v="title">Waiting for {providerLabel(provider)}…</T>
            </View>
            <T muted>{message}</T>
            {url ? <SignInLink url={url} /> : null}
            {provider !== "mistral" && <View style={{ flexDirection: "row", gap: 8 }}>
              <Button label="Paste the redirect URL instead" variant="ghost" onPress={() => { stop(); setPhase("paste"); setMessage("Paste the redirect URL from the browser address bar."); }} />
            </View>}
          </View>
        )}

        {phase === "paste" && (
          <View style={{ gap: 8, padding: 4 }}>
            {url ? <SignInLink url={url} /> : null}
            <T muted>{message}</T>
            <TextInput
              value={pasted}
              onChangeText={setPasted}
              placeholder="http://localhost:54545/callback?code=…&state=…"
              placeholderTextColor={p.muted}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!submit.isPending}
              style={{ color: p.ink, backgroundColor: p.surface, borderColor: p.line, borderWidth: 1, borderRadius: r.md, paddingHorizontal: 10, height: 32, fontSize: 13 } as TextStyle}
            />
            <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
              <Button label="Cancel" variant="ghost" onPress={onClose} />
              <Button label={submit.isPending ? "Submitting…" : "Submit"} variant="primary" disabled={!pasted.trim() || submit.isPending} onPress={() => submit.mutate()} />
            </View>
          </View>
        )}

        {(phase === "done" || phase === "error") && (
          <Empty icon={phase === "done" ? "CircleCheck" : "CircleAlert"} tone={phase === "error" ? "bad" : undefined}
            title={phase === "done" ? "Account connected" : "Sign-in failed"} body={message}
            action={<>
              <Button label="Add another" onPress={() => { setPhase("pick"); setMessage(""); }} />
              <Button label="Done" variant="primary" onPress={onClose} />
            </>} />
        )}
      </Modal.Content>
    </Modal>
  );
}

/** The sign-in URL, selectable, with Copy and Open: for another browser profile or when no browser opened. */
function SignInLink({ url }: { url: string }) {
  const { p } = useUi();
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const t = setTimeout(() => setCopied(false), 1500); return () => clearTimeout(t); }, [copied]);
  return (
    <View style={{ gap: 6 }}>
      <T v="label">Sign-in link</T>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 10, paddingRight: 4, minHeight: 36, borderRadius: r.md, borderWidth: 1, borderColor: p.line, backgroundColor: p.canvas }}>
        <T v="mono" muted lines={1} selectable style={{ flex: 1, minWidth: 0 }}>{url}</T>
        <Button icon={copied ? "Check" : "Copy"} label={copied ? "Copied" : "Copy link"}
          onPress={() => copyText(url).then(() => { setCopied(true); toast.show("Sign-in link copied.", { variant: "success" }); }, () => toast.error("Copy is not available here."))} />
        <Button icon="ExternalLink" accessibilityLabel="Open sign-in link" onPress={() => void openExternalUrl(url).catch(() => toast.error("Could not open a browser. Copy the link instead."))} />
      </View>
    </View>
  );
}
