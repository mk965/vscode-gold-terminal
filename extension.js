const vscode = require("vscode");
const http = require("http");
const https = require("https");

const OZ_TO_GRAM = 31.1034768;
const HISTORY_LIMIT = 48;
const REQUEST_TIMEOUT_MS = 9000;

let statusBarItem;
let panel;
let refreshTimer;

const runtime = {
  refreshing: false,
  lastQuote: null,
  history: [],
  lastError: "",
};

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    1000
  );
  statusBarItem.command = "goldTerminal.openPanel";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand("goldTerminal.openPanel", () =>
      openPanel(context)
    ),
    vscode.commands.registerCommand("goldTerminal.refreshNow", async () => {
      await refreshData(context, { manual: true, reason: "command" });
    }),
    vscode.commands.registerCommand(
      "goldTerminal.toggleStealthMode",
      async () => {
        await toggleStealthMode();
      }
    ),
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (!event.affectsConfiguration("goldTerminal")) {
        return;
      }

      if (event.affectsConfiguration("goldTerminal.refreshIntervalSeconds")) {
        restartRefreshTimer(context);
      }

      updateStatusBar();
      postStateToPanel();

      // 接口地址变更后，立刻拉一次新数据，避免展示旧来源
      if (
        event.affectsConfiguration("goldTerminal.goldApiUrl") ||
        event.affectsConfiguration("goldTerminal.backupGoldApiUrl") ||
        event.affectsConfiguration("goldTerminal.usdToRmbApiUrl") ||
        event.affectsConfiguration("goldTerminal.backupUsdToRmbApiUrl")
      ) {
        await refreshData(context, { manual: false, reason: "configChange" });
      }
    }),
    {
      dispose: () => {
        if (refreshTimer) {
          clearInterval(refreshTimer);
        }
      },
    }
  );

  restartRefreshTimer(context);
  updateStatusBar();
  void refreshData(context, { manual: false, reason: "startup" });
}

function deactivate() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
}

function getConfig() {
  const config = vscode.workspace.getConfiguration("goldTerminal");
  const refreshIntervalSeconds = clampNumber(
    Number(config.get("refreshIntervalSeconds", 30)),
    10,
    3600
  );

  return {
    stealthMode: Boolean(config.get("stealthMode", true)),
    refreshIntervalSeconds,
    goldApiUrl: String(
      config.get("goldApiUrl", "https://data-asg.goldprice.org/dbXRates/USD")
    ),
    backupGoldApiUrl: String(
      config.get("backupGoldApiUrl", "https://stooq.com/q/l/?s=xauusd&i=d")
    ),
    usdToRmbApiUrl: String(
      config.get("usdToRmbApiUrl", "https://api.exchangerate-api.com/v4/latest/USD")
    ),
    backupUsdToRmbApiUrl: String(
      config.get(
        "backupUsdToRmbApiUrl",
        "https://open.er-api.com/v6/latest/USD"
      )
    ),
  };
}

function restartRefreshTimer(context) {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }

  const { refreshIntervalSeconds } = getConfig();
  const intervalMs = refreshIntervalSeconds * 1000;

  refreshTimer = setInterval(() => {
    void refreshData(context, { manual: false, reason: "timer" });
  }, intervalMs);
}

async function refreshData(context, options) {
  if (runtime.refreshing) {
    return;
  }

  runtime.refreshing = true;
  runtime.lastError = "";
  updateStatusBar();
  postStateToPanel();

  try {
    const config = getConfig();
    const [gold, fx] = await Promise.all([
      fetchGoldUsdPerOz(config),
      fetchUsdToCny(config),
    ]);

    const usdPerOz = gold.usdPerOz;
    const usdToCny = fx.usdToCny;
    const cnyPerGram = (usdPerOz * usdToCny) / OZ_TO_GRAM;
    const fetchedAt = Date.now();

    runtime.lastQuote = {
      usdPerOz,
      usdToCny,
      cnyPerGram,
      fetchedAt,
      goldSource: gold.source,
      fxSource: fx.source,
      reason: options.reason,
    };

    runtime.history.push({
      timestamp: fetchedAt,
      usdPerOz,
      cnyPerGram,
    });

    if (runtime.history.length > HISTORY_LIMIT) {
      runtime.history = runtime.history.slice(-HISTORY_LIMIT);
    }
  } catch (error) {
    runtime.lastError = formatError(error);
    if (options.manual) {
      void vscode.window.showErrorMessage(
        `Gold Terminal 刷新失败：${runtime.lastError}`
      );
    }
  } finally {
    runtime.refreshing = false;
    updateStatusBar();
    postStateToPanel();
  }
}

