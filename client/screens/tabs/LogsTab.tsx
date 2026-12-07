import { useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { View } from "react-native";
import { logsRpc, setLoggingToFileRpc } from "../../../shared/rpc";
import { Banner, Button, Card, Empty, FadeIn, LoadingCards, PageHead, PulseDot, SearchInput, Segmented, Switch, T, useUi } from "../../components/ui";
import type { TabProps } from "../ConsoleScreen";

type Level = "info" | "warn" | "error" | "debug";
interface Line { key: string; time: string; level: Level; text: string; raw: string }

/** CPA log lines look like `[2026-12-07 13:40:12] [info] message`; anything else is shown as-is. */
function parse(lines: string[]): Line[] {
  const seen = new Map<string, number>();
  return lines.map((raw) => {
    const n = (seen.get(raw) ?? 0) + 1;
    seen.set(raw, n);
    const time = /\b(\d{2}:\d{2}:\d{2})/.exec(raw)?.[1] ?? "";
    const lv = /\b(debug|info|warn(?:ing)?|error|fatal|panic)\b/i.exec(raw)?.[1]?.toLowerCase() ?? "info";
    const level: Level = lv.startsWith("warn") ? "warn" : lv === "fatal" || lv === "panic" ? "error" : (lv as Level);
    const text = raw.replace(/^\s*\[[^\]]*\]\s*/, "").replace(/^\s*\[?(debug|info|warn(?:ing)?|error|fatal|panic)\]?:?\s*/i, "") || raw;
    return { key: `${raw}#${n}`, time, level, text, raw };
  }).reverse();
}

export function LogsTab({ status }: TabProps) {
  const { p, width } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const fetchLogs = useRpc(logsRpc);
  const setFile = useRpc(setLoggingToFileRpc);
  const [following, setFollowing] = useState(true);
  const [level, setLevel] = useState<"all" | Level>("all");
  const [query, setQuery] = useState("");
  const toFile = status.server?.loggingToFile ?? false;
  const q = useQuery({ queryKey: ["cpa", "logs"], queryFn: () => fetchLogs({}), refetchInterval: following ? 3000 : false, refetchOnWindowFocus: false });
  const fileM = useMutation({
    mutationFn: async (enabled: boolean) => { const r = await setFile({ enabled }); if (!r.ok) throw new Error(r.error?.message ?? "Update failed"); },
    onSettled: () => void qc.invalidateQueries({ queryKey: ["cpa"] }),
    onError: (e) => toast.error(String((e as Error).message)),
  });

  const lines = useMemo(() => parse(q.data?.lines ?? []), [q.data]);
  const count = (l: Level) => lines.filter((x) => x.level === l).length || undefined;
  const needle = query.trim().toLowerCase();
  const shown = lines.filter((l) => (level === "all" || l.level === level) && (!needle || l.raw.toLowerCase().includes(needle)));
  const narrow = width < 700;
  const lvColor = (l: Level) => (l === "warn" ? p.warn : l === "error" ? p.bad : p.muted);

  return (
    <View style={{ gap: 12 }}>
      <PageHead title="Logs">
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 4 }}>
          <PulseDot color={following ? p.ok : p.muted} live={following} />
          <T muted>{following ? "Following" : "Paused"}</T>
        </View>
        <Button icon={following ? "Pause" : "Play"} accessibilityLabel={following ? "Pause" : "Follow"} onPress={() => setFollowing((f) => !f)} />
        <Button icon="Copy" accessibilityLabel="Copy all"
          onPress={() => copyText(shown.map((l) => l.raw).reverse().join("\n")).then(() => toast.show("Copied log lines.", { variant: "success" }), () => toast.error("Copy is not available here."))} />
      </PageHead>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Segmented small value={level} onChange={setLevel}
          items={[{ id: "all", label: "All" }, { id: "info", label: "Info" }, { id: "warn", label: "Warn", count: count("warn") }, { id: "error", label: "Error", count: count("error") }]} />
        <SearchInput value={query} onChange={setQuery} placeholder="Search log lines" />
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <T muted>Write to file</T>
          <Switch value={toFile} label="Write logs to file" disabled={fileM.isPending} onChange={(v) => fileM.mutate(v)} />
        </View>
      </View>
      {q.isPending ? <LoadingCards count={1} /> : q.error || q.data?.error ? (
        <Banner title="Could not load logs" body={q.data?.error?.message ?? String((q.error as Error)?.message)} />
      ) : lines.length === 0 ? (
        <Card><Empty icon="ScrollText" title="No log lines yet"
          body={toFile ? "CLIProxyAPI has not written anything yet." : "CLIProxyAPI only serves logs when it writes them to a file."}
          action={toFile ? undefined : <Button icon="FileText" label="Write logs to file" variant="primary" onPress={() => fileM.mutate(true)} />} /></Card>
      ) : shown.length === 0 ? (
        <Card><Empty icon="SearchX" title="No matching lines" body="Try another level or search." /></Card>
      ) : (
        <Card style={{ paddingVertical: 6 }}>
          {shown.slice(0, 300).map((l, i) => (
            <FadeIn key={l.key} style={{ flexDirection: "row", flexWrap: narrow ? "wrap" : "nowrap", columnGap: 10, rowGap: 2, paddingHorizontal: 16, paddingVertical: 6, borderTopWidth: i ? 1 : 0, borderTopColor: p.line }}>
              <T v="mono" muted style={{ width: 64 }}>{l.time}</T>
              <T v="small" color={lvColor(l.level)} style={{ width: 48, fontWeight: "600", letterSpacing: 0.2 }}>{l.level.toUpperCase()}</T>
              <T v="mono" selectable style={{ flex: narrow ? undefined : 1, flexBasis: narrow ? "100%" : undefined, minWidth: 0 }}>{l.text}</T>
            </FadeIn>
          ))}
        </Card>
      )}
    </View>
  );
}
