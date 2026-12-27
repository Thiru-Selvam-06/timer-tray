"use strict";
// Integrations tab backend: status detection, safe config merge, and
// connect/disconnect for hook-based apps and Claude Desktop.
// Pure Node (no Electron) so it can be unit-tested in isolation.

const fs = require("fs");
const os = require("os");
const path = require("path");

const AG_KEY = "timer-tray";
const MCP_NAME = "timer-tray";
const OUR_HOOK_MARK = ".kaggle_monitor/hook.py";
const STALE_AGENT_S = 12 * 3600;

const CARDS = [
  { id: "antigravity", name: "Antigravity", method: "hooks (~/.gemini/config/hooks.json) — MCP not configured", tracking: "Automatic (hooks)", kind: "hook", app: "antigravity", note: "Tracks agent tasks via hooks only (not MCP). Waiting alert: not available" },
  { id: "claude-code", name: "Claude Code", method: "hooks, ~/.claude/settings.json", tracking: "Automatic", kind: "hook", app: "claude-code" },
  { id: "cursor", name: "Cursor", method: "hooks, ~/.cursor/hooks.json", tracking: "Automatic", kind: "hook", app: "cursor", note: "Waiting alert: not available" },
  { id: "codex", name: "Codex CLI", method: "hooks, ~/.codex/hooks.json", tracking: "Automatic", kind: "hook", app: "codex" },
  { id: "kaggle", name: "Kaggle", method: "existing CLI login", tracking: "Jobs I pick", kind: "service" },
  { id: "github", name: "GitHub Actions", method: "gh auth login", tracking: "Repos I pick", kind: "service" },
  { id: "claude-desktop", name: "Claude Desktop", method: "existing mcp_server.py in claude_desktop_config.json", tracking: "Only when the AI calls the tool", kind: "desktop" },
  { id: "custom", name: "Custom", method: "MCP, status URL, command, jobrun.py", tracking: "As I set up", kind: "custom" },
  { id: "chatgpt", name: "ChatGPT", method: "none", tracking: "\u2014", kind: "unsupported" },
  { id: "claude-web", name: "claude.ai web", method: "none", tracking: "\u2014", kind: "unsupported" },
  { id: "gemini-web", name: "Gemini web", method: "none", tracking: "\u2014", kind: "unsupported" },
];

const FILE_KEY = {
  antigravity: "antigravity",
  "claude-code": "claudeCode",
  cursor: "cursor",
  codex: "codex",
  "claude-desktop": "claudeDesktop",
};

const STATUS_LABELS = {
  not_installed: "Not installed",
  not_connected: "Not connected",
  waiting: "Connected, waiting for first task",
  working: "Working",
  unsupported: "Not supported: no local way to read their tasks",
};

function basePaths(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
  const localData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  return {
    home,
    appData,
    localData,
    hookPy: path.join(home, ".kaggle_monitor", "hook.py"),
    agentsDir: path.join(home, ".kaggle_monitor", "agents"),
    mcpServer: path.join(home, ".kaggle_monitor", "mcp_server.py"),
    kaggleCreds: path.join(env.KAGGLE_CONFIG_DIR || path.join(home, ".kaggle"), "kaggle.json"),
    antigravity: path.join(home, ".gemini", "config", "hooks.json"),
    claudeCode: path.join(home, ".claude", "settings.json"),
    cursor: path.join(home, ".cursor", "hooks.json"),
    codex: path.join(codexHome, "hooks.json"),
    claudeDesktop: path.join(appData, "Claude", "claude_desktop_config.json"),
  };
}

function exists(p) {
  try { return fs.existsSync(p); } catch (e) { return false; }
}
function dirExists(p) {
  try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
}

function searchPath(names, pathVal) {
  const dirs = String(pathVal || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ".com", ""] : [""];
  for (const d of dirs) {
    if (/[\\/]WindowsApps[\\/]?$/i.test(d)) continue;
    for (const n of names) {
      for (const e of exts) {
        const p = path.join(d, n + e);
        if (exists(p) && !dirExists(p)) return p;
      }
    }
  }
  return null;
}

