// omo-model-sync — local OpenCode 2.x server plugin.
// Keeps native agent markdown, sessions, and OMO-Slim sidebar state in sync with
// oh-my-opencode-slim.json (the file written by CC Switch).
// Event-driven only: no polling, no intervals. See README.md.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { fileURLToPath } from "node:url";

const PLUGIN_ID = "omo-model-sync";
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const OMO_CONFIG_NAME = "oh-my-opencode-slim.json";
const OMO_CONFIG_JSONC_NAME = "oh-my-opencode-slim.jsonc";
const COMMAND_NAME = "omo-model-sync";
const COMMAND_DESCRIPTION = "Sync OMO agent models from oh-my-opencode-slim.json now";
const MAX_SESSIONS = 5000;
const SESSIONS_PAGE_LIMIT = 200;
const SIDEBAR_GUARD_MS = 10000;
const OMO_PRESET_PREFIX = (() => {
  let hex = "";
  for (const ch of "oh-my-opencode-slim") {
    hex += ch.codePointAt(0).toString(16).padStart(4, "0");
  }
  return `plugin:${hex}:session-preset/v1/`;
})();

const DEFAULT_CONFIG = Object.freeze({
  syncOnStartup: true,
  watchConfig: true,
  syncAgentMd: true,
  syncSessions: true,
  syncSidebarState: true,
  syncSessionPresets: true,
  excludeAgents: [],
  retryOnParseErrorMs: 80,
});

function log(...args) {
  try {
    console.warn(`[${PLUGIN_ID}]`, ...args);
  } catch {
    // never let logging break the host
  }
}

function errMessage(err) {
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeVariant(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function watcherFilename(filename) {
  if (typeof filename === "string") return filename;
  if (Buffer.isBuffer(filename)) return filename.toString("utf8");
  if (filename != null) return String(filename);
  return null;
}

function applyConfigLayer(config, layer) {
  if (!isPlainObject(layer)) return false;
  for (const key of [
    "syncOnStartup",
    "watchConfig",
    "syncAgentMd",
    "syncSessions",
    "syncSidebarState",
    "syncSessionPresets",
  ]) {
    if (typeof layer[key] === "boolean") config[key] = layer[key];
  }
  if (Array.isArray(layer.excludeAgents)) {
    config.excludeAgents = layer.excludeAgents.filter((v) => typeof v === "string");
  }
  if (
    typeof layer.retryOnParseErrorMs === "number" &&
    Number.isFinite(layer.retryOnParseErrorMs) &&
    layer.retryOnParseErrorMs >= 0
  ) {
    config.retryOnParseErrorMs = layer.retryOnParseErrorMs;
  }
  return true;
}

function readConfigLayerSync(filePath, label, config) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err && err.code !== "ENOENT") {
      log(`ignoring unreadable ${label}: ${errMessage(err)}`);
    }
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    log(`ignoring invalid JSON in ${label}: ${errMessage(err)}`);
    return;
  }
  if (!isPlainObject(parsed)) {
    log(`ignoring ${label}: not a JSON object`);
    return;
  }
  applyConfigLayer(config, parsed);
}

// Precedence (highest to lowest): ctx.options > user override file >
// package-local config.json > DEFAULT_CONFIG. Each layer overrides only present valid keys.
function loadPluginConfigSync(options) {
  const config = {
    ...DEFAULT_CONFIG,
    excludeAgents: [],
  };
  readConfigLayerSync(path.join(PLUGIN_DIR, "config.json"), "package config.json", config);
  readConfigLayerSync(
    path.join(os.homedir(), ".config", "opencode", "omo-model-sync.json"),
    "user config omo-model-sync.json",
    config,
  );
  if (options !== undefined) {
    if (isPlainObject(options)) applyConfigLayer(config, options);
    else log("ignoring ctx.options: not a JSON object");
  }
  return config;
}

function resolveDataRoot() {
  const xdg = typeof process.env.XDG_DATA_HOME === "string" ? process.env.XDG_DATA_HOME.trim() : "";
  const base = xdg ? xdg : path.join(os.homedir(), ".local", "share");
  return path.join(base, "opencode");
}

function projectHash(directory) {
  return crypto.createHash("sha256").update(path.resolve(directory)).digest("hex").slice(0, 12);
}

