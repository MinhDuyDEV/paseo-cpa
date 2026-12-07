import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { USAGE_BUFFER_SIZE, usageRecordSchema, type CpaError, type UsageRecord } from "../shared/rpc";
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

/** Reads the saved history; a missing or damaged file just means starting empty. */
function load(file: string): { since: number; records: UsageRecord[] } | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { since?: unknown; records?: unknown };
    if (typeof raw.since !== "number" || !Array.isArray(raw.records)) return null;
    const records = raw.records.flatMap((r) => {
      const parsed = usageRecordSchema.safeParse({ ...DEFAULTS, ...(r as object) });
      return parsed.success ? [parsed.data] : [];
    });
    return { since: raw.since, records: records.slice(-USAGE_BUFFER_SIZE) };
  } catch {
    return null;
  }
}

/** Write-then-rename so a crash mid-write never leaves a half file behind. */
function save(file: string, since: number, records: UsageRecord[]) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify({ since, records }));
    renameSync(`${file}.tmp`, file);
  } catch {
    // History is a convenience; the live view keeps working without it.
  }
}

type Listener = (records: UsageRecord[], error: CpaError | null) => void;

/**
 * Drains CPA's usage queue for as long as the plugin runs, so Usage, Overview and
 * account cards share one history instead of starting empty each time a view opens.
 * The queue is destructive: another consumer (for example EasyCLIProxyAPI) sees only
 * the records this collector did not take first. CPA also drops queued records after
 * `redis-usage-queue-retention-seconds` (60 s by default), so nothing is seen while the plugin is stopped.
 */
export function createUsageCollector(client: () => Promise<CpaClient | null>, file: string) {
  // Popped records exist nowhere else, so they are kept on disk and survive plugin reloads and daemon restarts.
  const saved = load(file);
  const records: UsageRecord[] = saved?.records ?? [];
  const listeners = new Set<Listener>();
  const since = saved?.since ?? Date.now();
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    save(file, since, records);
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
          if (records.length > USAGE_BUFFER_SIZE) records.splice(0, records.length - USAGE_BUFFER_SIZE);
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
    snapshot: () => ({ records: [...records], error: lastError }),
    subscribe(l: Listener) {
      listeners.add(l);
      // First viewer: poll now instead of waiting out the quiet interval.
      if (listeners.size === 1 && timer && !stopped && !polling) { clearTimeout(timer); timer = setTimeout(() => void tick(), 0); }
      return () => listeners.delete(l);
    },
  };
}
