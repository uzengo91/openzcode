// SQLite storage via node:sqlite (built-in, no third-party driver), WAL mode —
// same approach as the reference architecture.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { dirs } = require("../paths");

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS session (
     id TEXT PRIMARY KEY, title TEXT, workspace TEXT, model TEXT, parent_id TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS message (
     id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, parts TEXT NOT NULL,
     created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_message_session ON message(session_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS todo (
     session_id TEXT PRIMARY KEY, items TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS model_usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, model TEXT,
     prompt_tokens INTEGER, completion_tokens INTEGER, duration_ms INTEGER, created_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS tool_usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, tool TEXT,
     ok INTEGER, duration_ms INTEGER, created_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS permission (
     id TEXT PRIMARY KEY, session_id TEXT, tool TEXT, input TEXT, allowed INTEGER, created_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS automations (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, workspace TEXT,
     schedule TEXT NOT NULL, recurring INTEGER NOT NULL DEFAULT 1, max_runs INTEGER,
     mode TEXT NOT NULL DEFAULT 'yolo', enabled INTEGER NOT NULL DEFAULT 1,
     status TEXT NOT NULL DEFAULT 'active',
     run_count INTEGER NOT NULL DEFAULT 0, next_run_at TEXT, last_run_at TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS automation_runs (
     id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, session_id TEXT,
     started_at TEXT NOT NULL, finished_at TEXT, ok INTEGER, error TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_runs_automation ON automation_runs(automation_id, started_at)`,
];

function now() { return new Date().toISOString(); }
function id(prefix) { return `${prefix}_${crypto.randomUUID()}`; }

class SqliteStorage {
  constructor(dbPath) {
    const { DatabaseSync } = require("node:sqlite");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    for (const ddl of MIGRATIONS) this.db.exec(ddl);
    const cols = this.db.prepare("PRAGMA table_info(session)").all();
    if (!cols.some((c) => c.name === "archived")) {
      this.db.exec("ALTER TABLE session ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
    }
  }

  createSession({ title = "新会话", workspace, model = null, parentId = null }) {
    const s = { id: id("sess"), title, workspace, model, parent_id: parentId, archived: 0, created_at: now(), updated_at: now() };
    this.db.prepare(
      "INSERT INTO session (id, title, workspace, model, parent_id, archived, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)"
    ).run(s.id, s.title, s.workspace, s.model, s.parent_id, 0, s.created_at, s.updated_at);
    return s;
  }

  touchSession(sessionId, { title, model, archived } = {}) {
    const sets = ["updated_at = ?"]; const args = [now()];
    if (title !== undefined) { sets.push("title = ?"); args.push(title); }
    if (model !== undefined) { sets.push("model = ?"); args.push(model); }
    if (archived !== undefined) { sets.push("archived = ?"); args.push(archived ? 1 : 0); }
    args.push(sessionId);
    this.db.prepare(`UPDATE session SET ${sets.join(", ")} WHERE id = ?`).run(...args);
  }

  archiveSession(sessionId, archived = true) {
    this.touchSession(sessionId, { archived: Boolean(archived) });
    return this.getSession(sessionId);
  }

  deleteArchivedSessions({ workspace } = {}) {
    const rows = workspace
      ? this.db.prepare("SELECT id FROM session WHERE archived = 1 AND workspace = ?").all(workspace)
      : this.db.prepare("SELECT id FROM session WHERE archived = 1").all();
    let deleted = 0;
    for (const row of rows) {
      this.deleteSession(row.id);
      deleted += 1;
    }
    return { deleted };
  }

  getUsageStats({ days = 28 } = {}) {
    const windowDays = Math.max(7, Math.min(Math.floor(Number(days) || 28), 90));
    const cutoffMs = Date.now() - (windowDays - 1) * 86_400_000;
    const cutoffDate = new Date(cutoffMs).toISOString().slice(0, 10);

    const modelRows = this.db.prepare("SELECT model, prompt_tokens, completion_tokens, duration_ms, created_at FROM model_usage").all();
    const toolRows = this.db.prepare("SELECT tool, ok, duration_ms, created_at FROM tool_usage").all();
    const sessionRow = this.db.prepare("SELECT COUNT(*) AS total, SUM(CASE WHEN archived = 1 THEN 1 ELSE 0 END) AS archived FROM session").get() || {};

    let promptTokens = 0;
    let completionTokens = 0;
    let durationSum = 0;
    const byModelMap = new Map();
    const dailyMap = new Map();

    for (let i = windowDays - 1; i >= 0; i -= 1) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      dailyMap.set(d, { date: d, tokens: 0, requests: 0 });
    }

    for (const r of modelRows) {
      const p = Number(r.prompt_tokens) || 0;
      const c = Number(r.completion_tokens) || 0;
      const dur = Number(r.duration_ms) || 0;
      promptTokens += p;
      completionTokens += c;
      durationSum += dur;
      const mKey = r.model || "unknown";
      const cur = byModelMap.get(mKey) || { model: mKey, requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      cur.requests += 1;
      cur.promptTokens += p;
      cur.completionTokens += c;
      cur.totalTokens += p + c;
      byModelMap.set(mKey, cur);
      const day = String(r.created_at || "").slice(0, 10);
      if (day >= cutoffDate && dailyMap.has(day)) {
        const entry = dailyMap.get(day);
        entry.tokens += p + c;
        entry.requests += 1;
      }
    }

    let toolCalls = 0;
    let toolErrors = 0;
    const byToolMap = new Map();
    for (const r of toolRows) {
      toolCalls += 1;
      const ok = Boolean(r.ok);
      if (!ok) toolErrors += 1;
      const tKey = r.tool || "unknown";
      const cur = byToolMap.get(tKey) || { tool: tKey, calls: 0, errors: 0, durationSum: 0 };
      cur.calls += 1;
      if (!ok) cur.errors += 1;
      cur.durationSum += Number(r.duration_ms) || 0;
      byToolMap.set(tKey, cur);
    }

    return {
      days: windowDays,
      sessionsCount: Number(sessionRow.total) || 0,
      archivedCount: Number(sessionRow.archived) || 0,
      requests: modelRows.length,
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      avgDurationMs: modelRows.length ? Math.round(durationSum / modelRows.length) : 0,
      toolCalls,
      toolErrors,
      byModel: Array.from(byModelMap.values()).sort((a, b) => b.totalTokens - a.totalTokens),
      byTool: Array.from(byToolMap.values())
        .map((x) => ({ tool: x.tool, calls: x.calls, errors: x.errors, avgDurationMs: x.calls ? Math.round(x.durationSum / x.calls) : 0 }))
        .sort((a, b) => b.calls - a.calls),
      daily: Array.from(dailyMap.values()),
    };
  }

  listSessions({ workspace } = {}) {
    const rows = workspace
      ? this.db.prepare("SELECT * FROM session WHERE workspace = ? ORDER BY updated_at DESC LIMIT 200").all(workspace)
      : this.db.prepare("SELECT * FROM session ORDER BY updated_at DESC LIMIT 200").all();
    return rows;
  }

  getSession(sessionId) {
    return this.db.prepare("SELECT * FROM session WHERE id = ?").get(sessionId) || null;
  }

  deleteSession(sessionId) {
    this.db.prepare("DELETE FROM message WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM todo WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM session WHERE id = ?").run(sessionId);
  }

  appendMessage(sessionId, role, parts, { msgId } = {}) {
    const m = { id: msgId || id("msg"), session_id: sessionId, role, parts: JSON.stringify(parts), created_at: now() };
    this.db.prepare(
      "INSERT INTO message (id, session_id, role, parts, created_at) VALUES (?,?,?,?,?)"
    ).run(m.id, m.session_id, m.role, m.parts, m.created_at);
    this.touchSession(sessionId);
    return { ...m, parts: JSON.parse(m.parts) };
  }

  getMessages(sessionId) {
    return this.db.prepare("SELECT * FROM message WHERE session_id = ? ORDER BY created_at, rowid").all(sessionId)
      .map((r) => ({ ...r, parts: safeParse(r.parts, []) }));
  }

  /** full history rewrite (compact): wipes messages, inserts the new list */
  replaceMessages(sessionId, messages) {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM message WHERE session_id = ?").run(sessionId);
      const ins = this.db.prepare("INSERT INTO message (id, session_id, role, parts, created_at) VALUES (?,?,?,?,?)");
      for (const m of messages) {
        ins.run(id("msg"), sessionId, m.role, JSON.stringify(m.parts || []), m.createdAt || m.created_at || now());
      }
      this.db.exec("COMMIT");
    } catch (e) {
      try { this.db.exec("ROLLBACK"); } catch {}
      throw e;
    }
    this.touchSession(sessionId);
  }

  setTodos(sessionId, items) {
    this.db.prepare(
      "INSERT INTO todo (session_id, items, updated_at) VALUES (?,?,?) " +
      "ON CONFLICT(session_id) DO UPDATE SET items = excluded.items, updated_at = excluded.updated_at"
    ).run(sessionId, JSON.stringify(items || []), now());
  }

  getTodos(sessionId) {
    const row = this.db.prepare("SELECT items FROM todo WHERE session_id = ?").get(sessionId);
    return row ? safeParse(row.items, []) : [];
  }

  recordModelUsage({ sessionId, model, promptTokens, completionTokens, durationMs }) {
    this.db.prepare(
      "INSERT INTO model_usage (session_id, model, prompt_tokens, completion_tokens, duration_ms, created_at) VALUES (?,?,?,?,?,?)"
    ).run(sessionId, model, promptTokens | 0, completionTokens | 0, durationMs | 0, now());
  }

  recordToolUse({ sessionId, tool, ok, durationMs }) {
    this.db.prepare(
      "INSERT INTO tool_usage (session_id, tool, ok, duration_ms, created_at) VALUES (?,?,?,?,?)"
    ).run(sessionId, tool, ok ? 1 : 0, durationMs | 0, now());
  }

  recordPermission({ permId, sessionId, tool, input, allowed }) {
    this.db.prepare(
      "INSERT OR REPLACE INTO permission (id, session_id, tool, input, allowed, created_at) VALUES (?,?,?,?,?,?)"
    ).run(permId, sessionId, tool, JSON.stringify(input), allowed ? 1 : 0, now());
  }

  /* ---------------- automations ---------------- */

  _automationRow(r) {
    if (!r) return null;
    return {
      id: r.id, name: r.name, prompt: r.prompt, workspace: r.workspace,
      schedule: safeParse(r.schedule, {}), recurring: !!r.recurring,
      maxRuns: r.max_runs ?? null, mode: r.mode, enabled: !!r.enabled,
      status: r.status, runCount: r.run_count || 0,
      nextRunAt: r.next_run_at || null, lastRunAt: r.last_run_at || null,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  automationCreate(a) {
    const row = {
      id: a.id, name: a.name, prompt: a.prompt, workspace: a.workspace || null,
      schedule: JSON.stringify(a.schedule), recurring: a.recurring ? 1 : 0,
      max_runs: a.maxRuns ?? null, mode: a.mode || "yolo", enabled: a.enabled === false ? 0 : 1,
      status: a.status || "active", run_count: a.runCount || 0, next_run_at: a.nextRunAt || null,
      last_run_at: a.lastRunAt || null, created_at: a.createdAt || now(), updated_at: now(),
    };
    this.db.prepare(
      "INSERT INTO automations (id, name, prompt, workspace, schedule, recurring, max_runs, mode, enabled, status, run_count, next_run_at, last_run_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
    ).run(row.id, row.name, row.prompt, row.workspace, row.schedule, row.recurring, row.max_runs, row.mode, row.enabled, row.status, row.run_count, row.next_run_at, row.last_run_at, row.created_at, row.updated_at);
    return this._automationRow(this.db.prepare("SELECT * FROM automations WHERE id = ?").get(a.id));
  }

  automationGet(id) { return this._automationRow(this.db.prepare("SELECT * FROM automations WHERE id = ?").get(id)); }

  automationList({ workspace } = {}) {
    const rows = workspace
      ? this.db.prepare("SELECT * FROM automations WHERE workspace = ? OR workspace IS NULL ORDER BY created_at DESC").all(workspace)
      : this.db.prepare("SELECT * FROM automations ORDER BY created_at DESC").all();
    return rows.map((r) => this._automationRow(r));
  }

  automationUpdate(id, fields) {
    const sets = ["updated_at = ?"]; const args = [now()];
    for (const [k, v] of Object.entries(fields)) {
      const col = { schedule: "schedule", enabled: "enabled", status: "status", nextRunAt: "next_run_at", lastRunAt: "last_run_at", runCount: "run_count", prompt: "prompt", name: "name", mode: "mode", maxRuns: "max_runs", recurring: "recurring" }[k];
      if (!col) continue;
      sets.push(`${col} = ?`);
      args.push(typeof v === "object" && v !== null ? JSON.stringify(v) : (typeof v === "boolean" ? (v ? 1 : 0) : v));
    }
    args.push(id);
    this.db.prepare(`UPDATE automations SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    return this.automationGet(id);
  }

  automationDelete(id) {
    this.db.prepare("DELETE FROM automation_runs WHERE automation_id = ?").run(id);
    this.db.prepare("DELETE FROM automations WHERE id = ?").run(id);
  }

  /** atomic claim: only fires if next_run_at still equals expected (prevents double-fire) */
  automationClaim(id, expectedNextRunAt, newNextRunAt) {
    const r = this.db.prepare(
      "UPDATE automations SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?"
    ).run(newNextRunAt, now(), id, expectedNextRunAt);
    return r.changes === 1;
  }

  dueAutomations(nowIso) {
    return this.db.prepare("SELECT * FROM automations WHERE enabled = 1 AND status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at")
      .all(nowIso).map((r) => this._automationRow(r));
  }

  automationRunStart({ id, automationId, sessionId }) {
    this.db.prepare(
      "INSERT INTO automation_runs (id, automation_id, session_id, started_at, created_at) VALUES (?,?,?,?,?)"
    ).run(id, automationId, sessionId || null, now(), now());
  }

  automationRunFinish(runId, { sessionId, ok, error }) {
    this.db.prepare(
      "UPDATE automation_runs SET finished_at = ?, session_id = ?, ok = ?, error = ? WHERE id = ?"
    ).run(now(), sessionId || null, ok ? 1 : 0, error || null, runId);
  }

  automationRuns(automationId, { limit = 20 } = {}) {
    return this.db.prepare("SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT ?")
      .all(automationId, limit)
      .map((r) => ({
        id: r.id, automationId: r.automation_id, sessionId: r.session_id,
        startedAt: r.started_at, finishedAt: r.finished_at, ok: r.ok == null ? null : !!r.ok,
        error: r.error || null,
      }));
  }

  close() { try { this.db.close(); } catch {} }
}

function safeParse(s, dflt) { try { return JSON.parse(s); } catch { return dflt; } }

module.exports = { SqliteStorage };
