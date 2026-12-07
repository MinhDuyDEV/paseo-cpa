import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCpaClient } from "./server/cpaClient";
import { cpaSettings } from "./shared/settings";
import {
  checkProviderKeyRpc,
  cpaUsageSubscription,
  credentialModelsRpc,
  deleteCredentialRpc,
  deleteProviderKeyRpc,
  listCredentialsRpc,
  listModelsRpc,
  listProviderKeysRpc,
  oauthCallbackRpc,
  oauthStartRpc,
  oauthStatusRpc,
  refreshCredentialsRpc,
  refreshModelsRpc,
  setCredentialDisabledRpc,
  setProviderKeyDisabledRpc,
  setUsageStatisticsRpc,
  statusRpc,
  testSettingsRpc,
  brewRunRpc,
  brewStatusRpc,
  addClientKeyRpc,
  deleteClientKeyRpc,
  listClientKeysRpc,
  revealClientKeyRpc,
  saveProviderKeyRpc,
  piApplyRpc,
  piStateRpc,
  saveUiStateRpc,
  uiStateRpc,
} from "./shared/rpc";
import { applyPi, readPi } from "./server/harness/pi";
import { brewStatus, startBrewJob } from "./server/brew";
import { validateBaseUrl } from "./shared/settings";
import * as cpa from "./server/handlers/cpa";
import * as mistral from "./server/mistralVibe";
import { toCpaError } from "./server/cpaClient";
import { createUsageCollector } from "./server/usageCollector";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(cpaSettings);

  async function currentSettings() {
    const state = await settings.read();
    if (state.status !== "ready") return { baseUrl: "http://127.0.0.1:8317", managementKey: "" };
    const v = state.values as Partial<{ baseUrl: string; managementKey: string }>;
    return { baseUrl: v.baseUrl ?? "http://127.0.0.1:8317", managementKey: v.managementKey ?? "" };
  }

  async function client() {
    return createCpaClient(await currentSettings());
  }

  const guarded = async (fn: () => Promise<unknown>) => {
    try { await fn(); return { ok: true as const }; }
    catch (err) { return { ok: false as const, error: toCpaError(err) }; }
  };
  const ack = (r: { ok: boolean; error?: unknown }) => ({ ok: r.ok, error: r.ok ? null : (r as { error: import("./shared/rpc").CpaError }).error });

  // ---- Settings -------------------------------------------------------------

  server.handle(testSettingsRpc, async (input) => {
    const url = validateBaseUrl(input.baseUrl);
    if (!url.ok) return { ok: false, error: url.error, server: null };
    if (!input.managementKey.trim()) return { ok: false, error: "Management key is required.", server: null };
    const r = await cpa.getStatus(createCpaClient({ baseUrl: url.value, managementKey: input.managementKey.trim() }), {
      baseUrl: url.value,
      managementKey: input.managementKey.trim(),
    });
    return { ok: r.error === null, error: r.error?.message ?? null, server: r.server };
  });

  // ---- Status ---------------------------------------------------------------

  server.handle(statusRpc, async () => cpa.getStatus(await client(), await currentSettings()));

  // ---- Credentials ----------------------------------------------------------

  // Mistral Vibe accounts live in CPA's config, not its credential files; they are merged in here.
  server.handle(listCredentialsRpc, async () => {
    const c = await client();
    const [r, vibe] = await Promise.all([cpa.listCredentials(c), mistral.listAccounts(c).catch(() => [])]);
    return r.ok ? { credentials: [...r.value, ...vibe], error: null } : { credentials: [], error: r.error };
  });
  server.handle(setCredentialDisabledRpc, async (input) =>
    ack(mistral.isVibeAccount(input.name)
      ? await guarded(async () => mistral.setAccountDisabled(await client(), input.name, input.disabled))
      : await cpa.setCredentialDisabled(await client(), input.name, input.disabled)));
  server.handle(deleteCredentialRpc, async (input) =>
    ack(mistral.isVibeAccount(input.name)
      ? await guarded(async () => mistral.deleteAccount(await client(), input.name))
      : await cpa.deleteCredential(await client(), input.name)));
  server.handle(refreshCredentialsRpc, async () => ack(await cpa.refreshCredentials(await client())));
  server.handle(credentialModelsRpc, async (input) => {
    if (mistral.isVibeAccount(input.name)) {
      try { return { models: await mistral.accountModels(await client(), input.name), error: null }; }
      catch (err) { return { models: [], error: toCpaError(err) }; }
    }
    const r = await cpa.credentialModels(await client(), input.name);
    return r.ok ? { models: r.value, error: null } : { models: [], error: r.error };
  });

  // ---- OAuth ----------------------------------------------------------------

  server.handle(oauthStartRpc, async (input) => {
    if (input.provider === "mistral") {
      try { return { url: await mistral.startSignIn(), state: null, error: null }; }
      catch (err) { return { url: null, state: null, error: toCpaError(err) }; }
    }
    const r = await cpa.startOAuth(await client(), input.provider);
    return r.ok ? { ...r.value, error: null } : { url: null, state: null, error: r.error };
  });
  server.handle(oauthStatusRpc, async (input) => {
    if (input.provider === "mistral") {
      try { return { status: await mistral.signInStatus(await client()), error: null }; }
      catch (err) { return { status: "error", error: toCpaError(err) }; }
    }
    const r = await cpa.oauthStatus(await client(), input.provider, input.state);
    return { status: r.ok ? r.value : "error", error: r.ok ? null : r.error };
  });
  server.handle(oauthCallbackRpc, async (input) => ack(await cpa.submitOAuthCallback(await client(), input.provider, input.state, input.callbackUrl)));

  // ---- Usage ----------------------------------------------------------------

  const collector = createUsageCollector(async () => {
    const s = await currentSettings();
    return s.managementKey ? createCpaClient(s) : null;
  }, join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "paseo-cpa", "usage.jsonl"));
  collector.start();

  // One push must stay under Paseo's 100 MB message limit; at ~450 bytes a record this is ~9 MB.
  const SNAPSHOT_BATCH = 20_000;
  server.handle(cpaUsageSubscription, async (_input, { push, signal }) => {
    // Subscribe before the snapshot (both synchronous, so nothing slips between them) and hold live
    // records until every snapshot batch is out, so none are lost or arrive ahead of the reset.
    let held: Parameters<typeof push>[0][] | null = [];
    const off = collector.subscribe((records, error) => {
      const event = { records, reset: false, since: collector.since, error };
      if (held) held.push(event);
      else void push(event);
    });
    try {
      const snap = collector.snapshot();
      for (let i = 0; (i === 0 || i < snap.records.length) && !signal.aborted; i += SNAPSHOT_BATCH) {
        await push({ records: snap.records.slice(i, i + SNAPSHOT_BATCH), reset: i === 0, since: collector.since, error: snap.error });
      }
      for (const event of held) void push(event);
      held = null;
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    } finally {
      off();
    }
  });
  server.handle(setUsageStatisticsRpc, async (input) => ack(await cpa.setUsageStatisticsEnabled(await client(), input.enabled)));

  // ---- Models ---------------------------------------------------------------

  server.handle(listModelsRpc, async () => {
    const s = await currentSettings();
    const r = await cpa.listModels(createCpaClient(s), s);
    return { models: r.ok ? r.value : [], error: r.ok ? null : r.error };
  });
  server.handle(refreshModelsRpc, async () => ack(await cpa.refreshModels(await client())));

  // ---- Provider API keys ----------------------------------------------------

  server.handle(listProviderKeysRpc, async () => {
    const r = await cpa.listProviderKeys(await client());
    return r.ok ? { keys: r.value, error: null } : { keys: [], error: r.error };
  });
  server.handle(setProviderKeyDisabledRpc, async (input) => ack(await cpa.setProviderKeyDisabled(await client(), input, input.disabled)));
  server.handle(deleteProviderKeyRpc, async (input) => ack(await cpa.deleteProviderKey(await client(), input)));
  server.handle(checkProviderKeyRpc, async (input) => cpa.checkProviderKey(await client(), input));
  server.handle(saveProviderKeyRpc, async (input) => ack(await cpa.saveProviderKey(await client(), input)));

  server.handle(listClientKeysRpc, async () => {
    const r = await cpa.listClientKeys(await client());
    return r.ok ? { keys: r.value, error: null } : { keys: [], error: r.error };
  });
  server.handle(addClientKeyRpc, async (input) => cpa.addClientKey(await client(), input.value || undefined));
  server.handle(deleteClientKeyRpc, async (input) => ack(await cpa.deleteClientKey(await client(), input)));
  server.handle(revealClientKeyRpc, async (input) => cpa.revealClientKey(await client(), input));

  // ---- Homebrew update ------------------------------------------------------

  /** Homebrew here can only manage a CPA that runs on this same machine. */
  const isLocal = (baseUrl: string) => {
    try { return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseUrl).hostname); } catch { return false; }
  };
  server.handle(brewStatusRpc, async () => {
    const s = await currentSettings();
    return brewStatus(s.managementKey ? createCpaClient(s) : null, isLocal(s.baseUrl));
  });
  server.handle(brewRunRpc, async (input) => {
    const s = await currentSettings();
    if (!isLocal(s.baseUrl)) return { ok: false, error: "CLIProxyAPI runs on another machine; update it there." };
    return startBrewJob(input.action, async () => {
      const c = createCpaClient(s);
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try { await c.request({ path: "config", timeoutMs: 2000 }); return true; } catch { /* still starting */ }
      }
      return false;
    });
  });

  // ---- Console UI state -------------------------------------------------------

  const uiPath = join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data", "paseo-cpa", "ui.json");
  server.handle(uiStateRpc, async () => {
    try {
      const v = JSON.parse(await readFile(uiPath, "utf8")) as { tab?: unknown };
      return { tab: typeof v.tab === "string" ? v.tab : null };
    } catch { return { tab: null }; }
  });
  server.handle(saveUiStateRpc, async (input) => {
    try {
      await mkdir(dirname(uiPath), { recursive: true });
      await writeFile(uiPath, JSON.stringify({ tab: input.tab }));
      return { ok: true };
    } catch { return { ok: false }; }
  });

  // ---- Harness: pi ---------------------------------------------------------

  server.handle(piStateRpc, async () => {
    try { return { state: await readPi((await currentSettings()).baseUrl), error: null }; }
    catch (err) { return { state: null, error: err instanceof Error ? err.message : String(err) }; }
  });
  server.handle(piApplyRpc, async (input) => {
    const key = input.provider.apiKey;
    try {
      return await applyPi(input, async () => (key.kind === "client" ? (await cpa.revealClientKey(await client(), key)).key : null));
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  return () => collector.stop();
}