// Parse "providerID/id#variant" (or an object {id, providerID, variant}).
function parseModelEntry(entry) {
  if (typeof entry === "string") {
    let value = entry.trim();
    if (!value) return null;
    let variant;
    const hashIndex = value.lastIndexOf("#");
    if (hashIndex > 0) {
      const maybeVariant = value.slice(hashIndex + 1).trim();
      if (maybeVariant) variant = maybeVariant;
      value = value.slice(0, hashIndex);
    }
    const slashIndex = value.indexOf("/");
    if (slashIndex <= 0 || slashIndex === value.length - 1) return null;
    const providerID = value.slice(0, slashIndex).trim();
    const id = value.slice(slashIndex + 1).trim();
    if (!providerID || !id) return null;
    return { providerID, id, variant };
  }
  if (isPlainObject(entry)) {
    let id = typeof entry.id === "string" ? entry.id.trim() : "";
    let providerID = typeof entry.providerID === "string" ? entry.providerID.trim() : "";
    let variant = normalizeVariant(entry.variant);
    if (!id && typeof entry.model === "string") return parseModelEntry(entry.model);
    if (id) {
      const hashIndex = id.lastIndexOf("#");
      if (hashIndex > 0) {
        const maybeVariant = id.slice(hashIndex + 1).trim();
        if (maybeVariant && !variant) variant = maybeVariant;
        id = id.slice(0, hashIndex).trim();
      }
    }
    if (!providerID && id.includes("/")) {
      const parsed = parseModelEntry(id);
      if (parsed) return { ...parsed, variant: variant ?? parsed.variant };
    }
    if (!providerID || !id) return null;
    return { providerID, id, variant };
  }
  return null;
}

// omo json agents.<name>: model is a string or a fallback array (first entry wins).
function extractPrimaryModel(agentConfig) {
  if (!isPlainObject(agentConfig)) return null;
  const model = agentConfig.model;
  let primary = null;
  if (Array.isArray(model)) {
    if (model.length === 0) return null;
    primary = parseModelEntry(model[0]);
  } else if (model !== undefined) {
    primary = parseModelEntry(model);
  }
  if (!primary) return null;
  const topLevelVariant = normalizeVariant(agentConfig.variant);
  return {
    providerID: primary.providerID,
    id: primary.id,
    variant: topLevelVariant ?? primary.variant,
  };
}

function computeDesired(omoConfig, pluginConfig) {
  const desired = new Map();
  const agents = isPlainObject(omoConfig) && isPlainObject(omoConfig.agents) ? omoConfig.agents : {};
  const excluded = new Set(pluginConfig.excludeAgents);
  for (const [name, agentConfig] of Object.entries(agents)) {
    if (excluded.has(name)) continue;
    const model = extractPrimaryModel(agentConfig);
    if (!model) continue;
    desired.set(name, model);
  }
  return desired;
}

function modelKey(model) {
  return `${model.providerID}/${model.id}`;
}

function fullModelString(model) {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

function signatureOf(desired) {
  const rows = [...desired.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, model]) => [name, model.providerID, model.id, model.variant ?? null]);
  return JSON.stringify(rows);
}

function sameModel(existing, want) {
  if (!isPlainObject(existing)) return false;
  return (
    existing.providerID === want.providerID &&
    existing.id === want.id &&
    (normalizeVariant(existing.variant) ?? null) === (want.variant ?? null)
  );
}

function presetModelMatches(existing, want) {
  if (!isPlainObject(existing)) return false;
  const keys = Object.keys(existing);
  if (keys.length !== (want.variant ? 3 : 2)) return false;
  if (existing.providerID !== want.providerID || existing.id !== want.id) return false;
  return (normalizeVariant(existing.variant) ?? null) === (want.variant ?? null);
}

