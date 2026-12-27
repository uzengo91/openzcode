// Environment diagnostics (`openzcode doctor [--json] [--network]`).
// Checks runtime, config security, storage backend, CLI binaries, OS sandbox,
// optional browser dependency, and configured providers/extensions.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const configStore = require("./config");
const { dirs } = require("./paths");
const { detectSandbox } = require("./sandbox");
const { testProvider } = require("./llm/client");
const pluginRegistry = require("./plugins");
const { SkillRegistry } = require("./skills");
const { VERSION, APP_NAME } = require("./version");

function probeBinary(bin, args = ["--version"]) {
  try {
    const out = execFileSync(bin, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3000,
      windowsHide: true,
    });
    const firstLine = String(out || "").split(/\r?\n/)[0]?.trim() || "available";
    return { ok: true, version: firstLine };
  } catch (err) {
    return { ok: false, error: err?.code === "ENOENT" ? "not found" : (err?.message || "probe failed") };
  }
}

function probeSqliteAvailable() {
  try {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(":memory:");
    db.exec("SELECT 1");
    db.close();
    return true;
  } catch {
    return false;
  }
}

function probePlaywright() {
  try {
    require.resolve("playwright-core");
    return true;
  } catch {
    return false;
  }
}

function countConfiguredMcpServers(baseDir, workspaceDir) {
  let count = 0;
  for (const p of [path.join(baseDir, "mcp.json"), path.join(workspaceDir, ".mcp.json")]) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, "utf8"));
      const servers = raw?.mcpServers || raw?.servers || {};
      if (servers && typeof servers === "object") count += Object.keys(servers).length;
    } catch {
      // Missing or invalid optional MCP config is reported separately if needed.
    }
  }
  return count;
}