const pathCache = new Map();
function findOnPath(names, env = process.env) {
  const pathVal = env.PATH || env.Path || "";
  if (env === process.env) {
    const key = names.join(",") + "|" + pathVal;
    if (pathCache.has(key)) return pathCache.get(key);
    const found = searchPath(names, pathVal);
    pathCache.set(key, found);
    return found;
  }
  return searchPath(names, pathVal);
}

const pythonCache = new Map();
function findPython(env = process.env) {
  if (env.TIMER_TRAY_PYTHON) return env.TIMER_TRAY_PYTHON;
  const pathVal = env.PATH || env.Path || "";
  if (env === process.env && pythonCache.has(pathVal)) return pythonCache.get(pathVal);
  const names = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  let py = searchPath(names, pathVal);
  if (!py) {
    const local = env.LOCALAPPDATA || path.join(env.USERPROFILE || os.homedir(), "AppData", "Local");
    const base = path.join(local, "Programs", "Python");
    try {
      const dirs = fs.readdirSync(base).sort().reverse();
      for (const d of dirs) {
        const p = path.join(base, d, "python.exe");
        if (exists(p)) { py = p; break; }
      }
    } catch (e) {}
  }
  if (!py) py = process.platform === "win32" ? "python" : "python3";
  if (env === process.env) pythonCache.set(pathVal, py);
  return py;
}

function hookCommand(py, hookPy, app, event) {
  return '"' + py + '" "' + hookPy + '" ' + app + ' ' + event;
}

function normCmd(cmd) {
  return String(cmd || "").replace(/\\/g, "/").toLowerCase();
}

function isOursForApp(cmd, app) {
  const c = normCmd(cmd);
  if (!c.includes(OUR_HOOK_MARK)) return false;
  const token = String(app || "").replace(/[^a-z0-9_-]/gi, "").toLowerCase();
  return new RegExp("hook\\.py[\"']?\\s+" + token + "\\s+(start|stop|waiting|resume)(\\s|[\"']|$)").test(c);
}

function isOursEvent(cmd, app, event) {
  const c = normCmd(cmd);
  if (!c.includes(OUR_HOOK_MARK)) return false;
  const token = String(app || "").replace(/[^a-z0-9_-]/gi, "").toLowerCase();
  return new RegExp("hook\\.py[\"']?\\s+" + token + "\\s+" + String(event).toLowerCase() + "(\\s|[\"']|$)").test(c);
}

function cmdHasToken(cmd, token) {
  return new RegExp("\\s" + token + "\\s*[\"']?\\s*$", "i").test(normCmd(cmd));
}

function isObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function readDoc(file) {
  if (!exists(file)) return { exists: false, doc: {} };
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) return { exists: true, doc: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(path.basename(file) + " is not valid JSON \u2014 fix it before connecting");
  }
  if (!isObj(parsed)) throw new Error(path.basename(file) + " must contain a JSON object");
  return { exists: true, doc: parsed };
}

function backupFile(file) {
  if (!exists(file)) return null;
  const bak = file + ".bak";
  if (!exists(bak)) fs.copyFileSync(file, bak);
  return bak;
}

function writeDoc(file, doc) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(doc, null, 2) + "\n";
  JSON.parse(text);
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

// ---- hook config formats ----

// Grouped format (Claude Code settings.json, Codex hooks.json):
// { hooks: { Event: [ { matcher?, hooks: [ { type, command, ... } ] } ] } }
function groupedCommands(doc, app) {
  const out = [];
  if (!isObj(doc.hooks)) return out;
  for (const [ev, groups] of Object.entries(doc.hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!isObj(g) || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (isObj(h) && typeof h.command === "string" && isOursForApp(h.command, app)) {
          out.push({ event: ev, command: h.command });
        }
      }
    }
  }
  return out;
}

