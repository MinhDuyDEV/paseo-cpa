import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { listCredentialsRpc, usageTotalsRpc, type Credential } from "../shared/rpc";
import type { Tone } from "./components/ui";

export function useCredentials() {
  const list = useRpc(listCredentialsRpc);
  return useQuery({ queryKey: ["cpa", "credentials"], queryFn: () => list({}), staleTime: 10_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
}

/** Whole-history usage per account and model, computed by the daemon. */
export function useUsageTotals() {
  const totals = useRpc(usageTotalsRpc);
  return useQuery({ queryKey: ["cpa", "usage-totals"], queryFn: () => totals({}), staleTime: 10_000, refetchInterval: 30_000, refetchOnWindowFocus: false });
}

export type AccountKind = "available" | "cooling" | "signin" | "paused";

/** One label per account, in the order a user has to act on them. */
export function accountState(c: Credential): { kind: AccountKind; tone: Tone; label: string } {
  if (c.disabled) return { kind: "paused", tone: "muted", label: "Paused" };
  if (c.requiresSignIn || c.status === "error") return { kind: "signin", tone: "bad", label: "Sign-in needed" };
  if (c.unavailable || c.quotaBlocked) return { kind: "cooling", tone: "warn", label: c.quotaBlocked ? "Quota reached" : "Cooling down" };
  return { kind: "available", tone: "ok", label: "Available" };
}

export const accountName = (c: Credential) => c.email || c.name || c.id;
