import { type PluginScreenProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { cpaUsageSubscription, listModelsRpc, saveUiStateRpc, statusRpc, uiStateRpc, USAGE_BUFFER_SIZE, type CpaError, type UsageRecord } from "../../shared/rpc";
import type { RpcOutput } from "@getpaseo/plugin";
import { useCredentials } from "../data";
import { Button, Empty, FadeIn, PulseDot, Segmented, UiProvider, palette, r, useUi } from "../components/ui";
import { AccountsTab } from "./tabs/AccountsTab";
import { HarnessTab } from "./tabs/HarnessTab";
import { HomeTab } from "./tabs/HomeTab";
import { KeysTab } from "./tabs/KeysTab";
import { LogsTab } from "./tabs/LogsTab";
import { ModelsTab } from "./tabs/ModelsTab";
import { UsageTab } from "./tabs/UsageTab";

export type Status = RpcOutput<typeof statusRpc>;
const TAB_IDS = ["home", "accounts", "usage", "models", "logs", "keys", "harness"] as const;
export type TabId = (typeof TAB_IDS)[number];
const isTabId = (v: unknown): v is TabId => (TAB_IDS as readonly unknown[]).includes(v);

export interface TabProps {
  status: Status;
  go: (tab: TabId) => void;
  /** The Paseo host this screen belongs to. Every host runs its own plugin, settings and CPA connection. */
  hostLabel: string;
}

// ---- Usage records shared by Home, Accounts and Usage -----------------------------

interface UsageState { records: UsageRecord[]; since: number | null; error: CpaError | null; live: boolean }
const UsageCtx = createContext<UsageState>({ records: [], since: null, error: null, live: false });
export const useUsage = () => useContext(UsageCtx);

function useUsageStream(): UsageState {
  const [state, setState] = useState<Omit<UsageState, "live">>({ records: [], since: null, error: null });
  const sub = useSubscription(cpaUsageSubscription, {}, (e) => {
    setState((prev) => ({
      since: e.since,
      error: e.error,
      records: e.reset ? e.records : e.records.length ? [...prev.records, ...e.records].slice(-USAGE_BUFFER_SIZE) : prev.records,
    }));
  });
  return { ...state, live: sub.status === "live" };
}

// ---- Screen ---------------------------------------------------------------------------

export function ConsoleScreen({ theme, host: paseoHost }: PluginScreenProps) {
  const p = palette(theme);
  const [width, setWidth] = useState(1024);
  const qc = useQueryClient();
  // The last tab is stored by the daemon; until it answers, no tab is shown so Home does not flash.
  const getUi = useRpc(uiStateRpc);
  const saveUi = useRpc(saveUiStateRpc);
  const uiQ = useQuery({ queryKey: ["cpa-ui"], queryFn: () => getUi({}), staleTime: Infinity, refetchOnWindowFocus: false, retry: false });
  const [picked, setPicked] = useState<TabId | null>(null);
  const tab: TabId | null = picked ?? (isTabId(uiQ.data?.tab) ? uiQ.data.tab : uiQ.isPending ? null : "home");
  const setTab = (t: TabId) => { setPicked(t); void saveUi({ tab: t }).catch(() => undefined); };
  const status = useRpc(statusRpc);
  const models = useRpc(listModelsRpc);
  const statusQ = useQuery({ queryKey: ["cpa", "status"], queryFn: () => status({}), staleTime: 15_000, refetchOnWindowFocus: false });
  const modelsQ = useQuery({ queryKey: ["cpa", "models"], queryFn: () => models({}), staleTime: 60_000, refetchOnWindowFocus: false, enabled: !!statusQ.data?.server });
  const usage = useUsageStream();
  // Same list the Accounts tab shows (CPA credentials plus plugin-managed ones such as Mistral Vibe).
  const creds = useCredentials();
  const d = statusQ.data;
  const narrow = width < 700;
  const pad = narrow ? 12 : 24;

  const tabs = [
    { id: "home", label: "Home", icon: "Gauge" },
    { id: "accounts", label: "Accounts", icon: "KeyRound", count: creds.data?.credentials.length ?? d?.counts?.credentials },
    { id: "usage", label: "Usage", icon: "Activity" },
    { id: "models", label: "Models", icon: "Boxes", count: modelsQ.data?.models.length || undefined },
    { id: "logs", label: "Logs", icon: "ScrollText" },
    { id: "keys", label: "API keys", icon: "Key", count: d?.counts?.providerKeys || undefined },
    { id: "harness", label: "Harness", icon: "Plug" },
  ] as const;

  const host = d?.baseUrl.replace(/^https?:\/\//, "") ?? "";
  const reachable = !!d?.server;

  let body: React.ReactNode;
  if (!d || !tab) {
    body = statusQ.isPending || !tab ? (
      <Empty icon="Loader" title="Connecting to CLIProxyAPI…" />
    ) : (
      <Empty icon="PlugZap" tone="bad" title="Status unavailable" body={statusQ.error instanceof Error ? statusQ.error.message : String(statusQ.error ?? "Unknown error")}
        action={<Button icon="RefreshCw" label="Try again" variant="primary" onPress={() => void statusQ.refetch()} />} />
    );
  } else if (!d.hasManagementKey) {
    body = <Empty icon="KeyRound" title="Add your management key" body="Open Settings → Plugins → CLIProxyAPI and paste management.secret-key from the CLIProxyAPI config." />;
  } else if (d.error) {
    body = (
      <Empty icon="PlugZap" tone="bad" title={d.error.kind === "unauthorized" ? "Management key rejected" : "Cannot reach CLIProxyAPI"}
        body={d.error.kind === "unauthorized" ? "CLIProxyAPI refused the key. Update it in Settings → Plugins → CLIProxyAPI." : `${d.error.message} For example: brew services start cliproxyapi`}
        action={<Button icon="RefreshCw" label="Try again" variant="primary" onPress={() => void qc.invalidateQueries({ queryKey: ["cpa"] })} />} />
    );
  } else {
    const props: TabProps = { status: d, go: setTab, hostLabel: paseoHost.label };
    body = (
      <FadeIn key={tab} style={{ gap: 12 }}>
        {tab === "home" && <HomeTab {...props} />}
        {tab === "accounts" && <AccountsTab {...props} />}
        {tab === "usage" && <UsageTab {...props} />}
        {tab === "models" && <ModelsTab {...props} />}
        {tab === "logs" && <LogsTab {...props} />}
        {tab === "keys" && <KeysTab {...props} />}
        {tab === "harness" && <HarnessTab {...props} />}
      </FadeIn>
    );
  }

  return (
    <UiProvider theme={theme} width={width}>
      <UsageCtx.Provider value={usage}>
        <View style={{ flex: 1, backgroundColor: p.canvas }} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
          {narrow ? (
            // Phones: status row on top, then a full-width tab strip that scrolls sideways.
            <View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: pad, paddingTop: 10, paddingBottom: 6 }}>
                <ConnectionPill paseoHost={paseoHost.label} host={host} reachable={reachable} narrow={narrow} />
                <View style={{ flex: 1 }} />
                <Button icon="RefreshCw" accessibilityLabel="Refresh" onPress={() => void qc.invalidateQueries({ queryKey: ["cpa"] })} />
              </View>
              {tab ? <TabStrip items={tabs} value={tab} onChange={setTab} /> : <View style={{ height: 41 }} />}
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: pad, paddingTop: 12, maxWidth: 1080, width: "100%", alignSelf: "center" }}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexShrink: 1 }}>
                {tab ? <Segmented items={tabs} value={tab} onChange={setTab} /> : null}
              </ScrollView>
              <View style={{ flex: 1 }} />
              <ConnectionPill paseoHost={paseoHost.label} host={host} reachable={reachable} narrow={narrow} />
              <Button icon="RefreshCw" accessibilityLabel="Refresh" onPress={() => void qc.invalidateQueries({ queryKey: ["cpa"] })} />
            </View>
          )}
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: pad, paddingTop: narrow ? 12 : 16, paddingBottom: 32, gap: 12, maxWidth: 1080, width: "100%", alignSelf: "center" }}>
            {body}
          </ScrollView>
        </View>
      </UsageCtx.Provider>
    </UiProvider>
  );
}

