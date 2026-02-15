# a4f-proxy

A single-file Bun proxy that sits between [OpenCode](https://opencode.ai) and [A4F](https://a4f.co) (or any OpenAI-compatible upstream). It converts streaming requests into non-streaming calls and simulates SSE responses back — because some providers reject `stream: true` for certain models.

Built for local development on WSL. One TypeScript file, zero dependencies beyond Bun.

## Why

- **A4F rejects streaming** for some models (Gemini Flash reports as an "audio model"). OpenCode always uses `streamText()`. This proxy bridges the gap.
- **Rate limiting** — A4F enforces 10 RPM. The proxy queues excess requests with FIFO ordering instead of dropping them.
- **Parameter stripping** — Some upstream providers reject non-standard params like `verbosity`, `reasoningEffort`, `store`. The proxy strips them before forwarding.
- **Auto-failover** — After 3 consecutive failures on a model, automatically routes to a healthy fallback.
- **Tool call compatibility** — Injects missing `index` property in SSE `tool_calls` chunks, which the OpenAI SDK requires for function calling to work.

## Features

| Feature | Description |
|---------|-------------|
| Stream conversion | `stream:true` → `stream:false` upstream, then simulates SSE back to client |
| Rate limiter | Rolling-window RPM enforcement with FIFO queue (configurable depth) |
| Smart routing | Dynamic model routing rules, editable via dashboard |
| Auto-failover | Detects consecutive failures → auto-routes to fallback model |
| Parameter sanitization | Strips `verbosity`, `textVerbosity`, `reasoningEffort`, `reasoningSummary`, `store` |
| Token mapping | `max_completion_tokens` → `max_tokens` for upstream compatibility |
| Dashboard | Real-time web UI with RPM gauge, queue depth, model stats, latency sparklines |
| Agent control | Switch OpenCode agent models and manage routing from the browser |
| Liveness testing | One-click model health checks from the dashboard |
| Persistent stats | Request counts, latency, token usage saved to disk every 30s |

## Quick Start

```bash
# 1. Clone
git clone https://github.com/Sid8050/a4f-proxy.git
cd a4f-proxy

# 2. Configure
cp .env.example .env
# Edit .env and set your A4F_API_KEY

# 3. Run
bun run a4f-proxy.ts
```

The proxy starts on `http://127.0.0.1:4559`. Dashboard at `http://127.0.0.1:4559/dashboard`.

## Configuration

All configuration is via environment variables. See [`.env.example`](.env.example) for the full list.

| Variable | Default | Description |
|----------|---------|-------------|
| `A4F_API_KEY` | **(required)** | Your A4F API key |
| `A4F_BASE_URL` | `https://api.a4f.co` | Upstream API base URL |
| `PORT` | `4559` | Proxy listen port |
| `MAX_RPM` | `10` | Requests per minute limit |
| `MAX_QUEUE` | `50` | Max queued requests before rejecting |
| `UPSTREAM_TIMEOUT_MS` | `120000` | Upstream request timeout |
| `DATA_DIR` | `.` | Directory for `a4f-stats.json` and `a4f-routing.json` |
| `OH_MY_FILE` | *(empty)* | Path to `oh-my-opencode.json` for agent configuration |
| `OPENCODE_CONFIG` | *(empty)* | Path to `opencode.json` for model discovery |

## OpenCode Integration

Point your OpenCode provider config at the proxy:

```json
{
  "provider": {
    "a4f": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "A4F",
      "options": {
        "baseURL": "http://127.0.0.1:4559/v1",
        "apiKey": "your-a4f-api-key"
      },
      "models": {
        "gemini-3-flash-preview": {
          "id": "provider-3/gemini-3-flash-preview",
          "name": "Gemini 3 Flash (A4F)",
          "limit": { "context": 1048576, "output": 65536 }
        }
      }
    }
  }
}
```

> Use `@ai-sdk/openai-compatible` — not `@ai-sdk/openai` — to avoid the `/v1/responses` protocol error.

## Dashboard

The built-in dashboard at `/dashboard` provides:

- **Live Monitor** — RPM gauge, queue depth, total requests/tokens, RPM cooldown timer
- **Models table** — Per-model success rate, fail rate (color-coded), avg latency with sparklines
- **Queue list** — Waiting requests with model name and wait time
- **Recent logs** — Click any row to inspect request/response JSON
- **Alert banners** — Warnings for failing unrouted models with one-click auto-route

The **Brain Control** tab includes:
- Agent model switching (requires `OH_MY_FILE` config)
- Smart routing with autocomplete model suggestions
- Model liveness testing

No external CDN dependencies — all CSS and JS are inline.

## Systemd Service (WSL)

To run on boot via systemd:

```bash
# Copy the service file
cp a4f-proxy.service ~/.config/systemd/user/

# Create .env in your data directory
cp .env.example ~/.config/opencode/.env
# Edit ~/.config/opencode/.env with your actual keys

# Enable and start
systemctl --user daemon-reload
systemctl --user enable a4f-proxy
systemctl --user start a4f-proxy

# Check status
systemctl --user status a4f-proxy
```

## API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Health check with RPM/queue status |
| GET | `/dashboard` | Web UI |
| GET | `/api/stats` | Full statistics JSON |
| GET | `/api/logs` | Recent request logs |
| DELETE | `/api/logs` | Clear logs |
| GET | `/api/clear-stats` | Reset all statistics |
| GET | `/api/queue` | Current queue contents |
| GET | `/api/available-models` | All known model IDs |
| GET/POST | `/api/routing` | Get or set routing rules |
| GET/POST | `/api/agents` | Get or update agent configs |
| POST | `/api/test-model` | Test model liveness |
| POST | `/v1/chat/completions` | Proxied chat completions |
| GET | `/v1/models` | Proxied model list |

## Architecture

```
OpenCode → a4f-proxy (localhost:4559) → A4F API (api.a4f.co)
              │
              ├─ Rate Limiter (rolling window, FIFO queue)
              ├─ Param Stripper (verbosity, store, etc.)
              ├─ Dynamic Router (model A → model B)
              ├─ Stream Converter (stream:false → SSE simulation)
              ├─ Tool Call Fixer (inject missing index property)
              ├─ Auto-Failover (3 failures → fallback route)
              └─ Dashboard (localhost:4559/dashboard)
```

## Requirements

- [Bun](https://bun.sh) v1.0+
- An A4F API key (or any OpenAI-compatible upstream)

## License

MIT
