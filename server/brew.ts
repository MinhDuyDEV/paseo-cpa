import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { timeoutSignal, type CpaClient } from "./cpaClient";

/**
 * Updates CLIProxyAPI through Homebrew on the daemon's machine. Only meaningful when CPA
 * runs on that same machine, which the caller checks from the base URL.
 */

const FORMULA = "cliproxyapi";
const BREW_PATHS = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew", "/home/linuxbrew/.linuxbrew/bin/brew"];
const ENV = { ...process.env, HOMEBREW_NO_ENV_HINTS: "1", HOMEBREW_NO_AUTO_UPDATE: "1", NONINTERACTIVE: "1" };
const LOG_LINES = 300;

export type BrewJobState = "idle" | "running" | "done" | "failed";
export interface BrewJob {
  action: "upgrade" | "restart" | null;
  state: BrewJobState;
  step: string;
  log: string[];
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

const job: BrewJob = { action: null, state: "idle", step: "", log: [], startedAt: null, finishedAt: null, error: null };

const brewPath = () => BREW_PATHS.find((p) => existsSync(p)) ?? null;

function run(brew: string, args: string[], timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(brew, args, { env: ENV, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim().split("\n").slice(-3).join(" ")));
      else resolve(stdout);
    });
  });
}

async function latestOnBrew(): Promise<string | null> {
  try {
    const res = await fetch(`https://formulae.brew.sh/api/formula/${FORMULA}.json`, { signal: timeoutSignal(8000) });
    if (!res.ok) return null;
    const j = (await res.json()) as { versions?: { stable?: string } };
    return j.versions?.stable ?? null;
  } catch {
    return null;
  }
}

/** Running version from the X-CPA-VERSION header, and the newest GitHub release CPA knows about. */
async function fromCpa(cpa: CpaClient | null): Promise<{ running: string | null; github: string | null }> {
  if (!cpa) return { running: null, github: null };
  let running: string | null = null;
  try {
    const j = await cpa.request<{ "latest-version"?: string }>({
      path: "server/latest-version", timeoutMs: 10_000, onHeaders: (h) => { running = h.get("x-cpa-version"); },
    });
    return { running, github: j?.["latest-version"]?.replace(/^v/, "") ?? null };
  } catch {
    return { running, github: null };
  }
}

export async function brewStatus(cpa: CpaClient | null, local: boolean) {
  const [remote, brewLatest] = await Promise.all([fromCpa(cpa), latestOnBrew()]);
  const base = { running: remote.running, githubLatest: remote.github, brewLatest, installed: null as string | null, pinned: false, service: null as string | null, job };
  if (!local) return { ...base, available: false, reason: "CLIProxyAPI runs on another machine; update it there." };
  const brew = brewPath();
  if (!brew) return { ...base, available: false, reason: "Homebrew is not installed on this machine." };
  try {
    const info = JSON.parse(await run(brew, ["info", "--json=v2", FORMULA])) as {
      formulae?: Array<{ installed?: Array<{ version: string }>; pinned?: boolean }>;
    };
    const f = info.formulae?.[0];
    const installed = f?.installed?.at(-1)?.version ?? null;
    if (!installed) return { ...base, available: false, reason: "CLIProxyAPI was not installed with Homebrew." };
    let service: string | null = null;
    try {
      const s = JSON.parse(await run(brew, ["services", "info", FORMULA, "--json"])) as Array<{ status?: string }>;
      service = s[0]?.status ?? null;
    } catch {
      /* brew services is optional */
    }
    return { ...base, available: true, reason: null, installed, pinned: !!f?.pinned, service };
  } catch (err) {
    return { ...base, available: false, reason: `brew info failed: ${(err as Error).message}` };
  }
}

function append(chunk: string) {
  for (const line of chunk.split(/\r?\n/)) if (line.trim()) job.log.push(line.replace(/\x1b\[[0-9;]*m/g, ""));
  if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES);
}

/**
 * Runs one brew step. A step that hangs (network, a lock held by another brew) is killed after
 * `timeoutMs`, so the job ends as failed instead of blocking every later update. There is no
 * user cancel on purpose: stopping `brew upgrade` halfway can leave the formula half-installed.
 */
function stream(brew: string, args: string[], timeoutMs: number): Promise<void> {
  append(`$ brew ${args.join(" ")}`);
  return new Promise((resolve, reject) => {
    const child = spawn(brew, args, { env: ENV });
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`brew ${args[0]} did not finish within ${Math.round(timeoutMs / 60_000)} min and was stopped.`));
    }, timeoutMs);
    child.stdout.on("data", (d: Buffer) => append(d.toString()));
    child.stderr.on("data", (d: Buffer) => append(d.toString()));
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`brew ${args[0]} exited with code ${code}`));
    });
  });
}

/**
 * Starts the job and returns at once; the client polls `brewStatus` for progress.
 * Upgrade refreshes Homebrew's index first (auto-update is off for the read-only calls),
 * then upgrades and restarts the service so the new binary is the one running.
 */
export function startBrewJob(action: "upgrade" | "restart", waitForCpa: () => Promise<boolean>): { ok: boolean; error: string | null } {
  if (job.state === "running") return { ok: false, error: "An update is already running." };
  const brew = brewPath();
  if (!brew) return { ok: false, error: "Homebrew is not installed on this machine." };
  Object.assign(job, { action, state: "running", step: "", log: [], startedAt: Date.now(), finishedAt: null, error: null });
  void (async () => {
    try {
      if (action === "upgrade") {
        job.step = "Updating Homebrew";
        await stream(brew, ["update", "--quiet"], 5 * 60_000);
        job.step = "Upgrading CLIProxyAPI";
        await stream(brew, ["upgrade", FORMULA], 15 * 60_000);
      }
      job.step = "Restarting service";
      await stream(brew, ["services", "restart", FORMULA], 2 * 60_000);
      job.step = "Waiting for CLIProxyAPI";
      append("Waiting for CLIProxyAPI to answer…");
      if (!(await waitForCpa())) throw new Error("CLIProxyAPI did not answer within 30 s after the restart.");
      append("CLIProxyAPI is back.");
      job.state = "done";
      job.step = "";
    } catch (err) {
      job.state = "failed";
      job.error = (err as Error).message;
      append(`Error: ${job.error}`);
    } finally {
      // On failure `step` keeps the step that broke, so the client can mark it.
      job.finishedAt = Date.now();
    }
  })();
  return { ok: true, error: null };
}
