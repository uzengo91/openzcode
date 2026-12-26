#!/usr/bin/env node
"use strict";

const { execFile } = require("node:child_process");
const { isLoopbackHost } = require("./auth");
const { createOpenZCodeServer } = require("./server");

const DEFAULT_CLI_PORT = 3800;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const HELP_TEXT = `Usage: openzcode-server [options]

Options:
  -w, --workspace <dir>             Workspace root directory (default: current directory)
  -p, --port <port>                 Port to listen on (default: ${DEFAULT_CLI_PORT})
      --host <host>                 Host/interface to bind (default: 127.0.0.1)
      --token <token>               Explicit bearer/query auth token
      --no-token                    Disable auto-generated token on non-loopback hosts
      --allowed-workspaces <dirs|*> Comma-separated workspace roots or '*' (default: --workspace)
      --allow-remote                Enable ssh/wsl/docker remote workspace RPCs (default: disabled)
      --open                        Open the server URL in the default browser (interactive TTY only)
      --no-open                     Do not open a browser automatically (default)
      --static-dir <dir>            Static UI bundle directory (default: packages/ui/dist)
  -h, --help                        Show this help message
`;

function parseAllowedWorkspacesValue(raw) {
  if (typeof raw !== "string") {
    throw new Error("Invalid value for --allowed-workspaces");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Invalid value for --allowed-workspaces: cannot be empty");
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("Invalid value for --allowed-workspaces: control characters are not allowed");
  }
  if (trimmed === "*") {
    return "*";
  }
  const dirs = trimmed
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (dirs.length === 0) {
    throw new Error("Invalid value for --allowed-workspaces: cannot be empty");
  }
  if (dirs.includes("*")) {
    throw new Error("Wildcard '*' must be specified alone for --allowed-workspaces");
  }
  return dirs;
}

function validateLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error("Refusing to open invalid URL");
  }
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refusing to open non-HTTP URL protocol: ${parsed.protocol}`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`Refusing to open non-loopback URL host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

function buildBrowserOpenCommand(rawUrl, platform = process.platform) {
  const safeUrl = validateLoopbackHttpUrl(rawUrl);
  if (platform === "darwin") {
    return { cmd: "open", args: [safeUrl] };
  }
  if (platform === "win32") {
    return { cmd: "rundll32.exe", args: ["url.dll,FileProtocolHandler", safeUrl] };
  }
  return { cmd: "xdg-open", args: [safeUrl] };
}

function openBrowser(rawUrl, { execFileImpl = execFile, platform = process.platform } = {}) {
  const spec = buildBrowserOpenCommand(rawUrl, platform);
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(spec);
    };
    try {
      const child = execFileImpl(spec.cmd, spec.args, { shell: false }, (err) => {
        done(err);
      });
      if (child && typeof child.unref === "function") {
        child.unref();
      }
      if (child && typeof child.once === "function") {
        child.once("spawn", () => done(null));
        child.once("error", (err) => done(err));
      }
    } catch (err) {
      done(err);
    }
  });
}

function parseArgs(argv = []) {
  const opts = {
    host: "127.0.0.1",
    port: DEFAULT_CLI_PORT,
    workspace: process.cwd(),
    token: undefined,
    noToken: false,
    allowedWorkspaces: undefined,
    allowRemote: false,
    open: false,
    staticDir: undefined,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = (flag) => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return argv[i];
    };

    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "-w" || arg === "--workspace") {
      opts.workspace = nextValue(arg);
    } else if (arg.startsWith("--workspace=")) {
      opts.workspace = arg.slice("--workspace=".length);
    } else if (arg === "-p" || arg === "--port") {
      const raw = nextValue(arg);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${raw}`);
      }
      opts.port = parsed;
    } else if (arg.startsWith("--port=")) {
      const raw = arg.slice("--port=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${raw}`);
      }
      opts.port = parsed;
    } else if (arg === "--host") {
      opts.host = nextValue(arg);
    } else if (arg.startsWith("--host=")) {
      opts.host = arg.slice("--host=".length);
    } else if (arg === "--token") {
      opts.token = nextValue(arg);
    } else if (arg.startsWith("--token=")) {
      opts.token = arg.slice("--token=".length);
    } else if (arg === "--no-token") {
      opts.noToken = true;
    } else if (arg === "--allowed-workspaces") {
      opts.allowedWorkspaces = parseAllowedWorkspacesValue(nextValue(arg));
    } else if (arg.startsWith("--allowed-workspaces=")) {
      opts.allowedWorkspaces = parseAllowedWorkspacesValue(arg.slice("--allowed-workspaces=".length));
    } else if (arg === "--allow-remote") {
      opts.allowRemote = true;
    } else if (arg === "--open") {
      opts.open = true;
    } else if (arg === "--no-open") {
      opts.open = false;
    } else if (arg === "--static-dir") {
      opts.staticDir = nextValue(arg);
    } else if (arg.startsWith("--static-dir=")) {
      opts.staticDir = arg.slice("--static-dir=".length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

async function startServerFromArgs(
  argv = [],
  {
    log = console.log,
    registerSignals = true,
    openBrowserImpl = openBrowser,
    isTTY = Boolean(process.stdout && process.stdout.isTTY),
    env = process.env,
  } = {}
) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    log(HELP_TEXT.trimEnd());
    return { help: true };
  }

  const server = createOpenZCodeServer({
    host: parsed.host,
    port: parsed.port,
    workspace: parsed.workspace,
    token: parsed.token,
    noToken: parsed.noToken,
    ...(parsed.allowedWorkspaces !== undefined ? { allowedWorkspaces: parsed.allowedWorkspaces } : {}),
    allowRemote: parsed.allowRemote,
    staticDir: parsed.staticDir,
  });

  const info = await server.start();
  const accessUrl =
    info.authRequired && info.token
      ? `${info.url}/?token=${encodeURIComponent(info.token)}`
      : info.url;
  log(`OpenZCode server listening at ${accessUrl}`);
  log(`WebSocket endpoint: ${info.wsUrl}`);
  if (info.authRequired && info.token) {
    log(`Auth token enabled (Bearer or ?token=)`);
  }

  const isCI = Boolean(env && (env.CI === "1" || String(env.CI || "").toLowerCase() === "true"));
  let browserOpened = false;
  if (parsed.open && isTTY && !isCI) {
    try {
      await openBrowserImpl(accessUrl);
      browserOpened = true;
    } catch (err) {
      log(`[openzcode-server] Failed to open browser: ${err && err.message ? err.message : String(err)}`);
    }
  }

  let signalHandlers = null;
  const disposeSignals = () => {
    if (!signalHandlers) return;
    process.removeListener("SIGINT", signalHandlers.onSigint);
    process.removeListener("SIGTERM", signalHandlers.onSigterm);
    signalHandlers = null;
  };

  if (registerSignals) {
    const shutdown = () => {
      disposeSignals();
      server.stop().catch(() => {}).finally(() => {
        process.exit(0);
      });
    };
    signalHandlers = { onSigint: shutdown, onSigterm: shutdown };
    process.once("SIGINT", signalHandlers.onSigint);
    process.once("SIGTERM", signalHandlers.onSigterm);
  }

  return {
    help: false,
    server,
    info,
    accessUrl,
    browserOpened,
    stop: async () => {
      disposeSignals();
      await server.stop();
    },
  };
}

if (require.main === module) {
  startServerFromArgs(process.argv.slice(2)).catch((err) => {
    console.error(`[openzcode-server] ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  startServerFromArgs,
  buildBrowserOpenCommand,
  openBrowser,
  DEFAULT_CLI_PORT,
  HELP_TEXT,
};
