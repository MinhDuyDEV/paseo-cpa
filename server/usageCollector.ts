import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { usageRecordSchema, type CpaError, type UsageRecord } from "../shared/rpc";
import type { CpaClient } from "./cpaClient";
import { popUsage } from "./handlers/cpa";

/** Someone is watching: near-real-time. */
const LIVE_MS = 2000;
/** Nobody is watching: just often enough that CPA's queue (60 s retention) never expires records. */
const QUIET_MS = 20_000;
const IDLE_MS = 15_000;
const SAVE_MS = 5000;

/** Fields added after a file was written get neutral values, so older history still loads. */
const DEFAULTS: Partial<UsageRecord> = { cacheWriteTokens: 0, ttftMs: 0 };

const parseRecord = (r: unknown): UsageRecord[] => {
  const parsed = usageRecordSchema.safeParse({ ...DEFAULTS, ...(r as object) });
  return parsed.success ? [parsed.data] : [];
};

/**
 * History is kept without a limit, so it is stored as JSON lines: a `{"since":…}` header, then
 * one record per line. Saving appends only the new records instead of rewriting the whole file.
 * A line cut short by a crash is skipped on load.
 */
function load(file: string): { since: number; records: UsageRecord[] } | null {
  try {
    const text = readFileSync(file, "utf8");
    // Close a line cut short by a crash, or the next append would join it and be lost with it.
    if (text && !text.endsWith("\n")) appendFileSync(file, "\n");
    const lines = text.split("\n");
    const head = JSON.parse(lines[0] ?? "") as { since?: unknown };
    if (typeof head.since !== "number") return null;
    const records = lines.slice(1).flatMap((line) => {
      if (!line.trim()) return [];
      try { return parseRecord(JSON.parse(line)); } catch { return []; }
    });
    return { since: head.since, records };
  } catch {
    return null;
  }
}

/** Earlier versions wrote one `{since, records}` JSON file; it is converted once and kept as `.bak`. */
function migrate(legacy: string, file: string) {
  if (existsSync(file) || !existsSync(legacy)) return;
  try {
    const raw = JSON.parse(readFileSync(legacy, "utf8")) as { since?: unknown; records?: unknown };
    if (typeof raw.since !== "number" || !Array.isArray(raw.records)) return;
    const records = raw.records.flatMap(parseRecord);
    writeFileSync(`${file}.tmp`, [JSON.stringify({ since: raw.since }), ...records.map((r) => JSON.stringify(r))].join("\n") + "\n");
    renameSync(`${file}.tmp`, file);
    renameSync(legacy, `${legacy}.bak`);
  } catch {
    // Starting a fresh history is the fallback; the legacy file stays where it was.
  }
}

type Listener = (records: UsageRecord[], error: CpaError | null) => void;

/**
 * Drains CPA's usage queue for as long as the plugin runs, so Usage, Overview and
 * account cards share one history instead of starting empty each time a view opens.
 * The queue is destructive: another consumer (for example EasyCLIProxyAPI) sees only
 * the records this collector did not take first. CPA also drops queued records after
 * `redis-usage-queue-retention-seconds` (60 s by default), so nothing is seen while the plugin is stopped.
 * The history has no limit; it grows by roughly 400 bytes per request.
 */
export function createUsageCollector(client: () => Promise<CpaClient | null>, file: string) {
  // Popped records exist nowhere else, so they are kept on disk and survive plugin reloads and daemon restarts.
  migrate(file.replace(/\.jsonl$/, ".json"), file);
  const saved = load(file);
  // An unreadable header would make every later append unreadable too; set the file aside instead.
  if (!saved && existsSync(file)) { try { renameSync(file, `${file}.corrupt`); } catch { /* append still works */ } }
  const records: UsageRecord[] = saved?.records ?? [];
  const listeners = new Set<Listener>();
  const since = saved?.since ?? Date.now();
  /** Records not yet appended to the file. */
  let unsaved: UsageRecord[] = [];
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (!unsaved.length) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const head = existsSync(file) ? "" : JSON.stringify({ since }) + "\n";
      appendFileSync(file, head + unsaved.map((r) => JSON.stringify(r)).join("\n") + "\n");
      unsaved = [];
    } catch {
      // History is a convenience; the live view keeps working, and the next flush retries.
    }
  };
  let lastError: CpaError | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  let polling = false;
  async function tick() {
    if (stopped) return;
    polling = true;
    let delay = listeners.size ? LIVE_MS : QUIET_MS;
    const cpa = await client();
    if (!cpa) {
      delay = IDLE_MS;
    } else {
      const r = await popUsage(cpa);
      if (r.ok) {
        lastError = null;
        if (r.value.length) {
          records.push(...r.value);
          unsaved.push(...r.value);
          saveTimer ??= setTimeout(flush, SAVE_MS);
          for (const l of listeners) l(r.value, null);
          if (r.value.length >= 200) delay = 0;
        }
      } else {
        if (r.error.message !== lastError?.message) {
          lastError = r.error;
          for (const l of listeners) l([], r.error);
        }
        delay = IDLE_MS; // back off while CPA is down, even with viewers
      }
    }
    polling = false;
    if (!stopped) timer = setTimeout(() => void tick(), delay);
  }

  return {
    since,
    start() {
      if (!timer) timer = setTimeout(() => void tick(), 0);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      flush();
      listeners.clear();
    },
    /** The whole history in time order, not copied: read it, do not keep or change it. */
    history: (): readonly UsageRecord[] => records,
    error: () => lastError,
    subscribe(l: Listener) {
      listeners.add(l);
      // First viewer: poll now instead of waiting out the quiet interval.
      if (listeners.size === 1 && timer && !stopped && !polling) { clearTimeout(timer); timer = setTimeout(() => void tick(), 0); }
      return () => listeners.delete(l);
    },
  };
}
