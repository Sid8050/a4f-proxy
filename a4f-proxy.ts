// a4f-proxy: OpenAI-compatible streaming proxy with rate limiting & dashboard
// Converts stream:true → stream:false → SSE for providers that reject streaming.
// Built for OpenCode + A4F, but works with any OpenAI-compatible upstream.
// Run: bun run a4f-proxy.ts

const A4F_API_KEY = Bun.env.A4F_API_KEY;
if (!A4F_API_KEY) {
  console.error("FATAL: A4F_API_KEY environment variable is required.");
  process.exit(1);
}

const A4F_BASE = Bun.env.A4F_BASE_URL ?? "https://api.a4f.co";
const PORT = parseInt(Bun.env.PORT ?? "4559", 10);
const MAX_RPM = parseInt(Bun.env.MAX_RPM ?? "10", 10);
const WINDOW_MS = 60_000;
const MAX_QUEUE = parseInt(Bun.env.MAX_QUEUE ?? "50", 10);
const UPSTREAM_TIMEOUT_MS = parseInt(Bun.env.UPSTREAM_TIMEOUT_MS ?? "120000", 10);

const DATA_DIR = Bun.env.DATA_DIR ?? ".";
const STATS_FILE = `${DATA_DIR}/a4f-stats.json`;
const ROUTING_FILE = `${DATA_DIR}/a4f-routing.json`;
const OH_MY_FILE = Bun.env.OH_MY_FILE ?? "";
const OPENCODE_CONFIG = Bun.env.OPENCODE_CONFIG ?? "";

// Dynamic routing rules: requested_id -> routed_id
let routingRules: Record<string, string> = {};
let ohMyConfig: any = null;

async function loadRouting() {
  try {
    const file = Bun.file(ROUTING_FILE);
    if (await file.exists()) {
      routingRules = await file.json();
    } else {
      routingRules = {
        "provider-7/claude-haiku-4-5-20251001-HIDDEN": "provider-3/gemini-3-flash-preview",
        "provider-7/claude-opus-4-5-20251101-HIDDEN": "provider-3/gpt-5.2",
        "provider-7/claude-opus-4-6-HIDDEN": "provider-3/gpt-5.2",
        "provider-7/claude-sonnet-4-5-20250929-HIDDEN": "provider-3/gpt-5.2",
      };
      await saveRouting();
    }
  } catch (e) { console.error("Failed to load routing", e); }
}

async function loadOhMy() {
  if (!OH_MY_FILE) return;
  try {
    const file = Bun.file(OH_MY_FILE);
    if (await file.exists()) {
      ohMyConfig = await file.json();
    }
  } catch (e) { console.error("Failed to load oh-my config", e); }
}

async function saveOhMy() {
  if (!OH_MY_FILE) return;
  try {
    await Bun.write(OH_MY_FILE, JSON.stringify(ohMyConfig, null, 2));
  } catch (e) { console.error("Failed to save oh-my config", e); }
}

async function saveRouting() {
  try {
    await Bun.write(ROUTING_FILE, JSON.stringify(routingRules, null, 2));
  } catch (e) { console.error("Failed to save routing", e); }
}

loadRouting();
loadOhMy();


// --- DASHBOARD & STATS ---
const START_TIME = Math.floor(Date.now() / 1000);
const LOG_SIZE = 200;
const AUTO_ROUTE_THRESHOLD = 3;
const AUTO_ROUTE_FALLBACK = "provider-3/gemini-3-flash-preview";

let upstreamOnline = true;
const consecutiveFailures: Record<string, number> = {};
const autoRoutedModels: Set<string> = new Set();

interface LogEntry {
  id: string;
  ts: number;
  model: string;
  status: "success" | "error" | "aborted" | "timeout" | "queued_fail" | "retrying";
  latency_ms: number;
  tokens: number;
  req_preview?: string;
  res_preview?: string;
}

let stats = {
  total_requests: 0,
  total_tokens: 0,
  models: {} as Record<string, { requests: number, success: number, errors: number, avg_latency_ms: number, total_tokens: number, total_latency: number }>,
};

async function loadStats() {
  try {
    const file = Bun.file(STATS_FILE);
    if (await file.exists()) {
      stats = await file.json();
    }
  } catch (e) { console.error("Failed to load stats", e); }
}

async function saveStats() {
  try {
    await Bun.write(STATS_FILE, JSON.stringify(stats, null, 2));
  } catch (e) { console.error("Failed to save stats", e); }
}

setInterval(saveStats, 30_000);
loadStats();

async function checkUpstream() {
  try {
    const resp = await fetch(`${A4F_BASE}/v1/models`, {
      headers: { Authorization: `Bearer ${A4F_API_KEY}` },
      signal: AbortSignal.timeout(5000)
    });
    upstreamOnline = resp.ok;
  } catch { upstreamOnline = false; }
}
setInterval(checkUpstream, 60_000);
checkUpstream();

const logs: LogEntry[] = [];

function checkAutoRoute(model: string, success: boolean) {
  if (routingRules[model] || model === AUTO_ROUTE_FALLBACK) return;
  if (success) {
    consecutiveFailures[model] = 0;
    return;
  }
  consecutiveFailures[model] = (consecutiveFailures[model] || 0) + 1;
  if (consecutiveFailures[model] >= AUTO_ROUTE_THRESHOLD) {
    routingRules[model] = AUTO_ROUTE_FALLBACK;
    autoRoutedModels.add(model);
    saveRouting();
    console.log(`[AUTO-ROUTE] ${model} → ${AUTO_ROUTE_FALLBACK} after ${AUTO_ROUTE_THRESHOLD} consecutive failures`);
  }
}

