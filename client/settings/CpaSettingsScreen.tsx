import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { cpaSettings, validateBaseUrl } from "../../shared/settings";
import { listCredentialsRpc, statusRpc, testSettingsRpc } from "../../shared/rpc";
import { Badge, Button, T, UiProvider } from "../components/ui";

/**
 * Lives inside Paseo's Settings → Plugins page, so it is built from Paseo's own settings
 * primitives and sits flush with the host's "Details" section below it.
 */
export function CpaSettingsScreen(props: PluginSurfaceProps) {
  return <UiProvider theme={props.theme} width={600}><SettingsBody /></UiProvider>;
}

type Note = { tone: "ok" | "bad"; text: string };

function SettingsBody() {
  const settings = useSettings(cpaSettings);
  const test = useRpc(testSettingsRpc);
  const status = useRpc(statusRpc);
  const listCreds = useRpc(listCredentialsRpc);
  const [accounts, setAccounts] = useState<number | null>(null);
  const ready = settings.status === "ready";
  const savedUrl = ready ? settings.values.baseUrl : "http://127.0.0.1:8317";
  const savedKey = ready ? settings.values.managementKey : "";
  const [url, setUrl] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);

  // What the saved settings reach right now; re-read after every save. No react-query here:
  // the settings page may not sit under the host's QueryClientProvider.
  const [d, setD] = useState<RpcOutput<typeof statusRpc> | null>(null);
  const [checking, setChecking] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!ready || !savedKey) return;
    let alive = true;
    setChecking(true);
    status({}).then((r) => alive && setD(r), () => alive && setD(null)).finally(() => alive && setChecking(false));
    // Counts every account the console lists, not only CPA's own credentials.
    listCreds({}).then((r) => alive && setAccounts(r.credentials.length), () => undefined);
    return () => { alive = false; };
  }, [ready, savedKey, savedUrl, round]);

  const current = url ?? savedUrl;
  const dirty = (url !== null && url.trim() !== savedUrl) || key.trim() !== "";

  async function check(): Promise<{ url: string; key: string } | null> {
    const v = validateBaseUrl(current);
    if (!v.ok) { setUrlError(v.error); return null; }
    setUrlError(null);
    const k = key.trim() || savedKey;
    if (!k) { setNote({ tone: "bad", text: "Enter the management key." }); return null; }
    const r = await test({ baseUrl: v.value, managementKey: k });
    if (!r.ok) { setNote({ tone: "bad", text: r.error ?? "Connection failed." }); return null; }
    return { url: v.value, key: k };
  }

  async function onTest() {
    setBusy("test"); setNote(null);
    try {
      const ok = await check();
      if (ok) setNote({ tone: "ok", text: `Reached CLIProxyAPI at ${ok.url.replace(/^https?:\/\//, "")}. Not saved yet.` });
    } finally { setBusy(null); }
  }

  async function onSave() {
    if (!(ready || settings.status === "invalid") || !settings.revision) { setNote({ tone: "bad", text: "Settings are still loading. Try again in a moment." }); return; }
    setBusy("save"); setNote(null);
    try {
      const ok = await check();
      if (!ok) return;
      if (!(await settings.save({ baseUrl: ok.url, managementKey: ok.key }, settings.revision))) {
        setNote({ tone: "bad", text: settings.saveError ?? "Save failed." });
        return;
      }
      setKey(""); setUrl(null);
      setNote({ tone: "ok", text: "Saved. The console reconnects on its own." });
      setRound((n) => n + 1);
    } finally { setBusy(null); }
  }

  if (settings.status === "loading") return <T muted>Loading…</T>;
  if (settings.status === "error") return <T color="#e5484d">{settings.error}</T>;

  const badge = !savedKey ? <Badge tone="warn" label="Not set up" />
    : checking && !d ? <Badge tone="muted" label="Checking…" />
    : d?.error ? <Badge tone="bad" label={d.error.kind === "unauthorized" ? "Key rejected" : "Unreachable"} />
    : d?.server ? <Badge tone="ok" label="Connected" />
    : <Badge tone="muted" label="Unknown" />;
  const host = current.replace(/^https?:\/\//, "").split("/")[0];

  return (
    <View style={{ gap: 24 }}>
      <SettingsSection title="Connection" trailing={badge}>
        <SettingsCard>
          <SettingsInput label="Base URL" hint="Where CLIProxyAPI listens. http:// only for 127.0.0.1 or localhost." error={urlError}
            initialValue={savedUrl} placeholder="http://127.0.0.1:8317" onChangeText={(t) => { setUrl(t); setUrlError(null); }} disabled={!!busy} />
          <SettingsInput label="Management key" secureTextEntry disabled={!!busy}
            hint={savedKey ? "Saved. Leave empty to keep it, or paste a new one." : "management.secret-key from the CLIProxyAPI config."}
            placeholder={savedKey ? "••••••••" : "Paste the key"} onChangeText={setKey} />
          <SettingsRow label="Status" hint={d?.error ? d.error.message : d?.server ? `${accounts ?? d.counts?.credentials ?? 0} accounts · ${d.counts?.providerKeys ?? 0} provider keys · usage ${d.server.usageStatisticsEnabled ? "on" : "off"}` : undefined}>
            {badge}
          </SettingsRow>
          <SettingsRow label={note ? (note.tone === "ok" ? "Done" : "Not saved") : "Apply"} hint={note?.text} error={note?.tone === "bad" ? note.text : null}>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button label={busy === "test" ? "Testing…" : "Test"} icon="Plug" disabled={!!busy} onPress={() => void onTest()} />
              <Button label={busy === "save" ? "Saving…" : "Save"} icon="Check" variant="primary" disabled={!!busy || (!dirty && !!savedKey)} onPress={() => void onSave()} />
            </View>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Security">
        <SettingsCard>
          <SettingsRow label="Key is sent to" hint="Only this origin; nothing else ever sees it.">
            <T style={{ fontWeight: "500" }}>{host}</T>
          </SettingsRow>
          <SettingsRow label="Redirects" hint="So the key cannot be forwarded to another host.">
            <T style={{ fontWeight: "500" }}>Never followed</T>
          </SettingsRow>
          <SettingsRow label="API">
            <T style={{ fontWeight: "500" }}>Management API v8</T>
          </SettingsRow>
          <SettingsRow label="Stored in" hint="The key stays on the Paseo daemon and is never shown again.">
            <T style={{ fontWeight: "500" }}>Paseo plugin settings</T>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
