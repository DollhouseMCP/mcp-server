# Logging Configuration Guide

**Version**: 1.0
**Last Updated**: December 2026
**Purpose**: Configure, query, and read DollhouseMCP server logs

---

## Table of Contents

- [Quick Start](#quick-start)
- [How Logging Works](#how-logging-works)
- [Log Levels](#log-levels)
- [Log Categories](#log-categories)
- [Output Destinations](#output-destinations)
  - [Disk Files](#disk-files-filelogsink)
  - [In-Memory Buffer](#in-memory-buffer-memorylogsink)
  - [Browser Viewer](#browser-viewer-web-console)
- [Disk Format](#disk-format)
  - [Plain Text](#plain-text-default)
  - [JSONL](#jsonl)
- [Querying Logs](#querying-logs)
  - [MCP Tool: query_logs](#mcp-tool-query_logs)
  - [Hosted console logs](#hosted-console-logs)
  - [HTTP Viewer Endpoints](#http-viewer-endpoints)
  - [Command-Line](#command-line-grep-jq)
- [Correlation IDs](#correlation-ids)
- [Automatic Redaction](#automatic-redaction)
- [Environment Variable Reference](#environment-variable-reference)
- [Example Configurations](#example-configurations)
- [Operational Logging in Production](#operational-logging-in-production)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

Logging works out of the box with zero configuration. By default the server logs to `~/.dollhouse/logs/` at the `info` level using plain text format.

**1. Set the log level** (optional — defaults to `info`):

```bash
export LOG_LEVEL=debug
```

**2. Check your log files:**

```bash
ls ~/.dollhouse/logs/
# application-2026-02-11.log
# security-2026-02-11.log
# performance-2026-02-11.log
# telemetry-2026-02-11.log
```

**3. Enable the browser viewer** (optional; see [availability](#browser-viewer-web-console) for HTTP mode):

```bash
export DOLLHOUSE_WEB_CONSOLE=true
# Open http://dollhouse.localhost:41715 and click the Logs tab
```

**4. Query logs via MCP:**

```
query_logs category="security" level="warn"
```

> **Note on `~` expansion**: The default `DOLLHOUSE_LOG_DIR` is `~/.dollhouse/logs/`. The `~` is expanded at runtime via `os.homedir()` (Node.js), which resolves to:
> - **Linux**: `/home/<user>/.dollhouse/logs/`
> - **macOS**: `/Users/<user>/.dollhouse/logs/`
> - **Windows**: `C:\Users\<user>\.dollhouse\logs\`
>
> You can override this entirely by setting `DOLLHOUSE_LOG_DIR` to an absolute path (e.g., `/var/log/dollhouse/`). The `~` prefix is only expanded if the path starts with `~`; absolute paths are used as-is.

---

## How Logging Works

All server subsystems emit structured log entries that flow through a central `LogManager`, which routes them to three output destinations:

```
┌──────────────────────┐
│   Server Systems     │
│                      │
│  MCPLogger           │
│  SecurityMonitor     │
│  SecurityTelemetry   │    ┌───────────────────┐
│  SecurityAuditor     │───▶│    LogManager      │
│  PerformanceMonitor  │    │                    │
│  ElementEvent-       │    │  Level filtering   │
│    Dispatcher        │    │  Size enforcement  │
│  OperationalTelemetry│    │  Flush scheduling  │
│  FileLockManager     │    └─────┬───┬───┬──────┘
│  DefaultElement-     │          │   │   │
│    Provider          │          ▼   ▼   ▼
│  LRUCache            │   ┌────┐ ┌────┐ ┌────────┐
│  StateChangeNotifier │   │Disk│ │Mem │ │Browser │
│  TriggerMetrics-     │   │    │ │    │ │Viewer  │
│    Tracker           │   └────┘ └────┘ └────────┘
└──────────────────────┘
```

**Flush strategy**: Security `warn`/`error` entries trigger an immediate flush (rate-limited to 50/second — excess entries fall back to the normal buffered path). All other entries are buffered — a flush occurs when the buffer reaches 100 entries or every 5 seconds, whichever comes first. Graceful shutdown flushes all pending entries before the process exits.

---

## Log Levels

| Level | Priority | Description | Example |
|-------|----------|-------------|---------|
| `debug` | 0 | Verbose diagnostics | Cache eviction, lock timing, element load start |
| `info` | 1 | Normal operations | Element loaded, state change, telemetry checkpoint |
| `warn` | 2 | Recoverable issues | Cache >90% full, lock timeout, entry truncated |
| `error` | 3 | Failures requiring attention | Path traversal blocked, element save error |

`LOG_LEVEL` sets the minimum level — entries below this level are discarded before reaching any sink. Setting `LOG_LEVEL=warn` shows only `warn` and `error` entries.

---

## Log Categories

| Category | Purpose | Key Sources | Retention |
|----------|---------|-------------|-----------|
| `application` | General server operations | MCPLogger, ElementEventDispatcher, StateChangeNotifier | 30 days |
| `security` | Security events and audit trail | SecurityMonitor, SecurityTelemetry, SecurityAuditor | 7 days |
| `performance` | Metrics, cache, and contention | PerformanceMonitor, FileLockManager, LRUCache, DefaultElementProvider | 30 days |
| `telemetry` | Installation health | OperationalTelemetry, TriggerMetricsTracker | 30 days |

> Telemetry log entries record server health metrics — see the [Telemetry Guide](telemetry.md) for privacy controls and opt-in details.

Each category gets its own file on disk and its own in-memory queue with independent capacity.

---

## Output Destinations

### Disk Files (FileLogSink)

Log files are written to disk automatically. This is the durable store — in-memory buffers are lost on restart, but disk files persist.

**Directory**: `~/.dollhouse/logs/` by default, created automatically with `0700` permissions (owner-only access).

**Platform-specific paths:**

| Platform | Default Path |
|----------|-------------|
| Linux | `/home/<user>/.dollhouse/logs/` |
| macOS | `/Users/<user>/.dollhouse/logs/` |
| Windows | `C:\Users\<user>\.dollhouse\logs\` |

**File naming**: `{category}-{YYYY-MM-DD}[.{seq}]{.log|.jsonl}`

```
~/.dollhouse/logs/
├── application-2026-02-11.log
├── security-2026-02-11.log
├── performance-2026-02-11.log
├── telemetry-2026-02-11.log
└── security-2026-02-10.log
```

**Rotation**:
- **Date-based**: A new file is created at UTC midnight each day.
- **Size-based**: When a file exceeds 100 MB (default), a sequence suffix is appended: `application-2026-02-11.1.log`, `application-2026-02-11.2.log`, etc.

**Retention**: Expired files are automatically cleaned up on startup and once every 24 hours. Security logs are retained for 7 days by default; all other categories for 30 days. Set `DOLLHOUSE_LOG_SECURITY_RETENTION_DAYS` to a higher value for compliance deployments.

**Environment variables:**

| Variable | Default | Description |
|----------|---------|-------------|
| `DOLLHOUSE_LOG_DIR` | `~/.dollhouse/logs/` | Log file directory |
| `DOLLHOUSE_LOG_FORMAT` | `text` | Disk format: `text` or `jsonl` |
| `DOLLHOUSE_LOG_RETENTION_DAYS` | `30` | Retention for non-security logs (days) |
| `DOLLHOUSE_LOG_SECURITY_RETENTION_DAYS` | `7` | Retention for security logs (days) — increase for compliance deployments |
| `DOLLHOUSE_LOG_FILE_MAX_SIZE` | `104857600` | Max file size before rotation (bytes, default 100 MB) |
| `DOLLHOUSE_LOG_MAX_FILES_PER_CATEGORY` | `100` | Max rotated files per category; oldest deleted first (`0` = disabled) |
| `DOLLHOUSE_LOG_MAX_DIR_SIZE_BYTES` | `0` | Total log directory size cap in bytes; oldest deleted by mtime (`0` = disabled) |

### In-Memory Buffer (MemoryLogSink)

The in-memory buffer stores recent entries in four ring-buffer queues — one per category. This is what `query_logs` searches against.

| Queue | Default Capacity |
|-------|-----------------|
| `application` | 5,000 entries |
| `security` | 3,000 entries |
| `performance` | 2,000 entries |
| `telemetry` | 1,000 entries |

When a queue reaches capacity, the oldest entry is evicted to make room. These entries are **lost on restart** — use disk files for historical data.

**Environment variables:**

| Variable | Default | Description |
|----------|---------|-------------|
| `DOLLHOUSE_LOG_MEMORY_APP_CAPACITY` | `5000` | Application queue capacity |
| `DOLLHOUSE_LOG_MEMORY_SECURITY_CAPACITY` | `3000` | Security queue capacity |
| `DOLLHOUSE_LOG_MEMORY_PERF_CAPACITY` | `2000` | Performance queue capacity |
| `DOLLHOUSE_LOG_MEMORY_TELEMETRY_CAPACITY` | `1000` | Telemetry queue capacity |

### Browser Viewer (Web Console)

The management console at `http://dollhouse.localhost:41715` includes a real-time log viewer under the **Logs** tab. For stdio mode it is enabled by default via `DOLLHOUSE_WEB_CONSOLE=true`.

In HTTP mode, the management console on port `41715` starts only when `DOLLHOUSE_HTTP_WEB_CONSOLE` is on and sign-in is disabled or single-user (the `local` provider, or the embedded provider with only `trivial-consent`). With enabled multi-user sign-in or the setting off, it does not start and `open_portfolio_browser` returns an error. The `/ui` web console is a separate console, served only where it is enabled for the deployment.

**API Endpoints (on port 41715):**

| Path | Method | Description |
|------|--------|-------------|
| `/api/logs` | GET | JSON query endpoint (same filters as `query_logs`) |
| `/api/logs/stream` | GET | Server-Sent Events (SSE) stream — real-time entries |
| `/api/logs/stats` | GET | Queue sizes and capacities |
| `/api/health` | GET | Health check — uptime, sink stats, SSE client counts |

**Features**: Virtual-scrolling log viewer (10K entry buffer), color-coded log levels, category/level/source filters, text search, pause/resume streaming, expandable entry detail, automatic backfill on connect.

**Environment variables:**

| Variable | Default | Description |
|----------|---------|-------------|
| `DOLLHOUSE_WEB_CONSOLE` | `true` | Enable the unified web console (logs + metrics) |
| `DOLLHOUSE_LOG_VIEWER` | `false` | **Deprecated** — use `DOLLHOUSE_WEB_CONSOLE` instead |
| `DOLLHOUSE_LOG_VIEWER_PORT` | `9100` | **Deprecated** — console uses port 41715 |

---

## Disk Format

### Plain Text (default)

File extension: `.log`

Format:
```
[timestamp] [LEVEL] [Source] [correlationId?] message
  key: value
  key: value

```

Example:
```
[2026-02-11 14:32:01.123] [INFO] [MCPLogger] Server initialized
  version: 1.9.20

[2026-02-11 14:32:01.456] [WARN] [SecurityMonitor] [1707654321000-a1b2c3d4] [RATE_LIMIT] Rate limit threshold approaching
  eventType: RATE_LIMIT
  severity: MEDIUM
  sourceComponent: RequestHandler

[2026-02-11 14:32:02.789] [ERROR] [ElementEventDispatcher] [1707654321000-a1b2c3d4] element:save:error [persona:MyPersona]
  Error: EACCES: permission denied
    at Object.openSync (fs.js:498:3)
    at writeFileSync (fs.js:1524:35)
```

### JSONL

File extension: `.jsonl`

One JSON object per line with abbreviated field names for compactness:

| Full Name | JSONL Key |
|-----------|-----------|
| `id` | `id` |
| `timestamp` | `ts` |
| `level` | `level` |
| `category` | `cat` |
| `source` | `src` |
| `message` | `msg` |
| `data` | `data` |
| `error` | `error` |
| `correlationId` | `correlationId` |

Example:
```json
{"id":"LOG-1707654321000-0","ts":"2026-02-11T14:32:01.123Z","level":"info","cat":"application","src":"MCPLogger","msg":"Server initialized","data":{"version":"1.9.20"}}
{"id":"LOG-1707654321000-1","ts":"2026-02-11T14:32:01.456Z","level":"warn","cat":"security","src":"SecurityMonitor","msg":"[RATE_LIMIT] Rate limit threshold approaching","correlationId":"1707654321000-a1b2c3d4"}
```

> **Recommendation**: Use `text` format for human reading and `jsonl` for automation, `jq` queries, and log aggregation pipelines.

---

## Querying Logs

### MCP Tool: `query_logs`

The `query_logs` tool searches the in-memory buffer. All filters are optional and applied conjunctively (AND logic). Results are sorted newest-first.

**Parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `category` | `string` | Filter by category: `application`, `security`, `performance`, `telemetry`, or `all` (default) |
| `level` | `string` | Minimum level: `debug`, `info`, `warn`, `error` |
| `source` | `string` | Substring match on source name (case-insensitive) |
| `message` | `string` | Substring match on message text (case-insensitive) |
| `since` | `string` | ISO 8601 timestamp — entries after this time |
| `until` | `string` | ISO 8601 timestamp — entries before this time |
| `correlationId` | `string` | Exact match on correlation ID |
| `limit` | `number` | Max results (1–500, default 50) |
| `offset` | `number` | Skip N results for pagination (default 0) |

**Example queries:**

```
# Recent security warnings
query_logs category="security" level="warn"

# Errors from a specific source
query_logs level="error" source="FileLockManager"

# All entries for a specific request
query_logs correlationId="1707654321000-a1b2c3d4"

# Performance entries in the last hour
query_logs category="performance" since="2026-02-11T13:00:00Z"
```

> **Note**: `query_logs` searches only the in-memory buffer — it covers recent activity (typically the last few hours depending on volume). For production debugging of past events, query the disk files directly using `grep` or `jq` (see [Command-Line](#command-line-grep-jq)).

### Hosted console logs

In the hosted `/ui` console, **Logs** shows your own entries across sessions. Choose **Load older logs** to add up to 100 older matches above the current view, or press **Page Up** at the top of the list. The count shows how many matches you have loaded. **End of history** means you have reached the oldest matching entry still in the [in-memory buffer](#in-memory-buffer-memorylogsink).

Changing a filter restarts the search across all retained entries. **After** and **Before** use your local time and exclude entries exactly at either boundary.

For API clients, start with a request such as `GET /api/v1/me/logs?level=warn&category=application&limit=100`. Results are newest first. The API defaults to 200 entries and caps each response at 500.

- **History** — Send `page.next_cursor` as `cursor` on the next request. Stop when `page.has_more` is false.
- **Live updates** — Keep the first page's `page.tail_cursor` separately. Send it as `cursor` to retrieve newer entries. Advance it only when the response supplies a new tail cursor. Follow `page.next_cursor` to catch up after a burst.
- **Filters** — Repeat the same `level`, `category`, `source`, `message`, `session_id`, `correlation_id`, `since` and `until` values on each request. Use ISO 8601 timestamps with a time zone.
- **Recovery** — Cursors are specific to the user, filters and running server process. If the server returns HTTP 400 with `invalid_cursor`, start again without a cursor.

### HTTP Viewer Endpoints

When the [management console is running](#browser-viewer-web-console):

```bash
# JSON query (same parameters as query_logs)
curl "http://127.0.0.1:41715/api/logs?category=security&level=warn&limit=10"

# SSE stream with filters (-N disables output buffering for real-time streaming)
curl -N "http://127.0.0.1:41715/api/logs/stream?category=security&level=error"

# Health check
curl "http://127.0.0.1:41715/api/health"
```

### Command-Line (grep, jq)

**Plain text files:**

```bash
# Find all errors
grep '^\[.*\] \[ERROR\]' ~/.dollhouse/logs/application-2026-02-11.log

# Find entries with a specific correlation ID
grep 'a1b2c3d4' ~/.dollhouse/logs/security-2026-02-11.log

# Tail security logs in real time
tail -f ~/.dollhouse/logs/security-$(date -u +%Y-%m-%d).log
```

**JSONL files:**

```bash
# Filter errors
cat ~/.dollhouse/logs/application-2026-02-11.jsonl | jq 'select(.level == "error")'

# Find entries by correlation ID
cat ~/.dollhouse/logs/security-2026-02-11.jsonl | jq 'select(.correlationId == "1707654321000-a1b2c3d4")'

# Count entries by level
cat ~/.dollhouse/logs/application-2026-02-11.jsonl | jq -s 'group_by(.level) | map({level: .[0].level, count: length})'

# Extract messages from warnings
cat ~/.dollhouse/logs/performance-2026-02-11.jsonl | jq 'select(.level == "warn") | .msg'
```

---

## Correlation IDs

Every MCP tool call is assigned a unique correlation ID with the format `{timestamp}-{randomHex}` (e.g., `1707654321000-a1b2c3d4`). All log entries produced while handling that request share the same correlation ID, making it easy to trace a complete request lifecycle.

**Tracing a request:**

1. Find the entry you're interested in — note its `correlationId`:
   ```
   [2026-02-11 14:32:02.789] [ERROR] [ElementEventDispatcher] [1707654321000-a1b2c3d4] element:save:error [persona:MyPersona]
   ```

2. Query all entries with that ID:
   ```
   query_logs correlationId="1707654321000-a1b2c3d4"
   ```

3. Review the full timeline — from request start through each subsystem to completion:
   ```
   14:32:01.000 [INFO]  [MCPLogger]               Request received: create_element
   14:32:01.100 [DEBUG] [FileLockManager]          Lock acquired: persona/MyPersona
   14:32:02.789 [ERROR] [ElementEventDispatcher]   element:save:error [persona:MyPersona]
   14:32:02.800 [DEBUG] [FileLockManager]          Lock released: persona/MyPersona
   ```

> **Note**: Background tasks (cleanup timers, retention enforcement) run outside any request context and may not have a correlation ID.

---

## Automatic Redaction

Sensitive data is redacted **before** it reaches any sink — all three destinations (disk, memory, browser viewer) see the sanitized version.

**Field-name matching** (exact, case-insensitive):
`password`, `token`, `secret`, `key`, `authorization`, `auth`, `credential`, `private`, `session`, `cookie`

**Substring patterns** (matches anywhere in field name):
`api_key`, `apikey`, `access_token`, `refresh_token`, `client_secret`, `client_id`, `bearer`, `oauth`

**Message patterns** (regex-based):
- Key-value: `token=abc123` → `token=[REDACTED]`
- Bearer tokens: `Bearer eyJhbG...` → `Bearer [REDACTED]`
- API keys: `sk-proj-abc123` → `sk-[REDACTED]`

If you see `[REDACTED]` in your logs, this is expected and intentional. The original sensitive values are never written to any log destination.

---

## Environment Variable Reference

| Variable | Default | Description |
|----------|---------|-------------|
| **General** | | |
| `LOG_LEVEL` | `info` | Minimum log level: `debug`, `info`, `warn`, `error` |
| `DOLLHOUSE_LOG_DIR` | `~/.dollhouse/logs/` | Log file directory (`~` expanded via `os.homedir()`) |
| `DOLLHOUSE_LOG_FORMAT` | `text` | Disk format: `text` or `jsonl` |
| **Disk** | | |
| `DOLLHOUSE_LOG_RETENTION_DAYS` | `30` | Retention for non-security logs (days) |
| `DOLLHOUSE_LOG_SECURITY_RETENTION_DAYS` | `7` | Retention for security logs (days) |
| `DOLLHOUSE_LOG_FILE_MAX_SIZE` | `104857600` | Max file size before rotation (bytes, 100 MB) |
| `DOLLHOUSE_LOG_MAX_FILES_PER_CATEGORY` | `100` | Max rotated files per category (`0` = disabled) |
| `DOLLHOUSE_LOG_MAX_DIR_SIZE_BYTES` | `0` | Total log dir size cap in bytes (`0` = disabled) |
| **Flush** | | |
| `DOLLHOUSE_LOG_FLUSH_INTERVAL_MS` | `5000` | Periodic flush interval (milliseconds) |
| `DOLLHOUSE_LOG_BUFFER_SIZE` | `100` | Buffer threshold — flush when this many entries buffered |
| `DOLLHOUSE_LOG_IMMEDIATE_FLUSH_RATE` | `50` | Max immediate flushes per second (security warn/error) |
| **Memory** | | |
| `DOLLHOUSE_LOG_MEMORY_CAPACITY` | `5000` | Legacy total memory capacity (unused when per-category vars are set) |
| `DOLLHOUSE_LOG_MEMORY_APP_CAPACITY` | `5000` | Application queue capacity |
| `DOLLHOUSE_LOG_MEMORY_SECURITY_CAPACITY` | `3000` | Security queue capacity |
| `DOLLHOUSE_LOG_MEMORY_PERF_CAPACITY` | `2000` | Performance queue capacity |
| `DOLLHOUSE_LOG_MEMORY_TELEMETRY_CAPACITY` | `1000` | Telemetry queue capacity |
| **Entry Size** | | |
| `DOLLHOUSE_LOG_MAX_ENTRY_SIZE` | `16384` | Max serialized entry size (bytes, 16 KB); oversized `data` is truncated |
| **Web Console** | | |
| `DOLLHOUSE_WEB_CONSOLE` | `true` | Enable the management console in stdio mode (logs + metrics on port 41715); HTTP availability follows `DOLLHOUSE_HTTP_WEB_CONSOLE` and the sign-in configuration |
| `DOLLHOUSE_LOG_VIEWER` | `false` | **Deprecated** — use `DOLLHOUSE_WEB_CONSOLE` instead |
| `DOLLHOUSE_LOG_VIEWER_PORT` | `9100` | **Deprecated** — console uses port 41715 |

---

## Example Configurations

### 1. Development

Verbose logging with the browser viewer enabled for real-time monitoring.

```bash
export LOG_LEVEL=debug
export DOLLHOUSE_LOG_FORMAT=text
export DOLLHOUSE_LOG_VIEWER=true
```

### 2. Production

Standard production settings — `info` level, machine-readable format, default retention.

```bash
export LOG_LEVEL=info
export DOLLHOUSE_LOG_FORMAT=jsonl
```

### 3. High-Volume / Constrained Disk

Reduce noise and disk usage for busy servers or limited storage.

```bash
export LOG_LEVEL=warn
export DOLLHOUSE_LOG_FORMAT=jsonl
export DOLLHOUSE_LOG_FILE_MAX_SIZE=52428800         # 50 MB rotation
export DOLLHOUSE_LOG_RETENTION_DAYS=7
export DOLLHOUSE_LOG_SECURITY_RETENTION_DAYS=30
```

> **See also**: Large log directories can compound startup variability alongside large memory portfolios. See [Memory System — Startup Performance](memory-system.md#startup-performance) for guidance on diagnosing and tuning startup with many auto-load memories.

### 4. Security Audit Focus

Extended security retention with a larger in-memory security buffer.

```bash
export LOG_LEVEL=info
export DOLLHOUSE_LOG_SECURITY_RETENTION_DAYS=365
export DOLLHOUSE_LOG_MEMORY_SECURITY_CAPACITY=10000
```

### 5. Claude Desktop

Add environment variables to your Claude Desktop `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "dollhousemcp": {
      "command": "node",
      "args": ["path/to/dollhousemcp/dist/index.js"],
      "env": {
        "LOG_LEVEL": "info",
        "DOLLHOUSE_LOG_FORMAT": "jsonl",
        "DOLLHOUSE_LOG_VIEWER": "true"
      }
    }
  }
}
```

---

## Operational Logging in Production

This section covers logging for hosted deployments — where logs land on the host, how to rotate them, how to ship them somewhere durable, and how to correlate a user's report to a specific request.

For the [Production Hosting Runbook](./production-hosting-runbook.md) deploy shapes (container behind Caddy, bare binary with systemd, Cloudflare Tunnel), the in-process logging story is unchanged — the server still writes structured logs to `DOLLHOUSE_LOG_DIR` and serves them via the in-memory buffer + browser viewer. What changes is the operator's view of those logs and how they get off the host for retention and search.

### Where logs land

Two log streams exist on every deployment:

1. **In-process category logs** — written by `LogManager` to `DOLLHOUSE_LOG_DIR` as `application-YYYY-MM-DD.log`, `security-YYYY-MM-DD.log`, etc. These are the structured logs you query via `query_logs` and the browser viewer.
2. **Process stdout/stderr** — boot messages, uncaught errors, third-party library output. These bypass `LogManager` and are captured by whatever process supervisor is running the server.

Where each lands per deployment shape:

| Deployment | Category logs (`DOLLHOUSE_LOG_DIR`) | stdout/stderr |
|---|---|---|
| Container (Path A) | Inside the container at `/home/node/.dollhouse/logs/`. Mount out via volume `./logs:/home/node/.dollhouse/logs` to expose on the host. | `docker compose logs dollhousemcp` — captured by Docker's log driver. |
| Bare binary with systemd (Path B) | `/var/log/dollhousemcp/` (set explicitly via `DOLLHOUSE_LOG_DIR` in the env file). | `/var/log/dollhousemcp/server.log` + `server.err` (set via `StandardOutput=append:` in the systemd unit), plus `journalctl -u dollhousemcp`. |
| Cloudflare Tunnel | Same as Path A or B (tunnel doesn't change log locations). Cloudflare also captures edge-level access logs via Logpush (paid feature). | Same as Path A or B. |

### Rotation

The category logs rotate themselves — by default once per day or once a file exceeds `DOLLHOUSE_LOG_FILE_MAX_SIZE` (100 MB). Retention is bounded by `DOLLHOUSE_LOG_RETENTION_DAYS` (30 days default; 7 for security logs). You don't need an external rotation tool for these.

The supervisor-captured stream is your responsibility:

- **Hosted Docker helper**: generated hosted Compose files set per-service
  Docker `json-file` rotation by default: `max-size: "25m"` and
  `max-file: "5"`. Override with `DOLLHOUSE_HOSTED_DOCKER_LOG_MAX_SIZE` and
  `DOLLHOUSE_HOSTED_DOCKER_LOG_MAX_FILE` before `render`, `install`, or
  `update`.
- **Manual Docker**: configure log driver rotation in `daemon.json` or
  per-service in compose:
  ```yaml
  dollhousemcp:
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "10"
  ```
- **systemd / journald**: journald rotates by `SystemMaxUse=` in `journald.conf` (default 4 GB or 10% of disk, whichever is smaller). The `StandardOutput=append:/var/log/dollhousemcp/server.log` path needs logrotate. See the example in [Production Hosting Runbook → B.6](./production-hosting-runbook.md#b6-log-rotation).

### Shipping logs off-host

For anything beyond a hobbyist single-host deploy, ship the category logs to a durable log host. Why ship:

- **Disk doesn't grow unbounded.** Retention bounds are local; off-host you can keep more.
- **Search across restarts.** Container or systemd restarts can lose in-memory buffer state; the disk files survive but searching them requires SSH access.
- **Cross-host correlation.** Multi-replica deploys produce per-host log streams; a central log host gives you one searchable view.
- **Independent of the deploy.** If the deploy is down, the logs from before the outage are still queryable.

#### Option 1: Better Stack (formerly Logtail)

Free tier handles ~1 GB/month. Follow Better Stack's "Vector source" setup — they ship a docker image and bare-host script that tail a directory and forward to their hosted Loki. Point the agent at either:

- Container: the host-mounted `./logs` directory (requires you to mount `./logs:/home/node/.dollhouse/logs` on the dollhousemcp service)
- Bare binary: `/var/log/dollhousemcp/` directly

The agent image and config flags drift; follow [betterstack.com/docs/logs](https://betterstack.com/docs/logs/) for current details.

#### Option 2: Grafana Cloud (free tier)

Loki + Promtail (`grafana/promtail`). Promtail tails the log directory and ships entries to a hosted Loki instance. Same mount pattern as Better Stack. Free tier is 50 GB/month logs + 14-day retention — usually enough for a small deploy. Follow [grafana.com/docs/loki/latest/send-data/promtail/](https://grafana.com/docs/loki/latest/send-data/promtail/) for current config.

#### Option 3: Self-hosted Loki / Elastic / Vector

Same shipping agents (Promtail / Fluent Bit / Vector) pointed at your own Loki or Elasticsearch instance. Worthwhile only if you already operate one — running a logging stack for a single MCP deploy is overkill.

#### What NOT to ship

The `security-*.log` files contain `[REDACTED]` markers where the LogManager has already stripped Bearer tokens, passwords, etc. The redaction is conservative but not exhaustive — review your specific deployment for any custom fields before shipping security logs to a third-party host. The `application-*.log` and `performance-*.log` files are generally safer; `telemetry-*.log` is by design upload-able (it's what `DOLLHOUSE_TELEMETRY_ENABLED=true` would send anyway).

### Correlating a user complaint to a request

When a user says "it broke at 3:42pm," the fastest path to root cause:

1. **Get the user's session ID** if you can. The web console exposes it; MCP clients usually have a `Mcp-Session-Id` header you can ask the user to copy.
2. **Search by correlation ID.** Every MCP request gets a UUID `correlationId` that flows through every log entry for that request (handler entry/exit, downstream service calls, errors). See [Correlation IDs](#correlation-ids) above for the format.
3. **If you only have a timestamp**, narrow by `traceTime`:
   ```bash
   # Container
   docker compose exec dollhousemcp grep -E "2026-05-15T19:4[0-5]" /home/node/.dollhouse/logs/application-2026-05-15.log

   # Bare-binary
   grep -E "2026-05-15T19:4[0-5]" /var/log/dollhousemcp/application-2026-05-15.log
   ```
4. **For shipped logs**, use the log host's query UI — Better Stack and Grafana Cloud both support time-range + free-text search.

### Common production debug scenarios

**"Sign-in started but never completed."** The user reached the consent page but didn't get a token. Search the `security` log for entries tagged `auth.social.identity_changed`, `auth.callback`, or the user's GitHub username/email. Common causes: GitHub OAuth callback URL mismatch (the user's browser saw a different hostname than `DOLLHOUSE_PUBLIC_BASE_URL`), or the user's GitHub account doesn't expose a verified primary email.

**"MCP client says 401 immediately."** Check the `application` log for the request's correlation ID. If you don't see the request at all, the token never made it past the load balancer (allowed-hosts check, missing Authorization header, etc.). If you see it and a "Bearer token invalid" message, the token expired or was issued under a different JWKS `kid` (after a key rotation).

**"All users got logged out simultaneously."** Check `security` / `application` logs for `[EmbeddedAuthorizationServer] mode-switch detected; OAuth state cleared, cookie secret rotated` — that's the diagnostic for the deliberate-invalidation behavior triggered by an env-var change (e.g., `DOLLHOUSE_AUTH_METHODS` was modified). If absent, check the JWKS endpoint (`curl https://your-host/jwks`) and compare the published `kid` against what's in `auth_signing_keys`; a mismatch indicates a botched rotation.

**"Server became unresponsive."** Check `performance` log for memory snapshots leading up to the incident. Look at the last `/healthz` response time — if it climbed steadily, that's a memory pressure or DB-pool exhaustion shape. Check `application` log for a flood of one type of error around the same time.

**"Postgres connection errors after a deploy."** Check the application log for `[Database] connection refused` — usually means a password rotation that didn't roll all the way through, or a migration that's holding a long lock. `docker compose exec postgres psql -U dollhouse -d dollhousemcp -c "SELECT * FROM pg_stat_activity WHERE state != 'idle'"` shows in-flight queries.

### Alerting

Practical alerts for a small deploy:

| Alert | Trigger | Why |
|---|---|---|
| Uptime | External probe on `/healthz` fails for 60s | Server is down or unreachable |
| Readiness | External probe on `/readyz` returns 503 for 5 min | Stuck mid-migration, bootstrap incomplete, DB unreachable |
| Auth failure rate | More than 10 `401`s per minute over 5 min | Possible credential-stuffing or token-invalidation event |
| 5xx rate | `/mcp` 5xx > 5% of requests over 5 min | Server-side error spike — investigate the application log |
| Disk usage | Host disk > 80% | Postgres growth + log retention; either compact or extend |
| Cert renewal | Caddy / certbot last-renewal > 80 days old | Renewal pipeline broken; cert will expire |

The log-shipping hosts (Better Stack, Grafana Cloud) all support log-pattern-based alerts. The uptime/readiness probe is best served by an independent service (UptimeRobot, Healthchecks.io, the log host's synthetics) — alerting from the same host that's monitoring itself is the classic "alarm is broken when you most need it."

---

## Troubleshooting

### No log files appearing

**Cause**: The log directory doesn't exist or the process lacks write permissions.
**Solution**: Check that `DOLLHOUSE_LOG_DIR` (or the default `~/.dollhouse/logs/`) is writable. The directory is created automatically with `0700` permissions, but parent directories must already exist. If using a custom path, verify it with `ls -la`.

### `query_logs` returns empty results

**Cause**: The in-memory buffer has been cleared (server restart) or entries were evicted from the ring buffer.
**Solution**: The memory buffer is volatile. After a restart, queries will only show entries logged since startup. For historical data, search the disk files directly using `grep` or `jq`.

### Log files growing too large

**Cause**: High log volume with `debug` level, a large `DOLLHOUSE_LOG_FILE_MAX_SIZE`, or an absent directory size cap.
**Solution**: Raise `LOG_LEVEL` to `info` or `warn`. Reduce `DOLLHOUSE_LOG_FILE_MAX_SIZE` (default 100 MB) to trigger rotation sooner. Shorten `DOLLHOUSE_LOG_RETENTION_DAYS` and `DOLLHOUSE_LOG_SECURITY_RETENTION_DAYS`. For high-throughput deployments, set `DOLLHOUSE_LOG_MAX_DIR_SIZE_BYTES` to an absolute byte cap (e.g., `1073741824` for 1 GB) or `DOLLHOUSE_LOG_MAX_FILES_PER_CATEGORY` to limit rotated file count.

### Browser viewer not loading

**Cause**: The management console is disabled or unavailable under the HTTP sign-in configuration, or the port is in use.
**Solution**: In stdio mode, ensure `DOLLHOUSE_WEB_CONSOLE=true` is set (default). In HTTP mode, check the [availability rules](#browser-viewer-web-console); with multi-user sign-in, use MCP log queries or, where it is enabled, the separate `/ui` web console. When the management console is available, check that port 41715 is not already in use: `lsof -i :41715`. It binds to `127.0.0.1` only — access it from the same machine. Its Logs tab provides real-time log streaming.

### `[REDACTED]` appearing in log data

**Cause**: The automatic redaction system detected a sensitive field name or message pattern.
**Solution**: This is intentional — sensitive data (tokens, passwords, API keys) is never written to logs. If a non-sensitive field is being redacted, check whether its name matches one of the [redaction patterns](#automatic-redaction). Rename the field to avoid false positives.

### "Backpressure: N entries evicted" warning

**Cause**: Log entries are being produced faster than they can be flushed. The buffer filled up and older entries were evicted.
**Solution**: Increase `DOLLHOUSE_LOG_BUFFER_SIZE` (default 100) or decrease `DOLLHOUSE_LOG_FLUSH_INTERVAL_MS` (default 5000 ms) for more frequent flushing. Alternatively, raise `LOG_LEVEL` to reduce the volume of entries.

### Entry truncated warning

**Cause**: A log entry's serialized size exceeded `DOLLHOUSE_LOG_MAX_ENTRY_SIZE` (default 16 KB). The `data` field was replaced with a truncation marker.
**Solution**: Increase `DOLLHOUSE_LOG_MAX_ENTRY_SIZE` if you need to log large payloads. Alternatively, reduce the size of data being passed to log calls.

### Multiple server instances sharing a log directory

**Cause**: `FileLogSink` has no inter-process locking. On startup and at each UTC midnight rollover, each instance scans the log directory to find the highest existing sequence number. If two instances run concurrently with the same log directory, both scans may return the same max sequence, and both instances will then write to the same file — mixing data from two processes and bypassing the per-file size rotation.

**Solution**: Give each server instance its own log directory:

```bash
# Instance A
DOLLHOUSE_LOG_DIR=~/.dollhouse/logs/instance-a/

# Instance B
DOLLHOUSE_LOG_DIR=~/.dollhouse/logs/instance-b/
```

The scan is O(n) over files in the directory and runs at most once per category per calendar day (on process start or UTC midnight rollover). For deployments generating large numbers of rotated files, set `DOLLHOUSE_LOG_MAX_FILES_PER_CATEGORY` (default `100`) to keep the directory small and the scan fast.

---

## See Also

- [Configuration Basics](configuration-basics.md) — general server configuration
- [Environment Variables Reference](../reference/environment-vars.md) — complete env var listing
- [Telemetry Guide](telemetry.md) — operational telemetry privacy and controls
- [Troubleshooting Guide](troubleshooting.md) — general server troubleshooting
- [Logging Design Document](../LOGGING-DESIGN.md) — internal architecture and RFC
- [Memory System — Startup Performance](memory-system.md#startup-performance) — large-portfolio startup tuning and `get_build_info` diagnostics