function addGroupedHook(doc, app, event, command) {
  const out = Object.assign({}, doc);
  if (out.hooks !== undefined && !isObj(out.hooks)) throw new Error("hooks in config is not an object");
  const hooks = isObj(out.hooks) ? Object.assign({}, out.hooks) : {};
  const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
  const next = [];
  for (const g of groups) {
    if (!isObj(g) || !Array.isArray(g.hooks)) { next.push(g); continue; }
    const kept = g.hooks.filter((h) => !(isObj(h) && isOursForApp(h.command, app)));
    if (kept.length) next.push(Object.assign({}, g, { hooks: kept }));
  }
  next.push({ hooks: [{ type: "command", command, timeout: 10 }] });
  hooks[event] = next;
  out.hooks = hooks;
  return out;
}

function removeGroupedApp(doc, app) {
  const out = Object.assign({}, doc);
  if (!isObj(out.hooks)) return out;
  const hooks = {};
  for (const [ev, groups] of Object.entries(out.hooks)) {
    if (!Array.isArray(groups)) { hooks[ev] = groups; continue; }
    const next = [];
    for (const g of groups) {
      if (!isObj(g) || !Array.isArray(g.hooks)) { next.push(g); continue; }
      const kept = g.hooks.filter((h) => !(isObj(h) && isOursForApp(h.command, app)));
      if (kept.length) next.push(Object.assign({}, g, { hooks: kept }));
    }
    if (next.length) hooks[ev] = next;
  }
  if (Object.keys(hooks).length) out.hooks = hooks; else delete out.hooks;
  return out;
}

// Antigravity: { "timer-tray": { "PreInvocation": [ {type,command,timeout} ], "Stop": [...] } }
function antigravityCommands(doc) {
  const out = [];
  const blk = isObj(doc) && isObj(doc[AG_KEY]) ? doc[AG_KEY] : null;
  if (!blk) return out;
  for (const ev of ["PreInvocation", "Stop"]) {
    const arr = blk[ev];
    if (!Array.isArray(arr)) continue;
    for (const h of arr) {
      if (isObj(h) && typeof h.command === "string" && isOursForApp(h.command, "antigravity")) {
        out.push({ event: ev, command: h.command });
      }
    }
  }
  return out;
}

function addAntigravity(doc, startCmd, stopCmd) {
  const out = Object.assign({}, doc);
  const prev = isObj(out[AG_KEY]) ? Object.assign({}, out[AG_KEY]) : {};
  prev.PreInvocation = [{ type: "command", command: startCmd, timeout: 10 }];
  prev.Stop = [{ type: "command", command: stopCmd, timeout: 10 }];
  out[AG_KEY] = prev;
  return out;
}

function removeAntigravity(doc) {
  const out = Object.assign({}, doc);
  if (!isObj(out[AG_KEY])) return out;
  const blk = Object.assign({}, out[AG_KEY]);
  for (const ev of Object.keys(blk)) {
    if (!Array.isArray(blk[ev])) continue;
    const kept = blk[ev].filter((h) => !(isObj(h) && isOursForApp(h.command, "antigravity")));
    if (kept.length) blk[ev] = kept; else delete blk[ev];
  }
  if (Object.keys(blk).length) out[AG_KEY] = blk; else delete out[AG_KEY];
  return out;
}

// Cursor: { "version": 1, "hooks": { "beforeSubmitPrompt": [ { "command": "..." } ] } }
function cursorCommands(doc, app) {
  const out = [];
  if (!isObj(doc.hooks)) return out;
  for (const [ev, arr] of Object.entries(doc.hooks)) {
    if (!Array.isArray(arr)) continue;
    for (const h of arr) {
      if (isObj(h) && typeof h.command === "string" && isOursForApp(h.command, app)) {
        out.push({ event: ev, command: h.command });
      }
    }
  }
  return out;
}