function updateStatusBar() {
  const config = getConfig();
  const quote = runtime.lastQuote;

  statusBarItem.backgroundColor = undefined;

  if (runtime.refreshing) {
    statusBarItem.text = "$(sync~spin) Refreshing...";
    statusBarItem.tooltip = "Gold Terminal 正在刷新数据...";
    return;
  }

  if (!quote) {
    statusBarItem.text = "$(clock) Waiting...";
    statusBarItem.tooltip = runtime.lastError
      ? `Last refresh failed: ${runtime.lastError}\nClick to open detailed panel`
      : "Waiting for initial data, click to open detailed panel";
    return;
  }

  const ageSeconds = Math.floor((Date.now() - quote.fetchedAt) / 1000);
  const staleThreshold = config.refreshIntervalSeconds * 3;
  const stale = ageSeconds > staleThreshold;

  if (config.stealthMode) {
    statusBarItem.text = stale ? "$(warning) Gold Terminal" : "$(eye-closed) Gold Terminal";
  } else {
    statusBarItem.text = stale
      ? `$(warning) $${quote.usdPerOz.toFixed(2)}/oz · ¥${quote.cnyPerGram.toFixed(
        2
      )}/g`
      : `$(graph) $${quote.usdPerOz.toFixed(2)}/oz · ¥${quote.cnyPerGram.toFixed(
        2
      )}/g`;
  }

  const tooltipLines = [
    "Gold Terminal",
    "---",
    `USD/oz : $${quote.usdPerOz.toFixed(2)}`,
    `CNY/g  : ¥${quote.cnyPerGram.toFixed(2)}`,
    `Rate   : ${quote.usdToCny.toFixed(4)}`,
    "---",
    `Updated: ${new Date(quote.fetchedAt).toLocaleTimeString()}`,
    "Click to open detailed panel",
  ];

  if (stale) {
    tooltipLines.unshift("⚠ Data may be stale");
    statusBarItem.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.warningBackground"
    );
  }

  if (runtime.lastError) {
    tooltipLines.push(`Last error: ${runtime.lastError}`);
  }

  statusBarItem.tooltip = tooltipLines.join("\n");
}

function openPanel(context) {
  if (panel) {
    panel.reveal(vscode.ViewColumn.One);
    postStateToPanel();
    return;
  }

  panel = vscode.window.createWebviewPanel(
    "goldTerminal.panel",
    "Gold Terminal",
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
    }
  );

  panel.webview.html = getWebviewHtml();

  panel.onDidDispose(() => {
    panel = undefined;
  });

  panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== "object") {
      return;
    }

    switch (message.type) {
      case "ready":
        postStateToPanel();
        break;
      case "manualRefresh":
        await refreshData(context, { manual: true, reason: "panelButton" });
        break;
      case "toggleStealth":
        await toggleStealthMode();
        break;
      default:
        break;
    }
  });

  postStateToPanel();
}

function postStateToPanel() {
  if (!panel) {
    return;
  }

  const config = getConfig();
  void panel.webview.postMessage({
    type: "state",
    payload: {
      quote: runtime.lastQuote,
      history: runtime.history,
      lastError: runtime.lastError,
      refreshing: runtime.refreshing,
      config: {
        stealthMode: config.stealthMode,
        refreshIntervalSeconds: config.refreshIntervalSeconds,
        ozToGram: OZ_TO_GRAM,
      },
    },
  });
}

