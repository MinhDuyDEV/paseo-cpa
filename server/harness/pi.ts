import { createHash } from "node:crypto";
import { copyFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PiApplyInput, PiModel, PiProvider, PiState } from "../../shared/rpc";

/** pi's user config lives here (`PI_CODING_AGENT_DIR` overrides it, as pi itself does). */
export const piAgentDir = () => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

async function readJson(path: string): Promise<{ text: string | null; data: Json }> {
  let text: string;
  try { text = await readFile(path, "utf8"); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { text: null, data: {} };
    throw err;
  }
  const data = JSON.parse(text) as unknown;
  if (!isObj(data)) throw new Error(`${path} is not a JSON object`);
  return { text, data };
}

/** Both files hashed together: Apply refuses to overwrite edits made after the tab loaded them. */
const revisionOf = (models: string | null, settings: string | null) =>
  createHash("sha1").update(models ?? "").update("\0").update(settings ?? "").digest("hex");

const hostPort = (url: string) => { try { const u = new URL(url); return `${u.hostname}:${u.port}`; } catch { return null; } };

function toModel(m: Json): PiModel | null {
  if (typeof m.id !== "string") return null;
  return {
    id: m.id,
    name: typeof m.name === "string" ? m.name : m.id,
    contextWindow: typeof m.contextWindow === "number" ? m.contextWindow : 128_000,
    maxTokens: typeof m.maxTokens === "number" ? m.maxTokens : 16_384,
    reasoning: m.reasoning === true,
    images: Array.isArray(m.input) && m.input.includes("image"),
  };
}

export async function readPi(cpaBaseUrl: string): Promise<PiState> {
  const dir = piAgentDir();
  const installed = await stat(dir).then((s) => s.isDirectory(), () => false);
  const models = await readJson(join(dir, "models.json"));
  const settings = await readJson(join(dir, "settings.json"));
  const cpa = hostPort(cpaBaseUrl);
  const providers: PiProvider[] = [];
  for (const [id, raw] of Object.entries(isObj(models.data.providers) ? models.data.providers : {})) {
    if (!isObj(raw) || typeof raw.baseUrl !== "string") continue;
    providers.push({
      id,
      name: typeof raw.name === "string" ? raw.name : id,
      baseUrl: raw.baseUrl,
      api: typeof raw.api === "string" ? raw.api : "",
      hasApiKey: typeof raw.apiKey === "string" && raw.apiKey.length > 0,
      pointsAtCpa: cpa !== null && hostPort(raw.baseUrl) === cpa,
      models: (Array.isArray(raw.models) ? raw.models : []).filter(isObj).map(toModel).filter((m): m is PiModel => !!m),
    });
  }
  const s = settings.data;
  return {
    installed,
    agentDir: dir,
    revision: revisionOf(models.text, settings.text),
    providers,
    defaults: {
      provider: typeof s.defaultProvider === "string" ? s.defaultProvider : null,
      model: typeof s.defaultModel === "string" ? s.defaultModel : null,
      thinking: typeof s.defaultThinkingLevel === "string" ? s.defaultThinkingLevel : null,
    },
  };
}

/** Keeps a copy of the previous file next to it, then swaps the new one in atomically with the same mode. */
async function replaceJson(path: string, data: Json, existed: boolean) {
  let mode = 0o600;
  if (existed) {
    mode = (await stat(path)).mode & 0o777;
    await copyFile(path, `${path}.bak-paseo-cpa`);
  }
  const tmp = `${path}.paseo-cpa-${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
  await rename(tmp, path);
}

/**
 * Writes one provider block into models.json. Fields the tab does not edit (cost, compat, headers,
 * thinkingLevelMap, other providers…) are carried over untouched.
 */
export async function applyPi(input: PiApplyInput, resolveKey: () => Promise<string | null>): Promise<{ ok: boolean; error: string | null }> {
  const dir = piAgentDir();
  const modelsPath = join(dir, "models.json");
  const settingsPath = join(dir, "settings.json");
  const models = await readJson(modelsPath);
  const settings = await readJson(settingsPath);
  if (revisionOf(models.text, settings.text) !== input.revision) {
    return { ok: false, error: "pi's config changed since this tab loaded it. Reload and apply again." };
  }

  const ids = input.models.map((m) => m.id);
  if (new Set(ids).size !== ids.length) return { ok: false, error: "A model is listed twice." };

  const providers = isObj(models.data.providers) ? { ...models.data.providers } : {};
  const prev = isObj(providers[input.provider.id]) ? (providers[input.provider.id] as Json) : {};
  const prevModels = new Map((Array.isArray(prev.models) ? prev.models : []).filter(isObj).map((m) => [m.id, m]));

  let apiKey = prev.apiKey;
  if (input.provider.apiKey.kind === "client") {
    apiKey = await resolveKey();
    if (!apiKey) return { ok: false, error: "Could not read that CLIProxyAPI client key." };
  }
  if (typeof apiKey !== "string" || !apiKey) return { ok: false, error: "Pick a CLIProxyAPI client key for pi to send." };

  providers[input.provider.id] = {
    ...prev,
    name: input.provider.name,
    baseUrl: input.provider.baseUrl,
    api: input.provider.api,
    apiKey,
    models: input.models.map((m) => {
      const base = prevModels.get(m.id) ?? {};
      const textOnly = (Array.isArray(base.input) ? base.input : ["text"]).filter((x) => x !== "image");
      return {
        ...base,
        id: m.id,
        name: m.name,
        reasoning: m.reasoning,
        input: m.images ? [...textOnly, "image"] : textOnly,
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
      };
    }),
  };
  await replaceJson(modelsPath, { ...models.data, providers }, models.text !== null);

  const s = { ...settings.data };
  if (input.defaults.model) { s.defaultProvider = input.provider.id; s.defaultModel = input.defaults.model; }
  if (input.defaults.thinking) s.defaultThinkingLevel = input.defaults.thinking;
  if (JSON.stringify(s) !== JSON.stringify(settings.data)) await replaceJson(settingsPath, s, settings.text !== null);
  return { ok: true, error: null };
}
