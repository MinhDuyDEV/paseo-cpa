import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Daemon-side settings. The management key never crosses to the client:
 * `statusRpc` returns only `hasManagementKey`.
 */
export const cpaSettings = defineSettings({
  id: "cpa",
  scope: "host",
  version: 1,
  schema: z.object({
    baseUrl: z.string().trim().min(1).default("http://127.0.0.1:8317"),
    managementKey: z.string().default(""),
  }),
});

export type CpaSettings = z.output<typeof cpaSettings.schema>;

/** Plain `http://` is allowed only for loopback; anything else must be HTTPS. */
export function validateBaseUrl(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "Not a valid URL" };
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    return { ok: false, error: "Use https:// for remote hosts; http:// is allowed only for 127.0.0.1/localhost" };
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    return { ok: false, error: "Enter only the origin, e.g. http://127.0.0.1:8317" };
  }
  return { ok: true, value: url.origin };
}
