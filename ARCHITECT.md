# ARCHITECT — `paseo-cpa`: CLIProxyAPI console for Paseo

> Status: **as built**. This file describes the code in this repo; update it in the same change
> as the code. Verified against: Paseo CLI/SDK **0.19.3**, CLIProxyAPI brew **8.1.17** (Management API v8).

## 1. Goal

A thin Paseo plugin that replaces the EasyCLIProxyAPI (ECPA) desktop app for a machine where
CLIProxyAPI (CPA) already runs as a brew service. The plugin is a **console over CPA's
Management API v8**. It owns no proxy logic.

| Concern | Owner | Notes |
|---|---|---|
| Proxying, protocol conversion, failover, routing | CPA (Go) | The engine itself; the plugin never sits in the request path |
| Config changes | CPA via `GET/PUT /v8/management/config/...` | Writes carry `If-Match` (ETag) so a concurrent edit fails instead of being overwritten |
| Usage history | Plugin (`server/usageCollector.ts`) | CPA only exposes a destructive 60 s queue, so the plugin keeps every record on disk (no limit, ~400 bytes per request) |
| Upgrade / restart of CPA | Plugin, through Homebrew (`server/brew.ts`) | Only when CPA is on loopback and installed by brew |
| Mistral Vibe sign-in | Plugin (`server/mistralVibe.ts`) | CPA has no Mistral sign-in |

## 2. Stack

| Layer | Technology | Reason |
|---|---|---|
| Client UI | TypeScript + **React Native** primitives (`View`, `Text`, `Pressable`, `ScrollView`) + Paseo host UI (`SidebarRow`, `Modal`, `Icon`, `Toggle`, …) from `@getpaseo/plugin/client/ui` | One codebase renders on desktop, web, iOS, Android. Paseo forbids DOM/HTML/CSS in `client/`. |
| Server | TypeScript on **Node** (`fetch`, no extra deps) | Runs in a daemon subprocess. Only job: authenticated HTTP to CPA. |
| Contracts | **Zod** (`defineRpc`, `defineSubscription`, `defineSettings`) from `@getpaseo/plugin` | Type-safe boundary; validated on both sides. |
| Client state | **TanStack Query** (`useRpc` + query hooks) | Cache, dedupe, polling, mutation. Already supplied by Paseo. |
| Build | Paseo's esbuild (automatic on `install`/`reload`) | No bundler config; `npm run typecheck` is the only local step. |

Runtime dependencies: **0**. Dev dependencies: the 6 pinned in `package.json` (SDK, react,
react-native, react-query, zod, typescript). No Rust, no WASM, no native addon: nothing in this
plugin does work that justifies a second toolchain. CPA already is the compiled component.

## 3. Architecture

```
Paseo app (desktop / web / mobile)
┌────────────────────────────────────────────────────────────┐
│ client/  sidebar "CLIProxyAPI" ─▶ ConsoleScreen            │
│   tabs: Home · Accounts · Usage · Models · API keys · Harness │
│   settings screen: baseUrl, management key                 │
│        │ useRpc / useSubscription (Zod)                    │
└────────┼───────────────────────────────────────────────────┘
         │ plugin RPC (daemon ⇄ app, validated)
┌────────▼───────────────────────────────────────────────────┐
│ Paseo daemon subprocess — server/                          │
│  cpaClient.ts       fetch + Bearer + timeouts + error map  │
│  handlers/cpa.ts    every CPA Management API call          │
│  usageCollector.ts  drains usage queue → plugin-data file  │
│  mistralVibe.ts     Vibe sign-in, accounts, billing reads  │
│  brew.ts            brew info / upgrade / services restart │
└───────┬──────────────────────┬──────────────────┬──────────┘
        │ 127.0.0.1:8317       │ console.mistral   │ brew (child process)
┌───────▼──────────────┐  ┌────▼─────────────┐  ┌─▼──────────────┐
│ CPA (brew services)  │  │ Mistral sign-in  │  │ Homebrew       │
└──────────────────────┘  └──────────────────┘  └────────────────┘
```

Rules:

- **One HTTP client for CPA** (`server/cpaClient.ts`). Every CPA call goes through it.
- **Client never sees the management key.** It lives in daemon-side settings; the client gets
  `hasManagementKey`. Provider keys are returned masked; a client key is revealed only on an
  explicit "reveal" call.
- **Secrets stay in CPA.** Checks and Mistral billing reads go through CPA's
  `requests/api-call` with `$TOKEN$`, so the plugin does not hold provider keys after saving them.
- `index.*.ts(x)` are wiring only; Paseo rejects modules at the plugin root.

## 4. Project layout

```
paseo-cpa/
├── paseo-plugin.json, package.json, assets/icon.png
├── index.client.tsx            sidebar item, console screen, settings screen
├── index.server.ts             RPC handlers → server/*, starts the usage collector
├── shared/
│   ├── settings.ts             { baseUrl, managementKey } + baseUrl validation
│   ├── rpc.ts                  every defineRpc / defineSubscription contract
│   └── version.ts
├── server/
│   ├── cpaClient.ts            request(), auth, error mapping, timeouts
│   ├── handlers/cpa.ts         status, credentials, OAuth, usage pop, models,
│   │                           provider keys, client keys, config edits (one file, sectioned)
│   ├── usageCollector.ts       background queue drain + on-disk history
│   ├── usageSummary.ts         Usage tab summary and per-account/model totals over the history
│   ├── mistralVibe.ts          Mistral Vibe accounts
│   └── brew.ts                 Homebrew status and update job
└── client/
    ├── data.ts                 shared credential query + account state
    ├── components/{ui,charts}.tsx
    ├── settings/CpaSettingsScreen.tsx
    └── screens/ConsoleScreen.tsx + tabs/{Home,Accounts,Usage,Models,Keys,Harness}Tab.tsx
                                + tabs/LiveRouting.tsx (Home panel)
```