// Mutates profile entries in bundle.profiles / execution.profiles for desired agents.
function applyDesiredPresetProfiles(scope, desired) {
  if (!isPlainObject(scope)) return false;
  const profiles = scope.profiles;
  if (!isPlainObject(profiles)) return false;
  let changed = false;
  for (const [agent, profile] of Object.entries(profiles)) {
    const want = desired.get(agent);
    if (!want || !isPlainObject(profile)) continue;
    if (!presetModelMatches(profile.model, want)) {
      const nextModel = { providerID: want.providerID, id: want.id };
      if (want.variant) nextModel.variant = want.variant;
      profile.model = nextModel;
      changed = true;
    }
    const nextSidebarModel = `${want.providerID}/${want.id}`;
    if (profile.sidebarModel !== nextSidebarModel) {
      profile.sidebarModel = nextSidebarModel;
      changed = true;
    }
    if (want.variant) {
      if (profile.sidebarVariant !== want.variant) {
        profile.sidebarVariant = want.variant;
        changed = true;
      }
    } else if (Object.prototype.hasOwnProperty.call(profile, "sidebarVariant")) {
      delete profile.sidebarVariant;
      changed = true;
    }
  }
  return changed;
}

// Rewrite only the frontmatter `model:` line (or insert it before the closing ---).
// Returns null when the content has no recognizable frontmatter. Preserves all other bytes.
function updateFrontmatterModel(content, modelValue) {
  if (typeof content !== "string") return null;
  let text = content;
  let bom = "";
  if (text.charCodeAt(0) === 0xfeff) {
    bom = "\uFEFF";
    text = text.slice(1);
  }
  const open = /^---[ \t]*(\r?\n)/.exec(text);
  if (!open) return null;
  const nl = open[1];
  const bodyStart = open[0].length;
  const rest = text.slice(bodyStart);
  const closeMatch = /^(---[ \t]*)(?=\r?\n|$)/m.exec(rest);
  if (!closeMatch) return null;
  const closeStart = bodyStart + closeMatch.index;
  const body = text.slice(bodyStart, closeStart);
  const modelLine = `model: ${modelValue}`;
  const existingLine = /^model[ \t]*:[^\r\n]*/m.exec(body);
  let nextBody;
  if (existingLine) {
    nextBody = body.slice(0, existingLine.index) + modelLine + body.slice(existingLine.index + existingLine[0].length);
  } else if (body.length === 0) {
    nextBody = modelLine + nl;
  } else if (body.endsWith("\n")) {
    nextBody = body + modelLine + nl;
  } else {
    nextBody = body + nl + modelLine + nl;
  }
  return bom + text.slice(0, bodyStart) + nextBody + text.slice(closeStart);
}

async function atomicWrite(filePath, content, mode) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${PLUGIN_ID}-tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    if (mode !== undefined) {
      await fsp.writeFile(tmpPath, content, { encoding: "utf8", mode });
      try {
        await fsp.chmod(tmpPath, mode);
      } catch {
        // best effort; rename below still succeeds
      }
    } else {
      await fsp.writeFile(tmpPath, content, "utf8");
    }
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

async function backupFile(backupDir, agentName, originalContent) {
  await fsp.mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const digest = crypto.createHash("sha256").update(originalContent).digest("hex").slice(0, 8);
  const backupPath = path.join(backupDir, `${agentName}.md.${stamp}.${digest}.bak`);
  await fsp.writeFile(backupPath, originalContent, "utf8");
  return backupPath;
}