async function toggleStealthMode() {
  const config = vscode.workspace.getConfiguration("goldTerminal");
  const current = Boolean(config.get("stealthMode", true));
  await config.update("stealthMode", !current, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage(
    `Gold Terminal stealth mode: ${!current ? "enabled" : "disabled"}`
  );
}

async function fetchGoldUsdPerOz(config) {
  const errors = [];

  try {
    const payload = await requestJson(config.goldApiUrl);
    const usdPerOz = parseGoldPrimary(payload);
    return { usdPerOz, source: "primary" };
  } catch (error) {
    errors.push(`Primary API failed (${formatError(error)})`);
  }

  try {
    const text = await requestText(config.backupGoldApiUrl);
    const usdPerOz = parseGoldBackupCsv(text);
    return { usdPerOz, source: "backup(stooq)" };
  } catch (error) {
    errors.push(`Backup API failed (${formatError(error)})`);
  }

  throw new Error(`Failed to fetch gold price: ${errors.join(";")}`);
}

async function fetchUsdToCny(config) {
  const errors = [];

  try {
    const payload = await requestJson(config.usdToRmbApiUrl);
    const usdToCny = parseUsdCnyRate(payload);
    return { usdToCny, source: "primary" };
  } catch (error) {
    errors.push(`Primary exchange rate failed (${formatError(error)})`);
  }

  try {
    const payload = await requestJson(config.backupUsdToRmbApiUrl);
    const usdToCny = parseUsdCnyRate(payload);
    return { usdToCny, source: "backup" };
  } catch (error) {
    errors.push(`Backup exchange rate failed (${formatError(error)})`);
  }

  throw new Error(`Failed to fetch exchange rate: ${errors.join(";")}`);
}

function parseGoldPrimary(payload) {
  const directCandidates = [
    payload?.items?.[0]?.xauPrice,
    payload?.items?.[0]?.price,
    payload?.items?.[0]?.last,
    payload?.price,
    payload?.xauPrice,
    payload?.last,
    payload?.data?.xauPrice,
    payload?.data?.price,
    payload?.data?.last,
  ];

  for (const candidate of directCandidates) {
    const value = toPositiveNumber(candidate);
    if (value) {
      return value;
    }
  }

  if (Array.isArray(payload?.items)) {
    for (const item of payload.items) {
      if (!item || typeof item !== "object") {
        continue;
      }
      for (const [key, rawValue] of Object.entries(item)) {
        if (!/(xau|gold|price|last|close)/i.test(key)) {
          continue;
        }
        const value = toPositiveNumber(rawValue);
        if (value) {
          return value;
        }
      }
    }
  }

  throw new Error("Primary API returned incompatible format");
}

function parseGoldBackupCsv(text) {
  const line = String(text)
    .trim()
    .split(/\r?\n/)
    .find((row) => row.trim().length > 0);

  if (!line) {
    throw new Error("Backup API returned empty");
  }

  const parts = line.split(",").map((item) => item.trim());
  if (parts.length < 7) {
    throw new Error("Backup CSV structure is invalid");
  }

  // Stooq 格式: symbol,date,time,open,high,low,close,...
  const closeValue = toPositiveNumber(parts[6]);
  if (closeValue) {
    return closeValue;
  }

  const numberLike = parts
    .map((part) => toPositiveNumber(part))
    .filter((value) => Boolean(value));

  if (!numberLike.length) {
    throw new Error("Backup CSV did not find valid price");
  }

  return numberLike[numberLike.length - 1];
}

function parseUsdCnyRate(payload) {
  const candidates = [
    payload?.rates?.CNY,
    payload?.rates?.CNH,
    payload?.conversion_rates?.CNY,
    payload?.conversion_rates?.CNH,
    payload?.data?.rates?.CNY,
  ];

  for (const candidate of candidates) {
    const value = toPositiveNumber(candidate);
    if (value) {
      return value;
    }
  }

  throw new Error("Exchange rate API returned incompatible format");
}

function toPositiveNumber(input) {
  if (typeof input === "number" && Number.isFinite(input) && input > 0) {
    return input;
  }

  if (typeof input === "string") {
    const value = Number.parseFloat(input.replaceAll(",", "").trim());
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }

  return undefined;
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(Math.max(value, min), max);
}

function formatError(error) {
  if (!error) {
    return "Unknown error";
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

function requestJson(url) {
  return requestText(url).then((raw) => {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`Failed to parse JSON`);
    }
  });
}

function requestText(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new Error(`Invalid URL: ${url}`));
      return;
    }

    const transport = parsedUrl.protocol === "https:" ? https : http;
    const request = transport.get(
      url,
      {
        headers: {
          "User-Agent": "GoldWatcher/0.0.1",
          Accept: "*/*",
        },
      },
      (response) => {
        if (
          response.statusCode &&
          response.statusCode >= 300 &&
          response.statusCode < 400 &&
          response.headers.location
        ) {
          const redirected = new URL(response.headers.location, url).toString();
          response.resume();
          resolve(requestText(redirected, timeoutMs));
          return;
        }

        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const status = response.statusCode || 0;
          const body = Buffer.concat(chunks).toString("utf8");
          if (status < 200 || status >= 300) {
            reject(new Error(`HTTP ${status}: ${body.slice(0, 200)}`));
            return;
          }
          resolve(body);
        });
      }
    );

    request.on("error", () => {
      reject(new Error(`Request failed: ${url}`));
    });

    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`Request timed out (${timeoutMs}ms)`));
    });
  });
}