function addCursorHook(doc, app, event, command) {
  const out = Object.assign({}, doc);
  if (out.version === undefined) out.version = 1;
  if (out.hooks !== undefined && !isObj(out.hooks)) throw new Error("hooks in config is not an object");
  const hooks = isObj(out.hooks) ? Object.assign({}, out.hooks) : {};
  const arr = Array.isArray(hooks[event]) ? hooks[event].filter((h) => !(isObj(h) && isOursForApp(h.command, app))) : [];
  arr.push({ command });
  hooks[event] = arr;
  out.hooks = hooks;
  return out;
}

function removeCursorApp(doc, app) {
  const out = Object.assign({}, doc);
  if (!isObj(out.hooks)) return out;
  const hooks = {};
  for (const [ev, arr] of Object.entries(out.hooks)) {
    if (!Array.isArray(arr)) { hooks[ev] = arr; continue; }
    const kept = arr.filter((h) => !(isObj(h) && isOursForApp(h.command, app)));
    if (kept.length) hooks[ev] = kept;
  }
  if (Object.keys(hooks).length) out.hooks = hooks; else delete out.hooks;
  return out;
}

// Claude Desktop: { "mcpServers": { "timer-tray": { "command": "<python>", "args": [".../mcp_server.py"] } } }
function desktopHasServer(doc) {
  if (!isObj(doc.mcpServers)) return false;
  for (const [k, v] of Object.entries(doc.mcpServers)) {
    if (!isObj(v)) continue;
    if (k === MCP_NAME) return true;
    const cmd = normCmd(v.command);
    const args = Array.isArray(v.args) ? v.args.map((a) => normCmd(a)) : [];
    if (cmd.includes(".kaggle_monitor/mcp_server.py")) return true;
    if (args.some((a) => a.endsWith(".kaggle_monitor/mcp_server.py") || a.endsWith("/mcp_server.py"))) return true;
  }
  return false;
}

function addDesktopServer(doc, py, mcpServer) {
  const out = Object.assign({}, doc);
  if (out.mcpServers !== undefined && !isObj(out.mcpServers)) {
    throw new Error("mcpServers in claude_desktop_config.json is not an object");
  }
  const servers = Object.assign({}, out.mcpServers || {});
  servers[MCP_NAME] = { command: py, args: [String(mcpServer).replace(/\\/g, "/")] };
  out.mcpServers = servers;
  return out;
}

function removeDesktopServer(doc) {
  const out = Object.assign({}, doc);
  if (!isObj(out.mcpServers)) return out;
  const servers = Object.assign({}, out.mcpServers);
  delete servers[MCP_NAME];
  if (Object.keys(servers).length) out.mcpServers = servers; else delete out.mcpServers;
  return out;
}

// ---- installed / connected detection ----

function readAgentTasks(agentsDir) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(agentsDir); } catch (e) { return out; }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(agentsDir, n), "utf8"));
      if (isObj(doc) && doc.app) out.push(doc);
    } catch (e) {}
  }
  return out;
}

function agentActiveApps(agentsDir) {
  const nowS = Date.now() / 1000;
  const apps = new Set();
  for (const t of readAgentTasks(agentsDir)) {
    const st = String(t.status || "");
    const upd = Number(t.updated_at || t.started_at || 0);
    if ((st === "running" || st === "waiting") && (!upd || nowS - upd <= STALE_AGENT_S)) {
      apps.add(String(t.app));
    }
  }
  return apps;
}