function recordStats(id: string, model: string, status: LogEntry["status"], latency_ms: number, tokens: number, req_data?: any, res_data?: any) {
  stats.total_requests++;
  if (tokens > 0) stats.total_tokens += tokens;

  if (!stats.models[model]) {
    stats.models[model] = { requests: 0, success: 0, errors: 0, avg_latency_ms: 0, total_tokens: 0, total_latency: 0 };
  }
  const m = stats.models[model];
  m.requests++;
  if (status === "success") {
    m.success++;
    m.total_tokens += tokens;
    m.total_latency += latency_ms;
    m.avg_latency_ms = Math.round(m.total_latency / m.success);
  } else {
    m.errors++;
  }

  checkAutoRoute(model, status === "success");

  let reqPreview = "";
  if (req_data) {
    if (typeof req_data === "string") {
      reqPreview = req_data.slice(0, 1000);
    } else if (Array.isArray(req_data)) {
      const lastMsg = req_data[req_data.length - 1];
      reqPreview = JSON.stringify(lastMsg).slice(0, 1000);
    } else {
      reqPreview = JSON.stringify(req_data).slice(0, 1000);
    }
  }

  let resPreview = "";
  if (res_data) {
    resPreview = (typeof res_data === "string" ? res_data : JSON.stringify(res_data)).slice(0, 1000);
  }

  logs.unshift({ 
    id, ts: Math.floor(Date.now() / 1000), model, status, latency_ms, tokens,
    req_preview: reqPreview,
    res_preview: resPreview
  });
  if (logs.length > LOG_SIZE) logs.pop();
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html>
<head>
<title>A4F Proxy Dashboard</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { --bg: #0d1117; --fg: #c9d1d9; --border: #30363d; --accent: #58a6ff; --success: #3fb950; --error: #f85149; --warn: #d29922; }
body { background: var(--bg); color: var(--fg); font-family: 'SF Mono', SFMono-Regular, Consolas, 'Liberation Mono', Menlo, monospace; margin: 0; padding: 20px; font-size: 14px; line-height: 1.5; }
h1 { font-size: 16px; margin: 0 0 12px; color: var(--accent); display: flex; justify-content: space-between; align-items: center; }
.links { display: flex; gap: 12px; margin-bottom: 20px; flex-wrap: wrap; }
.links a { color: #8b949e; text-decoration: none; font-size: 12px; padding: 4px 10px; border: 1px solid var(--border); border-radius: 4px; transition: all 0.15s; }
.links a:hover { color: var(--accent); border-color: var(--accent); background: rgba(88,166,255,0.08); }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 20px; margin-bottom: 30px; }
.card { background: #161b22; border: 1px solid var(--border); padding: 15px; border-radius: 6px; }
.card-label { color: #8b949e; font-size: 12px; margin-bottom: 5px; }
.card-value { font-size: 24px; font-weight: 600; }
.gauge { height: 6px; background: #30363d; border-radius: 3px; overflow: hidden; margin-top: 10px; }
.gauge-fill { height: 100%; transition: width 0.3s, background 0.3s; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid var(--border); }
th { color: #8b949e; font-weight: 600; font-size: 12px; }
tr:last-child td { border-bottom: none; }
.status-success { color: var(--success); }
.status-error { color: var(--error); }
.status-aborted, .status-timeout { color: var(--warn); }
.tabs { display: flex; gap: 2px; margin-bottom: 20px; border-bottom: 1px solid var(--border); }
.tab { padding: 10px 20px; cursor: pointer; border: 1px solid transparent; border-bottom: none; border-radius: 6px 6px 0 0; color: #8b949e; font-size: 13px; font-weight: 600; }
.tab.active { background: #161b22; border-color: var(--border); color: var(--accent); position: relative; top: 1px; }
.tab-content { display: none; }
.tab-content.active { display: block; }
.inspector { position: fixed; right: -500px; top: 0; bottom: 0; width: 500px; background: #0d1117; border-left: 1px solid var(--border); transition: right 0.3s; z-index: 1000; display: flex; flex-direction: column; padding: 20px; box-shadow: -10px 0 30px rgba(0,0,0,0.5); }
.inspector.open { right: 0; }
.inspector-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
.preview-box { background: #161b22; border: 1px solid var(--border); border-radius: 6px; padding: 15px; overflow: auto; flex: 1; margin-bottom: 20px; font-family: 'SF Mono', monospace; font-size: 11px; white-space: pre-wrap; word-break: break-all; }
.section-title { font-size: 14px; color: #8b949e; margin: 30px 0 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; display: flex; justify-content: space-between; align-items: center; }
.btn { background: var(--accent); color: #fff; border: none; padding: 4px 12px; border-radius: 4px; cursor: pointer; font-size: 12px; font-family: inherit; }
.btn-danger { background: var(--error); }
.form-group { display: flex; gap: 10px; margin-bottom: 20px; }
input, select { background: #161b22; border: 1px solid var(--border); color: var(--fg); padding: 6px 10px; border-radius: 4px; font-family: inherit; font-size: 13px; flex: 1; }
@media (max-width: 600px) { .hide-sm { display: none; } }
.alert { padding: 10px 14px; border-radius: 6px; font-size: 12px; margin-bottom: 8px; display: flex; align-items: center; gap: 10px; }
.alert-warn { background: rgba(210,153,34,0.12); border: 1px solid rgba(210,153,34,0.3); color: var(--warn); }
.alert-info { background: rgba(88,166,255,0.08); border: 1px solid rgba(88,166,255,0.2); color: var(--accent); }
.alert-action { margin-left: auto; }
</style>
</head>
<body>
<div style="max-width: 1200px; margin: 0 auto;">
  <h1>
    <span>A4F PROXY <span id="status-dot" style="display:inline-block; width:10px; height:10px; border-radius:50%; background:var(--warn); margin-left:10px"></span></span>
    <span id="uptime" style="font-size:12px; color:#8b949e"></span>
  </h1>
  <div class="links">
    <a href="/health" target="_blank">&#9825; Health</a>
    <a href="/api/stats" target="_blank">&#9776; Stats JSON</a>
    <a href="/api/logs" target="_blank">&#9998; Logs JSON</a>
    <a href="/v1/models" target="_blank">&#9881; Models</a>
    <button class="btn btn-danger" onclick="clearLogs()" style="margin-left:auto">Clear Logs</button>
    <button class="btn btn-danger" onclick="clearStats()">Clear Stats</button>
    <label style="display:flex;align-items:center;gap:4px;font-size:11px;color:#8b949e;margin-left:8px;cursor:pointer"><input type="checkbox" id="auto-refresh" checked onchange="toggleAutoRefresh(this.checked)" style="flex:none;width:auto"> Auto-refresh</label>
  </div>

  <div id="alert-banner" style="display:none; margin-bottom:16px"></div>

  <div class="tabs">
    <div class="tab active" onclick="showTab('monitor')">Live Monitor</div>
    <div class="tab" onclick="showTab('control')">Brain Control</div>
  </div>

  <div id="tab-monitor" class="tab-content active">
    <div class="grid">
      <div class="card">
        <div class="card-label">RPM (1 min)</div>
        <div class="card-value"><span id="rpm-val">0</span><span style="font-size:14px; color:#8b949e"> / 10</span></div>
        <div class="gauge"><div id="rpm-bar" class="gauge-fill" style="width:0%"></div></div>
      </div>
      <div class="card">
        <div class="card-label">QUEUE DEPTH</div>
        <div class="card-value"><span id="queue-val">0</span><span style="font-size:14px; color:#8b949e"> / 50</span></div>
        <div class="gauge"><div id="queue-bar" class="gauge-fill" style="width:0%"></div></div>
      </div>
      <div class="card">
        <div class="card-label">TOTAL REQUESTS</div>
        <div class="card-value" id="total-req">0</div>
      </div>
      <div class="card">
        <div class="card-label">TOTAL TOKENS</div>
        <div class="card-value" id="total-tok">0</div>
      </div>
      <div class="card">
        <div class="card-label">RPM COOLDOWN</div>
        <div class="card-value" id="rpm-cooldown" style="font-size:18px; color:var(--success)">Ready</div>
        <div style="font-size:10px; color:#8b949e; margin-top:6px" id="rpm-cooldown-detail"></div>
      </div>
    </div>

    <div class="section-title">Models</div>
    <div class="card" style="padding:0; overflow-x:auto">
      <table id="models-table">
        <thead><tr><th>Model</th><th>Requests</th><th>Success %</th><th>Fail Rate</th><th>Avg Latency</th><th>Tokens</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>

    <div class="section-title">
      <span>Queue List</span>
      <span id="queue-status" style="font-size:10px; color:var(--accent)"></span>
    </div>
    <div class="card" style="padding:10px; font-size:11px; color:#8b949e; min-height:40px" id="queue-list">
      No items in queue.
    </div>

    <div class="section-title">Recent Logs</div>
    <div class="card" style="padding:0; overflow-x:auto">
      <table id="logs-table">
        <thead><tr><th>Time</th><th>ID</th><th>Model</th><th>Status</th><th>Latency</th><th>Tokens</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
  </div>

  <div id="tab-control" class="tab-content">
    <div class="section-title">Model Liveness Test</div>
    <div class="card">
      <div class="form-group">
        <select id="test-model-select">
          <option value="provider-3/gpt-5.2">GPT-5.2 (A4F)</option>
          <option value="provider-3/gemini-3-flash-preview">Gemini 3 Flash (A4F)</option>
          <option value="provider-7/claude-haiku-4-5-20251001">Claude Haiku 4.5 (A4F)</option>
          <option value="provider-7/claude-opus-4-5-20251101">Claude Opus 4.5 (A4F)</option>
          <option value="provider-7/claude-opus-4-6">Claude Opus 4.6 (A4F)</option>
          <option value="provider-7/claude-sonnet-4-5-20250929">Claude Sonnet 4.5 (A4F)</option>
        </select>
        <button class="btn" onclick="testModel()">Test Liveness</button>
      </div>
      <div id="test-result" style="font-family:monospace; font-size:11px; padding:10px; background:#0d1117; border-radius:4px; display:none"></div>
    </div>

    <div class="section-title">Agent Configuration</div>
    <div class="card">
      <table id="agents-table">
        <thead><tr><th>Agent</th><th>Current Model</th><th>Switch To</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>

    <div class="section-title">Smart Routing</div>
    <div class="card">
      <div class="form-group">
        <input type="text" id="route-src" list="model-suggestions" placeholder="Source Model ID (e.g. provider-7/haiku)">
        <input type="text" id="route-dst" list="model-suggestions" placeholder="Target Model ID (e.g. provider-3/gpt-5.2)">
        <datalist id="model-suggestions"></datalist>
        <button class="btn" onclick="addRoute()">Add Rule</button>
      </div>
      <table id="routing-table">
        <thead><tr><th>Requested Model</th><th>Actual Route</th><th>Action</th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
  </div>
</div>

<div id="inspector" class="inspector">
  <div class="inspector-header">
    <span id="ins-id" style="font-weight:600; color:var(--accent)"></span>
    <div style="display:flex;gap:8px">
      <button class="btn" onclick="copyInspector()">Copy JSON</button>
      <button class="btn" onclick="closeInspector()">Close</button>
    </div>
  </div>
  <div class="card-label">REQUEST (USER PROMPT)</div>
  <div id="ins-req" class="preview-box"></div>
  <div class="card-label">RESPONSE (AI BRAIN)</div>
  <div id="ins-res" class="preview-box"></div>
</div>

<script>
let logCache = [];
let autoRefreshEnabled = true;
let tickInterval = null;
let latencyHistory = {};

function toggleAutoRefresh(enabled) {
  autoRefreshEnabled = enabled;
  if (tickInterval) clearInterval(tickInterval);
  if (enabled) tickInterval = setInterval(tick, 2000);
}

function copyInspector() {
  const log = logCache.find(l => l.id === document.getElementById('ins-id').textContent.replace('REQUEST #', ''));
  if (!log) return;
  navigator.clipboard.writeText(JSON.stringify(log, null, 2)).then(() => {
    const btn = document.querySelector('#inspector .btn');
    const orig = btn.textContent;
    btn.textContent = 'Copied!';
    btn.style.background = 'var(--success)';
    setTimeout(() => { btn.textContent = orig; btn.style.background = ''; }, 1500);
  });
}

function buildSparkline(points, w, h) {
  if (!points || points.length < 2) return '';
  const max = Math.max(...points, 1);
  const step = w / (points.length - 1);
  const coords = points.map((v, i) => (i * step).toFixed(1) + ',' + (h - (v / max) * h).toFixed(1));
  return '<svg width="' + w + '" height="' + h + '" style="vertical-align:middle;margin-left:6px"><polyline points="' + coords.join(' ') + '" fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function showTab(id) {
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
  document.querySelector('.tab[onclick*="' + id + '"]').classList.add('active');
  document.getElementById('tab-' + id).classList.add('active');
  if (id === 'control') { refreshAgents(); refreshRouting(); refreshSuggestions(); }
}

async function refreshSuggestions() {
  try {
    const models = await fetch('/api/available-models').then(r => r.json());
    const dl = document.getElementById('model-suggestions');
    dl.innerHTML = models.map(m => '<option value="' + m + '">').join('');
  } catch (e) { console.error(e); }
}

function openInspector(id) {
  const log = logCache.find(l => l.id === id);
  if (!log) return;
  document.getElementById('ins-id').textContent = 'REQUEST #' + log.id;
  document.getElementById('ins-req').textContent = log.req_preview || 'No data';
  document.getElementById('ins-res').textContent = log.res_preview || 'No data';
  document.getElementById('inspector').classList.add('open');
}

function closeInspector() {
  document.getElementById('inspector').classList.remove('open');
}

async function refreshAgents() {
  const [agents, stats] = await Promise.all([
    fetch('/api/agents').then(r => r.json()),
    fetch('/api/stats').then(r => r.json())
  ]);
  const models = Object.keys(stats.models);
  const availableModels = [...new Set([...models, 
    "a4f/gpt-5.2", 
    "a4f/gemini-3-flash-preview",
    "provider-3/gpt-5.2",
    "provider-3/gemini-3-flash-preview",
    "provider-7/claude-haiku-4-5-20251001",
    "provider-7/claude-opus-4-5-20251101",
    "provider-7/claude-opus-4-6",
    "provider-7/claude-sonnet-4-5-20250929"
  ])];

  const body = document.querySelector('#agents-table tbody');
  body.innerHTML = Object.entries(agents).map(([name, data]) => \`
    <tr>
      <td style="font-weight:600">\${name}</td>
      <td style="font-family:monospace; font-size:11px; color:#8b949e">\${data.model}</td>
      <td>
        <select onchange="updateAgent('\${name}', this.value)" style="margin:0; width:100%">
          <option value="">Switch to...</option>
          \${availableModels.map(m => \`<option value="\${m}" \${m === data.model ? 'selected' : ''}>\${m}</option>\`).join('')}
        </select>
      </td>
    </tr>
  \`).join('');
}

async function updateAgent(agent, model) {
  if (!model) return;
  await fetch('/api/agents', { 
    method: 'POST', 
    body: JSON.stringify({ agent, model }) 
  });
  await refreshAgents();
}

async function testModel() {
  const model = document.getElementById('test-model-select').value;
  const resDiv = document.getElementById('test-result');
  resDiv.style.display = 'block';
  resDiv.style.color = '#8b949e';
  resDiv.textContent = 'Testing ' + model + '...';
  
  try {
    const resp = await fetch('/api/test-model', {
      method: 'POST',
      body: JSON.stringify({ model })
    });
    const result = await resp.json();
    if (result.ok) {
      resDiv.style.color = 'var(--success)';
      resDiv.textContent = 'SUCCESS: ' + model + ' is online.';
    } else {
      resDiv.style.color = 'var(--error)';
      resDiv.textContent = 'FAILED (' + result.status + '): ' + (result.data?.error?.message || JSON.stringify(result.data));
    }
  } catch (e) {
    resDiv.style.color = 'var(--error)';
    resDiv.textContent = 'PROXY ERROR: ' + e.message;
  }
}

async function refreshRouting() {
  const rules = await fetch('/api/routing').then(r => r.json());
  const body = document.querySelector('#routing-table tbody');
  body.innerHTML = Object.entries(rules).map(([src, dst]) => \`
    <tr>
      <td style="font-family:monospace; font-size:11px">\${src}</td>
      <td style="font-family:monospace; font-size:11px; color:var(--accent)">\${dst}</td>
      <td><button class="btn btn-danger" onclick="delRoute('\${src}')">Delete</button></td>
    </tr>
  \`).join('');
}

async function addRoute() {
  const src = document.getElementById('route-src').value.trim();
  const dst = document.getElementById('route-dst').value.trim();
  if (!src || !dst) return;
  
  const rules = await fetch('/api/routing').then(r => r.json());
  rules[src] = dst;
  await fetch('/api/routing', { method: 'POST', body: JSON.stringify(rules) });
  document.getElementById('route-src').value = '';
  document.getElementById('route-dst').value = '';
  await refreshRouting();
}

async function quickRoute(model) {
  const rules = await fetch('/api/routing').then(r => r.json());
  rules[model] = 'provider-3/gemini-3-flash-preview';
  await fetch('/api/routing', { method: 'POST', body: JSON.stringify(rules) });
  await tick();
}


async function clearLogs() {
  if (!confirm('Clear all recent logs?')) return;
  await fetch('/api/logs', { method: 'DELETE' });
  await tick();
}

async function clearStats() {
  if (!confirm('Reset all statistics?')) return;
  await fetch('/api/clear-stats');
  await tick();
}

async function tick() {
  try {
    const [stats, logs] = await Promise.all([
      fetch('/api/stats').then(r => r.json()),
      fetch('/api/logs').then(r => r.json())
    ]);
    logCache = logs;

    const h = Math.floor(stats.uptime_seconds / 3600);
    const m = Math.floor((stats.uptime_seconds % 3600) / 60);
    document.getElementById('uptime').textContent = "UPTIME: " + h + "h " + m + "m";
    document.getElementById('status-dot').style.background = stats.upstream_online ? 'var(--success)' : 'var(--error)';

    const rpm = stats.rpm.used;
    const maxRpm = stats.rpm.max;
    const rpmPct = Math.min(100, (rpm / maxRpm) * 100);
    document.getElementById('rpm-val').textContent = rpm;
    const rpmBar = document.getElementById('rpm-bar');
    rpmBar.style.width = rpmPct + '%';
    rpmBar.style.background = rpm > 8 ? 'var(--error)' : rpm > 5 ? 'var(--warn)' : 'var(--success)';

    const cdEl = document.getElementById('rpm-cooldown');
    const cdDetail = document.getElementById('rpm-cooldown-detail');
    if (rpm >= maxRpm && stats.rpm_next_available_ms > 0) {
      const secs = Math.ceil(stats.rpm_next_available_ms / 1000);
      cdEl.textContent = secs + 's';
      cdEl.style.color = secs > 20 ? 'var(--error)' : 'var(--warn)';
      cdDetail.textContent = 'until next slot opens';
    } else {
      const slotsLeft = maxRpm - rpm;
      cdEl.textContent = slotsLeft + ' slots';
      cdEl.style.color = 'var(--success)';
      cdDetail.textContent = 'available now';
    }

    const q = stats.queue.depth;
    const maxQ = stats.queue.max;
    const qPct = Math.min(100, (q / maxQ) * 100);
    document.getElementById('queue-val').textContent = q;
    const qBar = document.getElementById('queue-bar');
    qBar.style.width = qPct + '%';
    qBar.style.background = q > 40 ? 'var(--error)' : q > 20 ? 'var(--warn)' : 'var(--accent)';

    document.getElementById('total-req').textContent = stats.total_requests.toLocaleString();
    document.getElementById('total-tok').textContent = stats.total_tokens.toLocaleString();

    const mBody = document.querySelector('#models-table tbody');
    if (mBody) mBody.innerHTML = Object.entries(stats.models).map(([name, d]) => {
      const succRate = d.requests ? Math.round((d.success / d.requests) * 100) : 0;
      const failRate = d.requests ? Math.round((d.errors / d.requests) * 100) : 0;
      const failColor = failRate > 30 ? 'var(--error)' : failRate > 10 ? 'var(--warn)' : 'var(--success)';
      if (!latencyHistory[name]) latencyHistory[name] = [];
      latencyHistory[name].push(d.avg_latency_ms);
      if (latencyHistory[name].length > 30) latencyHistory[name].shift();
      const spark = buildSparkline(latencyHistory[name], 60, 16);
      return \`<tr>
        <td>\${name}</td>
        <td>\${d.requests}</td>
        <td>\${succRate}%</td>
        <td style="color:\${failColor}">\${failRate}% <span style="font-size:10px;color:#8b949e">(\${d.errors})</span></td>
        <td>\${d.avg_latency_ms}ms\${spark}</td>
        <td>\${d.total_tokens.toLocaleString()}</td>
      </tr>\`;
    }).join('');

    const lBody = document.querySelector('#logs-table tbody');
    if (lBody) lBody.innerHTML = logs.slice(0, 50).map(l => {
      const date = new Date(l.ts * 1000);
      const time = date.toTimeString().split(' ')[0];
      return \`<tr onclick="openInspector('\${l.id}')" style="cursor:pointer">
        <td style="color:#8b949e">\${time}</td>
        <td style="font-family:monospace">\${l.id}</td>
        <td>\${l.model}</td>
        <td class="status-\${l.status === 'queued_fail' ? 'error' : l.status}">\${l.status.toUpperCase()}</td>
        <td>\${l.latency_ms}ms</td>
        <td>\${l.tokens}</td>
      </tr>\`;
    }).join('');

    // Queue list
    try {
      const queueData = await fetch('/api/queue').then(r => r.json());
      const ql = document.getElementById('queue-list');
      const qs = document.getElementById('queue-status');
      if (queueData.items.length === 0) {
        ql.innerHTML = '<span style="color:#3fb950">No items in queue.</span>';
        qs.textContent = '';
      } else {
        qs.textContent = queueData.items.length + ' waiting';
        ql.innerHTML = '<table style="width:100%;font-size:11px"><thead><tr><th>Model</th><th>Waiting</th></tr></thead><tbody>' +
          queueData.items.map(it => {
            const waitSec = Math.round(it.waiting_ms / 1000);
            const waitColor = waitSec > 30 ? 'var(--error)' : waitSec > 10 ? 'var(--warn)' : 'var(--fg)';
            return '<tr><td style="font-family:monospace">' + it.model + '</td><td style="color:' + waitColor + '">' + waitSec + 's</td></tr>';
          }).join('') + '</tbody></table>';
      }
    } catch {}

    const banner = document.getElementById('alert-banner');
    let alerts = '';
    if (stats.alerts) {
      if (stats.alerts.failing_unrouted && stats.alerts.failing_unrouted.length > 0) {
        stats.alerts.failing_unrouted.forEach(f => {
          alerts += '<div class="alert alert-warn"><span>Model <b>' + f.model + '</b> has ' + f.errors + ' failures and no routing rule.</span><button class="btn alert-action" onclick="quickRoute(&quot;' + f.model + '&quot;)">Auto-route to Flash</button></div>';
        });
      }
      if (stats.alerts.auto_routed && stats.alerts.auto_routed.length > 0) {
        alerts += '<div class="alert alert-info"><span>Auto-routed: <b>' + stats.alerts.auto_routed.join(', ') + '</b> to gemini-3-flash-preview (after repeated failures)</span></div>';
      }
    }
    banner.innerHTML = alerts;
    banner.style.display = alerts ? 'block' : 'none';

  } catch (e) { console.error(e); }
}

tickInterval = setInterval(tick, 2000);
tick();
refreshAgents();
refreshRouting();
refreshSuggestions();
</script>
</body>
</html>`;

const timestamps: number[] = [];

type Queued = { resolve: (go: true) => void; reject: (e: Error) => void; model: string; enqueued_at: number };
const queue: Queued[] = [];
let drainTimer: ReturnType<typeof setTimeout> | null = null;
let reqCounter = 0;

function rid() { return (++reqCounter).toString(36).padStart(4, "0"); }

function log(id: string, ...args: any[]) { console.log(`[${new Date().toISOString().slice(11, 23)}] [${id}]`, ...args); }

function pruneTimestamps() {
  const cutoff = Date.now() - WINDOW_MS;
  while (timestamps.length && timestamps[0]! <= cutoff) timestamps.shift();
}

function canFire(): boolean {
  pruneTimestamps();
  return timestamps.length < MAX_RPM;
}

function drainQueue() {
  drainTimer = null;
  while (queue.length && canFire()) {
    timestamps.push(Date.now());
    queue.shift()!.resolve(true);
  }
  if (queue.length) scheduleDrain();
}

function scheduleDrain() {
  if (drainTimer) return;
  const oldest = timestamps[0] ?? Date.now();
  const waitMs = Math.max(oldest + WINDOW_MS - Date.now() + 50, 100);
  drainTimer = setTimeout(drainQueue, waitMs);
}

function acquireSlot(signal: AbortSignal, model: string = "unknown"): Promise<true> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));

  if (canFire()) {
    timestamps.push(Date.now());
    return Promise.resolve(true);
  }
  if (queue.length >= MAX_QUEUE)
    return Promise.reject(new Error("queue_full"));

  return new Promise<true>((resolve, reject) => {
    const entry: Queued = { resolve, reject, model, enqueued_at: Date.now() };
    queue.push(entry);
    scheduleDrain();

    const onAbort = () => {
      const idx = queue.indexOf(entry);
      if (idx !== -1) queue.splice(idx, 1);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const origResolve = entry.resolve;
    entry.resolve = (val) => {
      signal.removeEventListener("abort", onAbort);
      origResolve(val);
    };
  });
}

function upstreamSignal(req: Request): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  const onClientAbort = () => ctrl.abort();
  req.signal.addEventListener("abort", onClientAbort, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => { clearTimeout(timer); req.signal.removeEventListener("abort", onClientAbort); },
  };
}

function fwdHeaders(req: Request) {
  return { "Content-Type": "application/json", Authorization: req.headers.get("Authorization") ?? "" };
}

function sseChunk(id: string, model: string, created: number, delta: object, finish_reason: string | null, usage?: object | null) {
  return `data: ${JSON.stringify({
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta, finish_reason }],
    ...(usage ? { usage } : {}),
  })}\n\n`;
}

function toSSE(completion: any, reqModel: string): ReadableStream {
  const id = completion.id ?? `chatcmpl-${Date.now()}`;
  const model = completion.model ?? reqModel;
  const created = completion.created ?? Math.floor(Date.now() / 1000);
  const choice = completion.choices?.[0];
  const fullText = choice?.message?.content ?? "";
  const toolCalls = choice?.message?.tool_calls;

  return new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (data: string) => controller.enqueue(encoder.encode(data));

      // 1. Initial role chunk
      send(sseChunk(id, model, created, { role: "assistant", content: "" }, null));

      // 2. Content chunks
      if (fullText) {
        send(sseChunk(id, model, created, { content: fullText }, null));
      }

      // 3. Tool Calls — ensure each has an index for OpenAI SDK compatibility
      if (toolCalls && toolCalls.length > 0) {
        const formattedToolCalls = toolCalls.map((tc: any, idx: number) => ({
          index: tc.index ?? idx,
          ...tc
        }));
        send(sseChunk(id, model, created, { tool_calls: formattedToolCalls }, null));
      }

      // 4. Final metadata chunk
      send(sseChunk(id, model, created, {}, choice?.finish_reason ?? "stop", completion.usage));
      send("data: [DONE]\n\n");
      controller.close();
    }
  });
}

async function safeJson(resp: Response): Promise<any> {
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: text.slice(0, 500), type: "upstream_error", code: "invalid_json" } };
  }
}

Bun.serve({
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    // --- Dashboard Routes ---
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/dashboard") {
      return new Response(DASHBOARD_HTML, { headers: { "Content-Type": "text/html" } });
    }
    if (url.pathname === "/api/stats") {
      pruneTimestamps();
      let rpmNextMs = 0;
      if (timestamps.length >= MAX_RPM && timestamps.length > 0) {
        rpmNextMs = Math.max(0, timestamps[0]! + WINDOW_MS - Date.now());
      }
      const failingUnrouted = Object.entries(stats.models)
        .filter(([name, d]: [string, any]) => d.errors > 0 && d.success === 0 && !routingRules[name])
        .map(([name, d]: [string, any]) => ({ model: name, errors: d.errors }));

      return Response.json({
        uptime_seconds: Math.floor(Date.now() / 1000) - START_TIME,
        total_requests: stats.total_requests,
        total_tokens: stats.total_tokens,
        rpm: { used: timestamps.length, max: MAX_RPM },
        rpm_next_available_ms: rpmNextMs,
        queue: { depth: queue.length, max: MAX_QUEUE },
        models: stats.models,
        upstream_online: upstreamOnline,
        alerts: {
          failing_unrouted: failingUnrouted,
          auto_routed: Array.from(autoRoutedModels),
        },
      });
    }
    if (url.pathname === "/api/logs") {
      if (req.method === "DELETE") {
        logs.length = 0;
        return Response.json({ status: "cleared" });
      }
      return Response.json(logs);
    }
    if (url.pathname === "/api/clear-stats") {
      stats.total_requests = 0;
      stats.total_tokens = 0;
      stats.models = {};
      await saveStats();
      return Response.json({ status: "cleared" });
    }
    if (url.pathname === "/api/queue") {
      const now = Date.now();
      return Response.json({
        items: queue.map(q => ({ model: q.model, waiting_ms: now - q.enqueued_at }))
      });
    }
    if (url.pathname === "/api/available-models") {
      const models = new Set<string>();
      Object.keys(stats.models).forEach(m => models.add(m));
      Object.keys(routingRules).forEach(m => models.add(m));
      Object.values(routingRules).forEach(m => models.add(m));
      // Read from opencode config if available
      if (OPENCODE_CONFIG) {
        try {
          const opencodeFile = Bun.file(OPENCODE_CONFIG);
          if (await opencodeFile.exists()) {
            const config = await opencodeFile.json();
            if (config.provider) {
              for (const p of Object.values(config.provider) as any[]) {
                if (p.models) {
                  for (const m of Object.values(p.models) as any[]) {
                    if (m.id) models.add(m.id);
                  }
                }
              }
            }
          }
        } catch {}
      }
      return Response.json(Array.from(models).sort());
    }
    if (url.pathname === "/api/routing") {
      if (req.method === "POST") {
        routingRules = await req.json();
        await saveRouting();
        return Response.json({ status: "saved" });
      }
      return Response.json(routingRules);
    }
    if (url.pathname === "/api/agents") {
      if (req.method === "POST") {
        const { agent, model } = await req.json();
        if (ohMyConfig && ohMyConfig.agents && ohMyConfig.agents[agent]) {
          ohMyConfig.agents[agent].model = model;
          await saveOhMy();
          return Response.json({ status: "saved" });
        }
        return Response.json({ error: "Agent not found" }, { status: 404 });
      }
      return Response.json(ohMyConfig ? ohMyConfig.agents : {});
    }
    if (url.pathname === "/api/test-model") {
      const { model } = await req.json();
      try {
        const resp = await fetch(`${A4F_BASE}/v1/chat/completions`, {
          method: "POST",
          headers: { 
            "Content-Type": "application/json", 
            Authorization: `Bearer ${A4F_API_KEY}` 
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "hi" }],
            max_tokens: 5
          })
        });
        const data = await resp.json();
        return Response.json({ ok: resp.ok, status: resp.status, data });
      } catch (e: any) {
        return Response.json({ ok: false, error: e.message }, { status: 500 });
      }
    }

    const target = `${A4F_BASE}${url.pathname}${url.search}`;

    if (url.pathname === "/health") {
      pruneTimestamps();
      return Response.json({ status: "ok", rpm_used: timestamps.length, rpm_max: MAX_RPM, queued: queue.length });
    }

    if (req.method !== "POST")
      return fetch(target, { method: req.method, headers: req.headers });

    const id = rid();
    const body = await req.json();
    const originalModel = body.model ?? "unknown";
    
    // 1. Dynamic Routing
    if (routingRules[originalModel]) {
      body.model = routingRules[originalModel];
      log(id, `Routing: ${originalModel} -> ${body.model}`);
    }
    
    const model = body.model ?? "unknown";
    const t0 = Date.now();

    // Strip problematic non-standard parameters that cause 400 errors on 3rd party endpoints
    const paramsToStrip = ["verbosity", "textVerbosity", "reasoningEffort", "reasoningSummary", "store"];
    for (const p of paramsToStrip) delete body[p];

    // Map max_completion_tokens to max_tokens for compatibility
    if (body.max_completion_tokens !== undefined && body.max_tokens === undefined) {
      body.max_tokens = body.max_completion_tokens;
    }

    log(id, `→ ${model} stream:${body.stream} (queue:${queue.length} rpm:${timestamps.length})`);
    for (const [k, v] of req.headers.entries()) {
      if (k.toLowerCase().startsWith("x-opencode-")) log(id, `  HEADER ${k}: ${v}`);
    }

    try {
      await acquireSlot(req.signal, model);
    } catch (e: any) {
      const lat = Date.now() - t0;
      if (e.message === "aborted") {
        log(id, `✕ aborted while queued (saved slot)`);
        recordStats(id, model, "aborted", lat, 0, body.messages, "Aborted in queue");
        return new Response(null, { status: 499 });
      }
      log(id, `✕ queue full`);
      recordStats(id, model, "queued_fail", lat, 0, body.messages, "Queue full");
      return Response.json(
        { error: { message: "Rate limit queue full", type: "rate_limit_error", code: "rate_limit_exceeded" } },
        { status: 429 }
      );
    }

    log(id, `⚡ slot acquired after ${Date.now() - t0}ms`);

    let attempts = 0;
    const maxAttempts = 3;
    let currentModel = model;

    while (attempts < maxAttempts) {
      attempts++;
      const { signal, cleanup } = upstreamSignal(req);

      try {
        const isStreaming = body.stream === true;
        const currentBody = { ...body, model: currentModel, stream: false };

        const resp = await fetch(target, {
          method: "POST",
          headers: fwdHeaders(req),
          body: JSON.stringify(currentBody),
          signal,
        });

        const lat = Date.now() - t0;

        // Auto-fallback: If 400/404/429 and it's our first attempt, try Gemini Flash
        if ((resp.status === 400 || resp.status === 404 || resp.status === 429) && attempts === 1 && currentModel !== "provider-3/gemini-3-flash-preview") {
          log(id, `⚠ Upstream ${resp.status} - Auto-falling back to Gemini Flash`);
          currentModel = "provider-3/gemini-3-flash-preview";
          cleanup();
          continue;
        }

        if (resp.status >= 500 && attempts < maxAttempts) {
          log(id, `↺ retry ${attempts}/${maxAttempts} (status ${resp.status})`);
          cleanup();
          await new Promise(r => setTimeout(r, 1000 * attempts));
          continue;
        }

        if (!resp.ok) {
          const errBody = await safeJson(resp);
          log(id, `← ERR ${resp.status} ${lat}ms`, errBody.error?.message?.slice(0, 100));
          recordStats(id, currentModel, "error", lat, 0, body.messages, errBody);
          cleanup();
          return Response.json(errBody, { status: resp.status });
        }

        const completion = await safeJson(resp);
        if (completion.error) {
          log(id, `← PARSE_ERR ${lat}ms`, completion.error.message?.slice(0, 100));
          recordStats(id, currentModel, "error", lat, 0, body.messages, completion);
          cleanup();
          return Response.json(completion, { status: 502 });
        }

        const tokens = completion.usage?.total_tokens ?? 0;
        log(id, `← 200 ${lat}ms tokens:${tokens}`);
        recordStats(id, currentModel, "success", lat, tokens, body.messages, completion.choices?.[0]?.message);
        cleanup();

        if (isStreaming) {
          return new Response(toSSE(completion, currentModel), {
            status: 200,
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
          });
        } else {
          return Response.json(completion);
        }
      } catch (e: any) {
        const lat = Date.now() - t0;
        cleanup();

        if (e.name === "AbortError") {
          const reason = req.signal.aborted ? "aborted" : "timeout";
          log(id, `✕ ${reason} ${lat}ms`);
          recordStats(id, currentModel, reason as any, lat, 0, body.messages, "Aborted/Timeout");
          return Response.json(
            { error: { message: `Request ${reason}`, type: "timeout_error", code: "timeout" } },
            { status: req.signal.aborted ? 499 : 504 }
          );
        }

        if (attempts < maxAttempts) {
          log(id, `↺ retry ${attempts}/${maxAttempts} (error: ${e.message})`);
          await new Promise(r => setTimeout(r, 1000 * attempts));
          continue;
        }

        log(id, `✕ FETCH_ERR ${lat}ms`, e.message);
        recordStats(id, currentModel, "error", lat, 0, body.messages, e.message);
        return Response.json(
          { error: { message: `Upstream error: ${e.message}`, type: "proxy_error", code: "upstream_fetch_failed" } },
          { status: 502 }
        );
      }
    }
    return Response.json({ error: { message: "Max retries reached" } }, { status: 502 });
  },
});

console.log(`a4f proxy → http://127.0.0.1:${PORT} (${MAX_RPM} RPM, queue:${MAX_QUEUE}, timeout:${UPSTREAM_TIMEOUT_MS / 1000}s)`);