function getWebviewHtml() {
  const nonce = getNonce();

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Gold Terminal</title>
  <style>
    body {
      margin: 0;
      padding: 24px;
      background-color: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground);
      font-family: var(--vscode-font-family), -apple-system, BlinkMacSystemFont, sans-serif;
      font-size: var(--vscode-font-size, 13px);
      line-height: 1.5;
    }

    .container {
      max-width: 900px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }

    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid var(--vscode-panel-border);
      padding-bottom: 12px;
    }

    .title-area {
      display: flex;
      align-items: baseline;
      gap: 12px;
    }

    .title {
      font-size: 1.2em;
      font-weight: 600;
      margin: 0;
      color: var(--vscode-editor-foreground);
    }

    .status {
      font-size: 0.9em;
      color: var(--vscode-descriptionForeground);
    }

    .actions {
      display: flex;
      gap: 8px;
    }

    button {
      background-color: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border: 1px solid var(--vscode-contrastBorder, transparent);
      padding: 4px 12px;
      border-radius: 2px;
      cursor: pointer;
      font-family: inherit;
      font-size: inherit;
    }

    button:hover {
      background-color: var(--vscode-button-secondaryHoverBackground);
    }

    button.primary {
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }

    button.primary:hover {
      background-color: var(--vscode-button-hoverBackground);
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 16px;
    }

    .card {
      background-color: var(--vscode-editorWidget-background);
      border: 1px solid var(--vscode-widget-border);
      padding: 16px;
      border-radius: 4px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .card-title {
      font-size: 0.85em;
      color: var(--vscode-descriptionForeground);
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }

    .card-value {
      font-size: 1.8em;
      font-weight: 600;
      font-family: var(--vscode-editor-font-family), monospace;
      color: var(--vscode-editor-foreground);
    }

    .card-sub {
      font-size: 0.85em;
      color: var(--vscode-descriptionForeground);
      display: flex;
      justify-content: space-between;
    }

    .trend-up { color: var(--vscode-testing-iconPassed, #238636); }
    .trend-down { color: var(--vscode-testing-iconFailed, #da3633); }

    .panel-row {
      display: grid;
      grid-template-columns: 2fr 1fr;
      gap: 16px;
    }

    .chart-container {
      height: 140px;
      margin-top: 16px;
      border: 1px solid var(--vscode-widget-border);
      background-color: var(--vscode-editor-background);
      position: relative;
    }

    svg {
      width: 100%;
      height: 100%;
      overflow: visible;
      display: block;
    }

    .chart-line {
      fill: none;
      stroke: var(--vscode-charts-yellow, #cca700);
      stroke-width: 1.5;
      stroke-linejoin: round;
    }

    .chart-area {
      fill: var(--vscode-charts-yellow, #cca700);
      opacity: 0.1;
    }

    .chart-meta {
      display: flex;
      justify-content: space-between;
      font-size: 0.85em;
      color: var(--vscode-descriptionForeground);
      margin-top: 8px;
      font-family: var(--vscode-editor-font-family), monospace;
    }

    .form-group {
      margin-top: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .input-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .input-row label {
      font-size: 0.85em;
      color: var(--vscode-descriptionForeground);
    }

    .input-wrapper {
      display: flex;
      align-items: center;
      background-color: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border);
      border-radius: 2px;
      padding: 0 8px;
    }

    .input-wrapper:focus-within {
      border-color: var(--vscode-focusBorder);
    }

    .input-prefix, .input-suffix {
      color: var(--vscode-descriptionForeground);
      font-size: 0.9em;
      user-select: none;
    }

    input {
      flex: 1;
      background: transparent;
      color: var(--vscode-input-foreground);
      border: none;
      padding: 6px 8px;
      font-family: var(--vscode-editor-font-family), monospace;
      outline: none;
      width: 100%;
    }

    .footer {
      margin-top: 16px;
      padding-top: 16px;
      border-top: 1px solid var(--vscode-panel-border);
      font-size: 0.85em;
      color: var(--vscode-descriptionForeground);
      display: flex;
      justify-content: space-between;
    }

    .error {
      color: var(--vscode-errorForeground);
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title-area">
        <h1 class="title">Gold Terminal</h1>
        <span class="status" id="refreshState">Status: Active</span>
      </div>
      <div class="actions">
        <button id="stealthBtn">Toggle Stealth</button>
        <button id="refreshBtn" class="primary">Refresh</button>
      </div>
    </div>

    <div class="grid">
      <div class="card">
        <div class="card-title">USD / oz</div>
        <div class="card-value" id="usdOz">--</div>
        <div class="card-sub">
          <span>Spot Gold</span>
          <span id="usdOzChange">--</span>
        </div>
      </div>
      
      <div class="card">
        <div class="card-title">CNY / g</div>
        <div class="card-value" id="cnyGram">--</div>
        <div class="card-sub">
          <span>Converted</span>
        </div>
      </div>

      <div class="card">
        <div class="card-title">USD / CNY</div>
        <div class="card-value" id="usdCny">--</div>
        <div class="card-sub">
          <span>Exchange Rate</span>
        </div>
      </div>
    </div>

    <div class="panel-row">
      <div class="card">
        <div class="title">Trend Analysis</div>
        <div class="chart-container">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none">
            <path id="sparklineArea" class="chart-area" d=""></path>
            <path id="sparklineLine" class="chart-line" d=""></path>
          </svg>
        </div>
        <div class="chart-meta">
          <span id="trendMinMax">H: -- | L: --</span>
          <span id="trendChange">Δ: --</span>
        </div>
      </div>

      <div class="card">
        <div class="title">Calculator</div>
        <div class="form-group">
          <div class="input-row">
            <label>USD / oz</label>
            <div class="input-wrapper">
              <span class="input-prefix">$</span>
              <input id="usdInput" type="number" step="0.01" placeholder="0.00">
            </div>
          </div>
          <div class="input-row">
            <label>CNY / g</label>
            <div class="input-wrapper">
              <span class="input-prefix">¥</span>
              <input id="cnyInput" type="number" step="0.01" placeholder="0.00">
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="footer">
      <div id="updatedAt">Last Update: --</div>
      <div id="error" class="error"></div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const OZ_TO_GRAM = 31.1034768;
    const state = {
      quote: null,
      history: [],
      lastError: "",
      refreshing: false,
      config: {
        stealthMode: true,
        refreshIntervalSeconds: 30,
      }
    };

    const refs = {
      usdOz: document.getElementById("usdOz"),
      cnyGram: document.getElementById("cnyGram"),
      usdCny: document.getElementById("usdCny"),
      usdOzChange: document.getElementById("usdOzChange"),
      refreshState: document.getElementById("refreshState"),
      updatedAt: document.getElementById("updatedAt"),
      error: document.getElementById("error"),
      sparklineArea: document.getElementById("sparklineArea"),
      sparklineLine: document.getElementById("sparklineLine"),
      trendMinMax: document.getElementById("trendMinMax"),
      trendChange: document.getElementById("trendChange"),
      usdInput: document.getElementById("usdInput"),
      cnyInput: document.getElementById("cnyInput"),
      refreshBtn: document.getElementById("refreshBtn"),
      stealthBtn: document.getElementById("stealthBtn"),
    };

    refs.refreshBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "manualRefresh" });
    });

    refs.stealthBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "toggleStealth" });
    });

    refs.usdInput.addEventListener("input", () => {
      const input = Number.parseFloat(refs.usdInput.value);
      const rate = state.quote?.usdToCny;
      if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(rate) || rate <= 0) {
        refs.cnyInput.value = "";
        return;
      }
      const cnyPerGram = (input * rate) / OZ_TO_GRAM;
      refs.cnyInput.value = cnyPerGram.toFixed(2);
    });

    refs.cnyInput.addEventListener("input", () => {
      const input = Number.parseFloat(refs.cnyInput.value);
      const rate = state.quote?.usdToCny;
      if (!Number.isFinite(input) || input <= 0 || !Number.isFinite(rate) || rate <= 0) {
        refs.usdInput.value = "";
        return;
      }
      const usdPerOz = (input * OZ_TO_GRAM) / rate;
      refs.usdInput.value = usdPerOz.toFixed(2);
    });

    window.addEventListener("message", (event) => {
      const message = event.data;
      if (!message || message.type !== "state") return;
      Object.assign(state, message.payload || {});
      render();
    });

    function render() {
      refs.error.textContent = state.lastError ? "Error: " + state.lastError : "";
      
      if (state.refreshing) {
        refs.refreshState.textContent = "Status: Syncing...";
      } else {
        refs.refreshState.textContent = "Status: Active";
      }

      refs.stealthBtn.textContent = state.config?.stealthMode ? "Disable Stealth" : "Enable Stealth";

      if (!state.quote) {
        refs.updatedAt.textContent = "Waiting for data...";
        return;
      }

      const q = state.quote;
      refs.usdOz.textContent = q.usdPerOz.toFixed(2);
      refs.cnyGram.textContent = q.cnyPerGram.toFixed(2);
      refs.usdCny.textContent = q.usdToCny.toFixed(4);
      
      const date = new Date(q.fetchedAt);
      refs.updatedAt.textContent = "Last Update: " + date.toLocaleTimeString('en-US', { hour12: false });

      if (!refs.usdInput.value && !refs.cnyInput.value) {
        refs.usdInput.value = q.usdPerOz.toFixed(2);
        refs.cnyInput.value = q.cnyPerGram.toFixed(2);
      }

      renderSparkline(state.history || []);
    }

    function renderSparkline(history) {
      const values = history
        .map(item => Number(item.usdPerOz))
        .filter(Number.isFinite);

      if (values.length < 2) {
        refs.sparklineLine.setAttribute("d", "M 0,50 L 100,50");
        refs.sparklineArea.setAttribute("d", "M 0,50 L 100,50 L 100,100 L 0,100 Z");
        refs.trendMinMax.textContent = "Collecting data...";
        refs.trendChange.textContent = "--";
        refs.usdOzChange.textContent = "--";
        return;
      }

      const min = Math.min(...values);
      const max = Math.max(...values);
      const range = max - min || 1;
      
      const paddedMin = min - range * 0.1;
      const paddedMax = max + range * 0.1;
      const paddedRange = paddedMax - paddedMin;

      let pathD = "";
      values.forEach((val, i) => {
        const x = (i / (values.length - 1)) * 100;
        const y = 100 - ((val - paddedMin) / paddedRange) * 100;
        pathD += (i === 0 ? "M " : " L ") + x.toFixed(2) + "," + y.toFixed(2);
      });

      refs.sparklineLine.setAttribute("d", pathD);
      refs.sparklineArea.setAttribute("d", pathD + " L 100,100 L 0,100 Z");

      const first = values[0];
      const last = values[values.length - 1];
      const diff = last - first;
      const diffPercent = (diff / first) * 100;
      
      const isUp = diff >= 0;
      const sign = isUp ? "+" : "";
      const colorClass = isUp ? "trend-up" : "trend-down";

      refs.trendMinMax.textContent = \`H: \${max.toFixed(2)} | L: \${min.toFixed(2)}\`;
      
      const changeText = \`\${sign}\${diff.toFixed(2)} (\${sign}\${diffPercent.toFixed(2)}%)\`;
      refs.trendChange.innerHTML = \`<span class="\${colorClass}">\${changeText}</span>\`;
      refs.usdOzChange.innerHTML = \`<span class="\${colorClass}">\${changeText}</span>\`;
    }

    setInterval(() => {
      if (!state.quote || state.refreshing) return;
      const ageSeconds = Math.max(0, Math.floor((Date.now() - state.quote.fetchedAt) / 1000));
      if (ageSeconds > (state.config.refreshIntervalSeconds * 2)) {
        refs.refreshState.textContent = "Status: Delayed (" + ageSeconds + "s)";
        refs.refreshState.style.color = "var(--vscode-errorForeground)";
      } else {
        refs.refreshState.textContent = "Status: Active";
        refs.refreshState.style.color = "var(--vscode-descriptionForeground)";
      }
    }, 1000);

    vscode.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
}

function getNonce() {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i += 1) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

module.exports = {
  activate,
  deactivate,
};