function installedState(P, env) {
  const onPath = (names) => !!findOnPath(names, env);
  const localPrograms = path.join(P.localData, "Programs");
  // kaggle lives in Python Scripts; also check common install dirs if PATH misses it
  let kaggleExe = onPath(["kaggle"]);
  if (!kaggleExe) {
    try {
      const pyBase = path.join(localPrograms, "Python");
      for (const d of fs.readdirSync(pyBase)) {
        const p = path.join(pyBase, d, "Scripts", "kaggle.exe");
        if (exists(p)) { kaggleExe = p; break; }
      }
    } catch (e) {}
  }
  let ghExe = onPath(["gh"]);
  const progFiles = env.ProgramFiles || env.PROGRAMFILES || "C:\\Program Files";
  if (!ghExe && exists(path.join(progFiles, "GitHub CLI", "gh.exe"))) {
    ghExe = path.join(progFiles, "GitHub CLI", "gh.exe");
  }
  const codexDir = path.dirname(P.codex);
  return {
    antigravity: dirExists(path.join(P.home, ".gemini")) || exists(path.join(localPrograms, "Antigravity IDE")) || onPath(["antigravity", "antigravity-ide", "agy"]),
    "claude-code": dirExists(path.join(P.home, ".claude")) || onPath(["claude"]),
    cursor: dirExists(path.join(P.home, ".cursor")) || exists(path.join(localPrograms, "cursor", "Cursor.exe")) || exists(path.join(localPrograms, "cursor", "resources", "app", "package.json")) || onPath(["cursor"]),
    codex: dirExists(codexDir) || onPath(["codex"]),
    "claude-desktop": exists(P.claudeDesktop) || dirExists(path.dirname(P.claudeDesktop)) || dirExists(path.join(localPrograms, "Claude")) || dirExists(path.join(P.localData, "AnthropicClaude")),
    kaggle: !!kaggleExe,
    github: !!ghExe,
  };
}

function kaggleAuthed(P, env) {
  if (exists(P.kaggleCreds)) return true;
  return !!(env.KAGGLE_USERNAME && env.KAGGLE_KEY);
}

function ghAuthed(P) {
  return exists(path.join(P.appData, "GitHub CLI", "hosts.yml")) || exists(path.join(P.home, ".config", "gh", "hosts.yml"));
}

function hookStatus(P, def, installed, activeApps) {
  const file = P[FILE_KEY[def.id]];
  let doc = null;
  let warning = null;
  let connected = false;
  let hasAny = false;
  try { doc = readDoc(file).doc; } catch (e) { warning = e.message; }
  if (doc) {
    let cmds;
    if (def.id === "antigravity") cmds = antigravityCommands(doc);
    else if (def.id === "cursor") cmds = cursorCommands(doc, "cursor");
    else cmds = groupedCommands(doc, def.app);
    hasAny = cmds.length > 0;
    connected = cmds.some((c) => cmdHasToken(c.command, "start")) && cmds.some((c) => cmdHasToken(c.command, "stop"));
  }
  const working = activeApps.has(def.id);
  if (connected) {
    return { status: working ? "working" : "waiting", connected: true, has_any: hasAny, can_connect: false, can_disconnect: true, warning };
  }
  return {
    status: installed ? "not_connected" : "not_installed",
    connected: false,
    has_any: hasAny,
    can_connect: true,
    can_disconnect: hasAny,
    warning,
  };
}

function desktopStatus(P, installed, ctx) {
  let doc = null;
  let warning = null;
  let connected = false;
  let hasAny = false;
  try { doc = readDoc(P.claudeDesktop).doc; } catch (e) { warning = e.message; }
  if (doc && isObj(doc.mcpServers)) {
    connected = desktopHasServer(doc);
    hasAny = !!doc.mcpServers[MCP_NAME];
  }
  if (connected) {
    return {
      status: ctx.claude_desktop_active ? "working" : "waiting",
      connected: true,
      has_any: hasAny,
      can_connect: false,
      can_disconnect: hasAny,
      warning,
    };
  }
  return {
    status: installed ? "not_connected" : "not_installed",
    connected: false,
    has_any: hasAny,
    can_connect: true,
    can_disconnect: hasAny,
    warning,
  };
}