/** Underlined tabs for narrow panes; the selected tab is scrolled to the middle. */
function TabStrip({ items, value, onChange }: { items: readonly { id: TabId; label: string; icon: string; count?: number }[]; value: TabId; onChange: (id: TabId) => void }) {
  const { p } = useUi();
  const ref = useRef<ScrollView>(null);
  const spots = useRef<Partial<Record<TabId, { x: number; w: number }>>>({});
  const [viewW, setViewW] = useState(0);
  const center = (id: TabId, animated: boolean) => {
    const s = spots.current[id];
    if (s && viewW) ref.current?.scrollTo({ x: Math.max(0, s.x - (viewW - s.w) / 2), animated });
  };
  useEffect(() => center(value, true), [value, viewW]);
  return (
    <View style={{ borderBottomWidth: 1, borderColor: p.line }} onLayout={(e) => setViewW(e.nativeEvent.layout.width)}>
      <ScrollView ref={ref} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 6 }}>
        {items.map((it) => {
          const active = it.id === value;
          return (
            <Pressable key={it.id} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => onChange(it.id)}
              onLayout={(e) => { spots.current[it.id] = { x: e.nativeEvent.layout.x, w: e.nativeEvent.layout.width }; if (active) center(it.id, false); }}
              style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 40, paddingHorizontal: 10 }}>
              <Icon name={it.icon} size={15} color={active ? p.ink : p.muted} />
              <Text numberOfLines={1} style={{ color: active ? p.ink : p.muted, fontSize: 13, fontWeight: active ? "600" : "500" }}>{it.label}</Text>
              {it.count !== undefined ? <Text style={{ color: p.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>{it.count}</Text> : null}
              {active ? <View style={{ position: "absolute", left: 10, right: 10, bottom: -1, height: 2, borderRadius: 1, backgroundColor: p.accent }} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

/** "127.0.0.1" means a different machine on every host, so the Paseo host is named first. */
function ConnectionPill({ paseoHost, host, reachable, narrow }: { paseoHost: string; host: string; reachable: boolean; narrow: boolean }) {
  const { p } = useUi();
  return (
    <View accessibilityLabel={`CLIProxyAPI on ${paseoHost}, ${host} ${reachable ? "connected" : "not connected"}`}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 28, paddingHorizontal: narrow ? 9 : 10, borderRadius: r.md, borderWidth: 1, borderColor: p.line, flexShrink: 1, minWidth: 0 }}>
      <PulseDot color={reachable ? p.ok : p.bad} live={reachable} />
      <Text numberOfLines={1} style={{ color: p.ink, fontSize: 13, fontWeight: "500", flexShrink: 1 }}>{paseoHost}</Text>
      {!narrow && host ? <Text numberOfLines={1} style={{ color: p.muted, fontSize: 13 }}>{`· ${host}`}</Text> : null}
      {!narrow && !host ? <Icon name="Unplug" size={14} color={p.muted} /> : null}
    </View>
  );
}