export default {
  id: PLUGIN_ID,

  async setup(ctx) {
    const config = loadPluginConfigSync(ctx?.options);
    const configDir = path.join(os.homedir(), ".config", "opencode");
    const omoConfigPath = path.join(configDir, OMO_CONFIG_NAME);
    const agentsDir = path.join(configDir, "agents");
    const locationDir = path.resolve(
      typeof ctx?.location?.directory === "string" && ctx.location.directory
        ? ctx.location.directory
        : process.cwd(),
    );
    const hash = projectHash(locationDir);
    const dataRoot = resolveDataRoot();
    const statusDir = path.join(dataRoot, "omo-model-sync");
    const statusPath = path.join(statusDir, `status-${hash}.json`);
    const backupDir = path.join(statusDir, "backups");
    const tuiStatePath = path.join(dataRoot, "storage", "oh-my-opencode-slim", hash, "tui-state.json");

    let disposed = false;
    let watcher = null;
    let sidebarWatcher = null;
    let retryTimer = null;
    let lastSignature = null;
    let chain = Promise.resolve();
    let commandDispose = null;
    let desiredCache = null;
    let mdAgentsCache = new Map();
    let sidebarGuardUntil = 0;
    let lastStatusInput = null;

    function clearRetry() {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    }

    function scheduleRetry() {
      if (disposed || retryTimer) return;
      const delay = config.retryOnParseErrorMs;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (disposed) return;
        enqueueAttempt("retry", { fromRetry: true }).catch((err) => {
          log("retry attempt failed", errMessage(err));
        });
      }, delay);
    }

    // Serialize all sync attempts (startup / config-change / retry / command / sidebar-guard).
    function enqueueAttempt(reason, opts = {}) {
      if (disposed) return Promise.resolve();
      if (opts.fromRetry !== true) clearRetry();
      const task = chain.then(() => {
        if (disposed) return undefined;
        return doAttempt(reason, opts);
      });
      chain = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    }

    function enqueueSidebarReconcile() {
      if (disposed) return Promise.resolve();
      const task = chain.then(async () => {
        if (disposed || !desiredCache) return;
        try {
          const errors = [];
          const changed = await syncSidebar(desiredCache, mdAgentsCache, errors);
          if (errors.length > 0) log(`sidebar-guard: ${errors.join("; ")}`);
          if (changed || errors.length > 0) {
            const base = lastStatusInput ?? {
              reason: "sidebar-guard",
              mdChanged: [],
              switchedIds: [],
              skippedSessions: 0,
              errors: [],
            };
            await writeStatus({
              reason: "sidebar-guard",
              mdChanged: base.mdChanged ?? [],
              switchedIds: base.switchedIds ?? [],
              skippedSessions: base.skippedSessions ?? 0,
              sidebarUpdated: changed ? true : Boolean(base.sidebarUpdated),
              presetsUpdated: base.presetsUpdated ?? { count: 0, ids: [] },
              errors,
              lastSignature,
            });
          }
        } catch (err) {
          log("sidebar-guard failed", errMessage(err));
        }
      });
      chain = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    }

    // Guard watch on the directory holding tui-state.json. OMO-Slim can rewrite it ~300ms
    // after a config change from a stale host snapshot; this only reconciles inside the
    // short post-sync window and never writes when desired values are already present.
    function ensureSidebarWatcher() {
      if (disposed || !config.syncSidebarState || sidebarWatcher) return;
      const dir = path.dirname(tuiStatePath);
      try {
        const stat = fs.statSync(dir);
        if (!stat.isDirectory()) return;
      } catch {
        return; // do not create the directory
      }
      try {
        const w = fs.watch(dir, { persistent: true }, (eventType, filename) => {
          if (disposed) return;
          try {
            const name = watcherFilename(filename);
            // OMO-Slim atomically writes "tui-state.json.<pid>.<uuid>.tmp" then renames it;
            // Bun's fs.watch reports the temp basename, so accept that prefix too (our own
            // temp files start with a leading dot and are ignored).
            if (
              name !== null &&
              name !== "tui-state.json" &&
              !name.startsWith("tui-state.json.")
            ) {
              return;
            }
            if (Date.now() > sidebarGuardUntil) return; // timestamp check only outside window
            enqueueSidebarReconcile().catch((err) => {
              log("sidebar-guard failed", errMessage(err));
            });
          } catch (err) {
            log("sidebar watch handler error", errMessage(err));
          }
        });
        if (typeof w?.on === "function") {
          w.on("error", (err) => {
            log("sidebar watcher error", errMessage(err));
            if (sidebarWatcher === w) {
              try {
                w.close();
              } catch {
                // ignore close error
              }
              sidebarWatcher = null;
            }
          });
        }
        sidebarWatcher = w;
      } catch (err) {
        sidebarWatcher = null;
        log(`failed to watch ${dir}: ${errMessage(err)}`);
      }
    }

    async function writeStatus(status) {
      lastStatusInput = status;
      try {
        await fsp.mkdir(statusDir, { recursive: true });
        const payload = {
          plugin: PLUGIN_ID,
          timestamp: new Date().toISOString(),
          location: locationDir,
          projectHash: hash,
          reason: status.reason,
          mdChanged: status.mdChanged ?? [],
          switchedSessions: {
            count: (status.switchedIds ?? []).length,
            ids: status.switchedIds ?? [],
          },
          skippedSessions: status.skippedSessions ?? 0,
          sidebarUpdated: Boolean(status.sidebarUpdated),
          presetsUpdated: {
            count: status.presetsUpdated?.count ?? 0,
            ids: status.presetsUpdated?.ids ?? [],
          },
          errors: status.errors ?? [],
          lastSignature: status.lastSignature ?? null,
        };
        await atomicWrite(statusPath, `${JSON.stringify(payload, null, 2)}\n`);
      } catch (err) {
        log("failed to write status", errMessage(err));
      }
    }

    async function listAllSessions() {
      const sessions = [];
      const seenCursors = new Set();
      let cursor;
      for (let page = 0; page < 100 && sessions.length < MAX_SESSIONS; page++) {
        const args = { directory: locationDir, limit: SESSIONS_PAGE_LIMIT };
        if (cursor) args.cursor = cursor;
        const res = await ctx.session.list(args);
        const items = Array.isArray(res)
          ? res
          : Array.isArray(res?.data)
            ? res.data
            : [];
        for (const item of items) {
          sessions.push(item);
          if (sessions.length >= MAX_SESSIONS) break;
        }
        const next = !Array.isArray(res) ? (res?.cursor?.next ?? res?.next ?? null) : null;
        if (!next || typeof next !== "string" || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      return sessions;
    }

    async function collectMdAgents(desired) {
      const mdAgents = new Map();
      for (const name of desired.keys()) {
        const mdPath = path.join(agentsDir, `${name}.md`);
        try {
          const stat = await fsp.stat(mdPath);
          if (stat.isFile()) mdAgents.set(name, { mdPath, stat });
        } catch {
          // agent has no native md file: skip
        }
      }
      return mdAgents;
    }

    async function syncAgentMarkdown(desired, mdAgents, errors, mdChanged) {
      const names = [...desired.keys()].sort();
      for (const name of names) {
        const info = mdAgents.get(name);
        if (!info) continue;
        const model = desired.get(name);
        try {
          const original = await fsp.readFile(info.mdPath, "utf8");
          const next = updateFrontmatterModel(original, fullModelString(model));
          if (next === null) {
            errors.push(`md: ${name}.md has no valid frontmatter`);
            continue;
          }
          if (next === original) continue;
          try {
            await backupFile(backupDir, name, original);
          } catch (backupErr) {
            errors.push(`backup ${name}.md: ${errMessage(backupErr)}`);
            continue;
          }
          await atomicWrite(info.mdPath, next, info.stat.mode & 0o777);
          mdChanged.push(info.mdPath);
        } catch (err) {
          errors.push(`md ${name}.md: ${errMessage(err)}`);
        }
      }
      if (mdChanged.length > 0) {
        try {
          if (typeof ctx?.agent?.reload === "function") {
            await ctx.agent.reload();
          } else {
            errors.push("agent.reload unavailable");
          }
        } catch (err) {
          errors.push(`agent.reload: ${errMessage(err)}`);
        }
      }
    }

    async function syncSessions(desired, sessions, errors, switchedIds, counters) {
      for (const session of sessions) {
        if (disposed) break;
        const agent = session?.agent;
        if (typeof agent !== "string") continue;
        const want = desired.get(agent);
        if (!want) continue;
        const existingModel = session?.model;
        if (!isPlainObject(existingModel)) {
          counters.skippedSessions += 1;
          continue;
        }
        if (sameModel(existingModel, want)) {
          counters.skippedSessions += 1;
          continue;
        }
        const sessionID = session?.id ?? session?.sessionID;
        if (typeof sessionID !== "string" || !sessionID) {
          counters.skippedSessions += 1;
          continue;
        }
        const modelPayload = { providerID: want.providerID, id: want.id };
        if (want.variant) modelPayload.variant = want.variant;
        try {
          await ctx.session.switchModel({ sessionID, model: modelPayload });
          switchedIds.push(sessionID);
        } catch (err) {
          errors.push(`session ${sessionID}: ${errMessage(err)}`);
        }
      }
    }

    async function syncSessionPresets(desired, sessions, errors) {
      const result = { count: 0, ids: [] };
      if (!config.syncSessionPresets) return result;
      const sessionIds = new Set();
      for (const session of sessions) {
        const id = session?.id ?? session?.sessionID;
        if (typeof id === "string" && id) sessionIds.add(id);
      }
      if (sessionIds.size === 0) return result;
      const dbPath = path.join(dataRoot, "opencode.db");
      let stat;
      try {
        stat = await fsp.stat(dbPath);
      } catch (err) {
        if (err && err.code === "ENOENT") return result; // no DB yet: skip silently
        errors.push(`session-presets: stat opencode.db: ${errMessage(err)}`);
        return result;
      }
      if (!stat.isFile()) return result;
      let Database;
      try {
        ({ Database } = await import("bun:sqlite"));
      } catch (err) {
        errors.push(`session-presets: bun:sqlite unavailable: ${errMessage(err)}`);
        return result;
      }
      let db = null;
      try {
        db = new Database(dbPath, { readwrite: true, create: false });
        db.exec("PRAGMA busy_timeout = 5000");
        const high = `${OMO_PRESET_PREFIX}\uffff`;
        const rows = db
          .query("SELECT key, value FROM kv WHERE key >= ? AND key < ? ORDER BY key")
          .all(OMO_PRESET_PREFIX, high);
        const updates = [];
        const ids = [];
        for (const row of rows || []) {
          if (!row || typeof row.key !== "string" || typeof row.value !== "string") continue;
          const key = row.key;
          if (!key.startsWith(OMO_PRESET_PREFIX)) continue;
          const sessionID = key.slice(key.lastIndexOf("/") + 1);
          if (!sessionIds.has(sessionID)) continue;
          let record;
          try {
            record = JSON.parse(row.value);
          } catch (err) {
            errors.push(`session-presets ${sessionID}: invalid JSON (skipped): ${errMessage(err)}`);
            continue;
          }
          if (!isPlainObject(record)) {
            errors.push(`session-presets ${sessionID}: not a JSON object (skipped)`);
            continue;
          }
          let changed = false;
          if (applyDesiredPresetProfiles(record.bundle, desired)) changed = true;
          if (applyDesiredPresetProfiles(record.execution, desired)) changed = true;
          if (!changed) continue;
          const newValue = JSON.stringify(record);
          if (newValue === row.value) continue;
          updates.push({ key, sessionID, original: row.value, value: newValue });
          if (!ids.includes(sessionID)) ids.push(sessionID);
        }
        if (updates.length === 0) return result;

        // Backup original values before touching real DB rows.
        try {
          await fsp.mkdir(backupDir, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          const backupPath = path.join(backupDir, `session-presets-${stamp}.json`);
          const snapshot = {};
          for (const update of updates) snapshot[update.key] = update.original;
          await fsp.writeFile(backupPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
        } catch (err) {
          errors.push(`session-presets backup: ${errMessage(err)}`);
          return result;
        }

        const now = Date.now();
        db.exec("BEGIN IMMEDIATE");
        try {
          const statement = db.prepare("UPDATE kv SET value = ?, time_updated = ? WHERE key = ?");
          for (const update of updates) statement.run(update.value, now, update.key);
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore rollback error
          }
          throw err;
        }
        result.count = updates.length;
        result.ids = ids;
        return result;
      } catch (err) {
        errors.push(`session-presets: ${errMessage(err)}`);
        return result;
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore close error
          }
        }
      }
    }

    async function syncSidebar(desired, mdAgents, errors) {
      let stat;
      try {
        stat = await fsp.stat(tuiStatePath);
      } catch (err) {
        if (err && err.code === "ENOENT") return false; // never create the file
        errors.push(`tui-state stat: ${errMessage(err)}`);
        return false;
      }
      if (!stat.isFile()) return false;
      let raw;
      try {
        raw = await fsp.readFile(tuiStatePath, "utf8");
      } catch (err) {
        errors.push(`tui-state read: ${errMessage(err)}`);
        return false;
      }
      let state;
      try {
        state = JSON.parse(raw);
      } catch (err) {
        errors.push(`tui-state parse (not overwritten): ${errMessage(err)}`);
        return false;
      }
      if (!isPlainObject(state)) {
        errors.push("tui-state is not a JSON object (not overwritten)");
        return false;
      }
      ensureSidebarWatcher();
      let changed = false;
      const existingAgentModels = isPlainObject(state.agentModels) ? state.agentModels : null;
      const eligible = (name) => Boolean((existingAgentModels && Object.prototype.hasOwnProperty.call(existingAgentModels, name)) || mdAgents.has(name));

      for (const [name, model] of desired) {
        if (!eligible(name)) continue;
        if (!isPlainObject(state.agentModels)) {
          state.agentModels = {};
          changed = true;
        }
        const key = modelKey(model);
        if (state.agentModels[name] !== key) {
          state.agentModels[name] = key;
          changed = true;
        }
        if (model.variant) {
          if (!isPlainObject(state.agentVariants)) {
            state.agentVariants = {};
            changed = true;
          }
          if (state.agentVariants[name] !== model.variant) {
            state.agentVariants[name] = model.variant;
            changed = true;
          }
        } else if (
          isPlainObject(state.agentVariants) &&
          Object.prototype.hasOwnProperty.call(state.agentVariants, name)
        ) {
          delete state.agentVariants[name];
          changed = true;
        }
      }

      if (isPlainObject(state.sessionModels)) {
        for (const perAgent of Object.values(state.sessionModels)) {
          if (!isPlainObject(perAgent)) continue;
          for (const [agent, observation] of Object.entries(perAgent)) {
            const want = desired.get(agent);
            if (!want) continue;
            const key = modelKey(want);
            const nextObservation = { model: key };
            if (want.variant) nextObservation.variant = want.variant;
            const obsModel = isPlainObject(observation) ? observation.model : undefined;
            const obsVariant = isPlainObject(observation) ? normalizeVariant(observation.variant) : undefined;
            const hasExtraFields =
              isPlainObject(observation) &&
              Object.keys(observation).some((field) => field !== "model" && field !== "variant");
            if (
              obsModel !== key ||
              (obsVariant ?? null) !== (want.variant ?? null) ||
              hasExtraFields ||
              !isPlainObject(observation)
            ) {
              perAgent[agent] = nextObservation;
              changed = true;
            }
          }
        }
      }

      if (!changed) return false;
      try {
        await atomicWrite(tuiStatePath, JSON.stringify(state), stat.mode & 0o777);
        return true;
      } catch (err) {
        errors.push(`tui-state write: ${errMessage(err)}`);
        return false;
      }
    }

    async function performSync(desired, signature) {
      const errors = [];
      const mdChanged = [];
      const switchedIds = [];
      const counters = { skippedSessions: 0 };
      const presetsUpdated = { count: 0, ids: [] };
      let sidebarUpdated = false;

      if (disposed) {
        return { mdChanged, switchedIds, counters, sidebarUpdated, presetsUpdated, errors, signature };
      }

      const mdAgents = await collectMdAgents(desired);
      mdAgentsCache = mdAgents;
      desiredCache = desired;

      if (config.syncAgentMd) {
        await syncAgentMarkdown(desired, mdAgents, errors, mdChanged);
      }

      const canListSessions = typeof ctx?.session?.list === "function";
      const sessionsWanted =
        (config.syncSessions && canListSessions && typeof ctx?.session?.switchModel === "function") ||
        (config.syncSessionPresets && canListSessions);
      let sessions = null;
      if (sessionsWanted) {
        try {
          sessions = await listAllSessions();
        } catch (err) {
          errors.push(`session list: ${errMessage(err)}`);
          sessions = [];
        }
      }

      if (
        config.syncSessions &&
        canListSessions &&
        typeof ctx?.session?.switchModel === "function" &&
        sessions
      ) {
        await syncSessions(desired, sessions, errors, switchedIds, counters);
      }

      if (config.syncSessionPresets && sessions) {
        const presets = await syncSessionPresets(desired, sessions, errors);
        presetsUpdated.count = presets.count;
        presetsUpdated.ids = presets.ids;
      }

      if (config.syncSidebarState) {
        sidebarUpdated = await syncSidebar(desired, mdAgents, errors);
      }

      return { mdChanged, switchedIds, counters, sidebarUpdated, presetsUpdated, errors, signature };
    }

    async function doAttempt(reason, opts = {}) {
      let omoConfig;
      try {
        const raw = await fsp.readFile(omoConfigPath, "utf8");
        omoConfig = JSON.parse(raw);
        if (!isPlainObject(omoConfig)) throw new Error("config must be a JSON object");
      } catch (err) {
        const message = `${reason}: cannot read/parse ${OMO_CONFIG_NAME}: ${errMessage(err)}`;
        log(message);
        if (opts.fromRetry === true) {
          // One retry already failed: report it and wait for the next fs event/command.
          await writeStatus({
            reason,
            mdChanged: [],
            switchedIds: [],
            skippedSessions: 0,
            sidebarUpdated: false,
            presetsUpdated: { count: 0, ids: [] },
            errors: [message],
            lastSignature,
          });
        } else {
          scheduleRetry();
        }
        return;
      }

      clearRetry();
      const desired = computeDesired(omoConfig, config);
      const signature = signatureOf(desired);
      if (opts.force !== true && signature === lastSignature) {
        return; // same desired model map: no-op
      }

      desiredCache = desired;
      sidebarGuardUntil = Date.now() + SIDEBAR_GUARD_MS;
      const result = await performSync(desired, signature);
      lastSignature = signature;
      sidebarGuardUntil = Date.now() + SIDEBAR_GUARD_MS;
      await writeStatus({
        reason,
        mdChanged: result.mdChanged,
        switchedIds: result.switchedIds,
        skippedSessions: result.counters.skippedSessions,
        sidebarUpdated: result.sidebarUpdated,
        presetsUpdated: result.presetsUpdated,
        errors: result.errors,
        lastSignature,
      });
    }

    function startWatcher() {
      try {
        watcher = fs.watch(configDir, { persistent: true }, (eventType, filename) => {
          if (disposed) return;
          try {
            const name = watcherFilename(filename);
            // filename can be null on some platforms; attempt sync and let the parse/signature guard no-op.
            if (name !== null && name !== OMO_CONFIG_NAME && name !== OMO_CONFIG_JSONC_NAME) return;
            clearRetry();
            enqueueAttempt("config-change", {}).catch((err) => {
              log("config-change sync failed", errMessage(err));
            });
          } catch (err) {
            log("watch handler error", errMessage(err));
          }
        });
        if (typeof watcher?.on === "function") {
          watcher.on("error", (err) => {
            log("watcher error", errMessage(err));
          });
        }
      } catch (err) {
        watcher = null;
        log(`failed to watch ${configDir}: ${errMessage(err)}`);
      }
    }

    async function registerCommand() {
      try {
        if (typeof ctx?.command?.transform !== "function") return;
        const disposable = await ctx.command.transform((editor) => {
          if (!editor || typeof editor.add !== "function") return;
          editor.add({
            name: COMMAND_NAME,
            description: COMMAND_DESCRIPTION,
            execute: async () => {
              try {
                await enqueueAttempt("command", { force: true });
              } catch (err) {
                log("command sync failed", errMessage(err));
              }
            },
          });
        });
        const disposeFn =
          typeof disposable === "function"
            ? disposable
            : disposable && typeof disposable.dispose === "function"
              ? () => disposable.dispose()
              : null;
        if (disposed) {
          if (disposeFn) {
            try {
              await disposeFn();
            } catch (err) {
              log("command dispose failed", errMessage(err));
            }
          }
          return;
        }
        commandDispose = disposeFn;
      } catch (err) {
        log("command registration failed", errMessage(err));
      }
    }

    async function cleanup() {
      if (disposed) return;
      disposed = true;
      clearRetry();
      if (watcher) {
        const w = watcher;
        watcher = null;
        try {
          w.close();
        } catch (err) {
          log("watcher close failed", errMessage(err));
        }
      }
      if (sidebarWatcher) {
        const w = sidebarWatcher;
        sidebarWatcher = null;
        try {
          w.close();
        } catch (err) {
          log("sidebar watcher close failed", errMessage(err));
        }
      }
      sidebarGuardUntil = 0;
      if (commandDispose) {
        const disposeFn = commandDispose;
        commandDispose = null;
        try {
          await disposeFn();
        } catch (err) {
          log("command dispose failed", errMessage(err));
        }
      }
    }

    // Watcher first so config changes during startup sync are not missed.
    if (config.watchConfig) startWatcher();
    if (config.syncSidebarState) ensureSidebarWatcher();
    await registerCommand();
    if (config.syncOnStartup) {
      try {
        await enqueueAttempt("startup", {});
      } catch (err) {
        log("startup sync failed", errMessage(err));
      }
    }

    return cleanup;
  },
};