function serviceStatus(id, P, env, inst, ctx) {
  const activeTypes = ctx.activeTypes || {};
  if (id === "kaggle") {
    if (!inst.kaggle) return { status: "not_installed", note: "kaggle CLI not found on PATH", can_connect: false, can_disconnect: false };
    if (!kaggleAuthed(P, env)) return { status: "not_connected", note: "kaggle.json not found \u2014 log in with the Kaggle CLI", can_connect: false, can_disconnect: false };
    return { status: activeTypes.kaggle ? "working" : "waiting", note: "Uses your existing Kaggle CLI login", can_connect: false, can_disconnect: false };
  }
  if (!inst.github) return { status: "not_installed", note: "gh CLI not found on PATH", can_connect: false, can_disconnect: false };
  if (!ghAuthed(P)) return { status: "not_connected", note: "Run: gh auth login", can_connect: false, can_disconnect: false };
  return { status: activeTypes.github ? "working" : "waiting", note: "Uses your existing gh login", can_connect: false, can_disconnect: false };
}

function customStatus(ctx) {
  const activeTypes = ctx.activeTypes || {};
  if (activeTypes.custom) return { status: "working", note: "Manual jobs are running", can_connect: false, can_disconnect: false, action: "manual" };
  if (ctx.has_custom_setup) return { status: "waiting", note: "Manual MCP / job setup configured", can_connect: false, can_disconnect: false, action: "manual" };
  return { status: "not_connected", note: "Set up below: MCP, status URL, command, jobrun.py", can_connect: false, can_disconnect: false, action: "manual" };
}

function statusAll(opts = {}) {
  const env = opts.env || process.env;
  const P = basePaths(env);
  const ctx = opts.ctx || {};
  const inst = installedState(P, env);
  const activeApps = agentActiveApps(P.agentsDir);
  const cards = CARDS.map((def) => {
    const base = { id: def.id, name: def.name, method: def.method, tracking: def.tracking, kind: def.kind };
    if (def.note) base.note = def.note;
    if (def.kind === "unsupported") {
      return Object.assign(base, {
        unsupported: true,
        status: "unsupported",
        status_label: STATUS_LABELS.unsupported,
        message: STATUS_LABELS.unsupported,
        can_connect: false,
        can_disconnect: false,
      });
    }
    let st;
    if (def.kind === "hook") {
      st = hookStatus(P, def, !!inst[def.id], activeApps);
      st.file = P[FILE_KEY[def.id]];
    } else if (def.kind === "desktop") {
      st = desktopStatus(P, !!inst["claude-desktop"], ctx);
      st.file = P.claudeDesktop;
    } else if (def.kind === "service") {
      st = serviceStatus(def.id, P, env, inst, ctx);
    } else {
      st = customStatus(ctx);
    }
    st.status_label = STATUS_LABELS[st.status] || st.status;
    return Object.assign(base, st);
  });
  return { ok: true, cards };
}

// ---- plan / connect / disconnect ----

function defineCard(id) {
  const def = CARDS.find((c) => c.id === id);
  if (!def) throw new Error("Unknown integration");
  return def;
}

function appCommands(id, P, env, py) {
  const def = defineCard(id);
  return {
    start: hookCommand(py, P.hookPy, def.app, "start"),
    stop: hookCommand(py, P.hookPy, def.app, "stop"),
  };
}