async function runDoctorChecks({ network = false } = {}) {
  const checks = [];
  const add = (id, status, label, detail) => checks.push({ id, status, label, detail });

  // 1. Node.js runtime version
  const nodeVer = process.versions.node;
  const nodeMajor = Number.parseInt(nodeVer.split(".")[0] || "0", 10);
  add(
    "node",
    nodeMajor >= 20 ? "ok" : nodeMajor >= 18 ? "warn" : "fail",
    "Node.js",
    `v${nodeVer} (${process.platform}/${process.arch})`
  );

  // 2. Data dir & config.json integrity/permissions
  const d = dirs();
  let configDirOk = false;
  try {
    fs.mkdirSync(d.base, { recursive: true });
    fs.accessSync(d.base, fs.constants.R_OK | fs.constants.W_OK);
    configDirOk = true;
  } catch {}
  add("config_dir", configDirOk ? "ok" : "fail", "数据目录", d.base);

  const cfgFile = path.join(d.base, "config.json");
  let cfgParseOk = true;
  let cfgExists = fs.existsSync(cfgFile);
  if (cfgExists) {
    try {
      JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    } catch (err) {
      cfgParseOk = false;
      add("config_file", "fail", "config.json", `JSON 解析失败: ${err.message}`);
    }
    if (cfgParseOk) {
      if (process.platform !== "win32") {
        const mode = fs.statSync(cfgFile).mode & 0o777;
        const loose = (mode & 0o077) !== 0;
        add(
          "config_file",
          loose ? "warn" : "ok",
          "config.json",
          `${cfgFile} (mode 0${mode.toString(8)}${loose ? " — 建议 chmod 600" : ""})`
        );
      } else {
        add("config_file", "ok", "config.json", cfgFile);
      }
    }
  } else {
    add("config_file", "warn", "config.json", "尚未初始化（首次保存设置或运行 provider add 后创建）");
  }

  // 3. Providers
  const cfg = configStore.load();
  const defProv = configStore.getDefaultProvider();
  if (!cfg.providers.length) {
    add("providers", "warn", "模型 Provider", "未配置（运行 openzcode provider add 或在 UI 设置中添加）");
  } else {
    add(
      "providers",
      "ok",
      "模型 Provider",
      `${cfg.providers.length} 个已配置，默认: ${defProv?.name || "-"} (${defProv?.model || "-"} @ ${defProv?.baseUrl || "-"})`
    );
    if (network && defProv) {
      try {
        const r = await testProvider(defProv, { timeoutMs: 10000 });
        add(
          "provider_network",
          r?.ok === false ? "fail" : "ok",
          "Provider 连通性",
          r?.ok === false ? (r.message || "连接失败") : `连通成功 (${defProv.name})`
        );
      } catch (err) {
        add("provider_network", "fail", "Provider 连通性", err?.message || String(err));
      }
    }
  }

  // 4. Storage backend
  const hasSqlite = probeSqliteAvailable();
  add(
    "storage",
    hasSqlite ? "ok" : "warn",
    "存储引擎",
    hasSqlite ? "node:sqlite (SQLite 内置)" : "JSON fallback（升级 Node 22+ 可启用内置 node:sqlite）"
  );

  // 5. Git & Ripgrep
  const gitRes = probeBinary("git", ["--version"]);
  add("git", gitRes.ok ? "ok" : "warn", "Git", gitRes.ok ? gitRes.version : gitRes.error);

  const rgRes = probeBinary("rg", ["--version"]);
  add("ripgrep", rgRes.ok ? "ok" : "info", "Ripgrep (rg)", rgRes.ok ? rgRes.version : "未安装（grep 将使用内置回退）");

  // 6. OS Sandbox
  const sb = detectSandbox();
  add(
    "sandbox",
    sb.available ? "ok" : "warn",
    "OS 沙箱",
    sb.available ? `${sb.backend} (${sb.binary})` : `${sb.backend} — ${sb.reason || "受限模式"}`
  );

  // 7. Browser automation optional dep
  const hasPw = probePlaywright();
  add(
    "browser",
    hasPw ? "ok" : "info",
    "浏览器工具",
    hasPw ? "playwright-core 已就绪" : "未安装 playwright-core（可选，按需安装）"
  );

  // 8. Workspace & extensions summary
  const wsExists = fs.existsSync(d.workspace);
  let plugins = [];
  let skillsCount = 0;
  try {
    plugins = pluginRegistry.discover({ workspace: d.workspace });
    skillsCount = new SkillRegistry({ workspace: d.workspace, plugins }).list().length;
  } catch {}
  const mcpCount = countConfiguredMcpServers(d.base, d.workspace);
  add(
    "workspace",
    wsExists ? "ok" : "info",
    "工作区与扩展",
    `${d.workspace} (${wsExists ? "存在" : "未创建"}) · plugins=${plugins.length} skills=${skillsCount} mcp=${mcpCount}`
  );

  const summary = {
    ok: !checks.some((c) => c.status === "fail"),
    app: APP_NAME,
    version: VERSION,
    counts: {
      ok: checks.filter((c) => c.status === "ok").length,
      warn: checks.filter((c) => c.status === "warn").length,
      fail: checks.filter((c) => c.status === "fail").length,
      info: checks.filter((c) => c.status === "info").length,
    },
    checks,
  };
  return summary;
}

function formatDoctorReport(report) {
  const icon = (s) => (s === "ok" ? "✓" : s === "warn" ? "!" : s === "fail" ? "✗" : "·");
  const lines = [`${report.app} v${report.version} 环境诊断 (doctor)`, ""];
  for (const c of report.checks) {
    lines.push(`  ${icon(c.status)} ${c.label.padEnd(14)} ${c.detail}`);
  }
  lines.push(
    "",
    `汇总: ${report.counts.ok} 通过, ${report.counts.warn} 警告, ${report.counts.fail} 失败, ${report.counts.info} 提示`
  );
  return lines.join("\n");
}

module.exports = { runDoctorChecks, formatDoctorReport };
