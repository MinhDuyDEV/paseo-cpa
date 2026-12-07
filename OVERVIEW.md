# CLIProxyAPI console for Paseo

A thin console for a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (CPA) server
that already runs on your machine, for example as a `brew service`. It replaces the
EasyCLIProxyAPI desktop app for day-to-day management from inside Paseo.

## How it works

The plugin talks only to CPA's Management API v8 (`/v8/management/...`). It does not bundle or
start CPA, edit its YAML, or store its own database. The management key is kept in daemon-side
plugin settings and is never sent to the Paseo app.

## Setup

1. Run CLIProxyAPI, for example `brew services start cliproxyapi`.
2. Set `management.secret-key` in the CLIProxyAPI config and restart it. The API answers 404
   without a key.
3. In Paseo, open **Settings → Plugins → CLIProxyAPI**, enter the base URL
   (default `http://127.0.0.1:8317`) and the management key, then **Save and test**.
4. Open **CLIProxyAPI** in the sidebar.

## Capabilities

- **Status**: listener, TLS, remote-management flag, usage-statistics flag, account and key counts.
- **Accounts**: list credentials, enable or disable, delete with confirmation.
- **Sign in**: start an OAuth login for Claude, Codex, Antigravity, Kimi, or xAI; the browser
  opens automatically and the screen polls until the account appears. A paste box accepts the
  redirect URL when no browser is available.
- **Mistral Vibe**: sign in with a Mistral account; the plugin stores the key in CPA as a
  `mistral-vibe-N` entry and marks requests so they bill the Vibe Code allowance. Cards show
  the Vibe Code and API allowances in percent and money.
- **Usage**: success and failure counts, token totals, latency, and errors. The plugin drains
  CPA's usage queue in the background and keeps every record on disk, without a limit (about
  400 bytes per request). The queue is
  destructive, so do not run a second consumer (such as EasyCLIProxyAPI) against the same CPA.
- **Models**: models grouped by provider, read through the first configured client API key.
- **API keys**: provider key groups and client access keys.
- **Update**: when CPA is a local Homebrew install, upgrade or restart it from Home.

## Data and permissions

Plugin server code runs unsandboxed in the Paseo daemon, like every Paseo plugin. It sends the
management key only to the configured base URL over `Authorization: Bearer`, never follows
redirects, and refuses plain `http://` to a non-loopback host. It also runs `brew` (fixed path
and formula) for the update feature and calls `console.mistral.ai` during a Mistral sign-in. The Models tab reads the first
client API key from the CPA config to call `/v1/models`; that key never leaves the daemon
either.

Requires Paseo 0.19.3 or later. Works on desktop, web, iOS, and Android.