function planFor(id, opts = {}) {
  const action = opts.action === "disconnect" ? "disconnect" : "connect";
  const env = opts.env || process.env;
  const P = basePaths(env);
  const py = opts.python || findPython(env);
  const def = defineCard(id);
  if (def.kind === "unsupported") throw new Error(def.name + " cannot be connected");
  if (def.kind === "service" || def.kind === "custom") throw new Error(def.name + " has no Connect action");
  const file = P[FILE_KEY[id]];
  const exist = exists(file);
  const changes = [];
  let commands = null;
  if (def.kind === "hook") {
    commands = appCommands(id, P, env, py);
    if (id === "antigravity") {
      changes.push(action === "connect"
        ? 'Add key "timer-tray" with PreInvocation and Stop command hooks (timeout 10)'
        : 'Remove only the "timer-tray" hooks; keep every other key');
    } else if (id === "cursor") {
      changes.push(action === "connect"
        ? "Add beforeSubmitPrompt and stop hooks (version 1 format)"
        : "Remove only Timer Tray beforeSubmitPrompt/stop entries; keep other hooks");
    } else {
      changes.push(action === "connect"
        ? "Add UserPromptSubmit and Stop hooks (timeout 10)"
        : "Remove only Timer Tray UserPromptSubmit/Stop entries; keep other hooks and settings");
    }
    if (action === "connect") {
      changes.push("Start hook: " + commands.start);
      changes.push("Stop hook: " + commands.stop);
      if (id === "codex") changes.push("Codex CLI skips new hooks until you trust them in /hooks");
      if (id === "antigravity") changes.push("Reload Antigravity so it picks up the hooks file");
      if (id === "claude-code") changes.push("Restart or reload Claude Code sessions to load hooks");
    }
  } else {
    if (action === "connect") {
      changes.push('Add "timer-tray" to mcpServers running ' + P.mcpServer.replace(/\\/g, "/"));
      changes.push("Command: " + py);
    } else {
      changes.push('Remove only the "timer-tray" entry from mcpServers; keep all other servers');
    }
  }
  let parseError = null;
  if (exist) {
    try { readDoc(file); } catch (e) { parseError = e.message; }
  }
  return {
    ok: true,
    id,
    action,
    name: def.name,
    kind: def.kind,
    file,
    exists: exist,
    backup: exist ? file + ".bak" : null,
    changes,
    commands,
    parse_error: parseError,
  };
}

function connect(id, opts = {}) {
  if (!opts.confirm) throw new Error("Confirmation required");
  const env = opts.env || process.env;
  const P = basePaths(env);
  const py = opts.python || findPython(env);
  const def = defineCard(id);
  if (def.kind === "unsupported" || def.kind === "service" || def.kind === "custom") {
    throw new Error(def.name + " cannot be connected here");
  }
  const file = P[FILE_KEY[id]];
  const doc = readDoc(file).doc;
  const bak = backupFile(file);
  if (def.kind === "desktop") {
    writeDoc(file, addDesktopServer(doc, py, P.mcpServer));
    return { ok: true, id, file, backup: bak };
  }
  const cmds = appCommands(id, P, env, py);
  let out;
  if (id === "antigravity") {
    out = addAntigravity(doc, cmds.start, cmds.stop);
  } else if (id === "cursor") {
    out = addCursorHook(doc, "cursor", "beforeSubmitPrompt", cmds.start);
    out = addCursorHook(out, "cursor", "stop", cmds.stop);
  } else if (id === "claude-code") {
    out = addGroupedHook(doc, "claude-code", "UserPromptSubmit", cmds.start);
    out = addGroupedHook(out, "claude-code", "Stop", cmds.stop);
  } else {
    out = addGroupedHook(doc, "codex", "UserPromptSubmit", cmds.start);
    out = addGroupedHook(out, "codex", "Stop", cmds.stop);
  }
  writeDoc(file, out);
  return { ok: true, id, file, backup: bak };
}

function disconnect(id, opts = {}) {
  if (!opts.confirm) throw new Error("Confirmation required");
  const env = opts.env || process.env;
  const P = basePaths(env);
  const def = defineCard(id);
  if (def.kind !== "hook" && def.kind !== "desktop") {
    throw new Error(def.name + " has nothing to disconnect");
  }
  const file = P[FILE_KEY[id]];
  if (!exists(file)) return { ok: true, id, file, removed: false, note: "Config file does not exist" };
  const doc = readDoc(file).doc;
  const bak = backupFile(file);
  let out;
  if (def.kind === "desktop") out = removeDesktopServer(doc);
  else if (id === "antigravity") out = removeAntigravity(doc);
  else if (id === "cursor") out = removeCursorApp(doc, "cursor");
  else out = removeGroupedApp(doc, def.app);
  writeDoc(file, out);
  return { ok: true, id, file, backup: bak, removed: true };
}

module.exports = {
  CARDS,
  STATUS_LABELS,
  basePaths,
  findPython,
  hookCommand,
  statusAll,
  plan: planFor,
  connect,
  disconnect,
  readDoc,
  isOursForApp,
};