`handlers/cpa.ts` is one file with a `// ----` section per area. Split it along those sections
when a section grows its own helpers; until then one file keeps the shared helpers
(`run`, `editConfigList`, `maskSecret`) in one place.

## 5. Features

| Tab | Reads / writes |
|---|---|
| **Home** | Status (`GET /config`, `/credentials`), lowest quota windows, usage summary, CPA version and the brew update/restart job |
| **Accounts** | `GET/PATCH/DELETE /credentials`, OAuth via `/oauth/auth-url`, `/oauth/status`, `/oauth/callback` (Claude, Codex, Antigravity, Kimi, xAI); Mistral Vibe accounts merged in (below) |
| **Usage** | `cpa.usage.summary` (computed by the daemon), refreshed every 5 s while visible; toggle `usage-statistics-enabled` |
| **Models** | `GET /v1/models` on the proxy port; `POST /models/refresh`; request counts from `cpa.usage.totals` |
| **API keys** | `api-keys.<provider>` groups (add, edit, disable, delete, check) and `access.api-keys` client keys |
| **Harness** | pi's `models.json` / `settings.json` on the daemon host: add CPA models to a pi provider |

**Mistral Vibe.** CPA has no Mistral sign-in, so the plugin runs the Vibe CLI browser sign-in
(PKCE against `console.mistral.ai/api/vibe/sign-in`) and stores each key as an
`openai-compatibility` entry `mistral-vibe-N` (Vibe `User-Agent`, `vibe-*` model aliases). A
`requests.payload.override` rule adds `metadata.call_source: vibe_code` to `vibe-*`; that marker is
what makes Mistral bill the Vibe Code allowance instead of the API one. The cards show both
allowances (percent and money) from `/v1/billing/budget`, cached 60 s per account. Sign-in state is
in memory: a plugin reload mid-sign-in just asks the user to start again.

**Usage collector.** CPA's usage queue is a destructive pop with 60 s retention. The collector
drains it for as long as the plugin runs (every 2 s while a usage view is open, every 20 s
otherwise) and appends every record, without a limit, to `~/.paseo/plugin-data/paseo-cpa/usage.jsonl`
(JSON lines: a `since` header, then one record per line). The history grows by about 400 bytes per
request and stays on the daemon: the `cpa.usage` subscription sends only the recent tail
(`USAGE_TAIL`: last 2 h, 100–10,000 records) for Home, Live routing and the Models sparkline;
the Usage tab (`cpa.usage.summary`) and the Accounts/Models totals (`cpa.usage.totals`) are
computed over the whole history in `server/usageSummary.ts`. A console never loads or rescans
the full history, so its length does not affect the app (268k records: ~60 ms per summary on
the daemon, ~50 KB per answer).
Consequence: **another consumer of the same queue (for example ECPA) only sees what the plugin
did not take first.** Draining only while a view is open would not help that consumer much and
would leave gaps in the history, so run one queue consumer per CPA.

**Homebrew job.** One job at a time (`upgrade` = `brew update` → `brew upgrade` → `services
restart`; `restart` = the last step), progress polled by the client. Each step has a timeout
(5 / 15 / 2 min) and is killed past it. There is no cancel: stopping `brew upgrade` halfway can
leave a half-installed formula. Job state is in memory; a plugin reload during a job loses the
log, while brew itself keeps running.

## 6. Error model

`cpaClient.ts` maps every failure to one discriminated union (Zod) so the client renders a
single consistent banner:

| Kind | Trigger | UI |
|---|---|---|
| `unreachable` | fetch failed / timeout (3 s) | "CPA is not running on `baseUrl`. Start it with `brew services start cliproxyapi`." |
| `unauthorized` | HTTP 401 / 403 | "Management key missing or wrong. Set it in Settings." |
| `not-configured` | 404 on management routes | "No management key configured in CPA. Set `management.secret-key` in the CPA config." |
| `cpa-error` | other non-2xx with `{error}` | Show CPA's message verbatim |
| `invalid-response` | Zod parse failed | "CPA returned an unexpected shape (version mismatch)" + raw snippet |

Never log the key. Server logs go to `paseo plugin logs paseo-cpa`.

## 7. Performance

| Concern | Decision |
|---|---|
| Cold start | The only work at load is the usage collector, which starts polling CPA right away (see §5). Everything else is lazy on screen mount. |
| Network | Status stale-time 15 s; credentials every 30 s while mounted; usage queue 2 s / 20 s; usage summary every 5 s while the Usage tab is visible; usage totals every 30 s; Mistral billing at most once per minute per account. |
| Bundle | Client imports only `@getpaseo/plugin/*`, `react`, `react-native`, `@tanstack/react-query`, `zod`. Icons are Lucide names through the host `Icon`. |
| Processes | `brew` child processes only for the Homebrew job and `brew info`; nothing else is spawned. |

## 8. Security

- Management key stored via `registerSettings` (daemon home, same trust level as daemon config).
- Sent only to `baseUrl` over `Authorization: Bearer`; redirects are not followed.
- `baseUrl` must be `http://` on loopback or `https://`; plain `http://` to a remote host is rejected.
- Plugin code is unsandboxed by Paseo's design. Beyond talking to CPA it can run `brew` (fixed
  binary paths, fixed formula, no client input in arguments) and call `console.mistral.ai`
  during a Vibe sign-in.
