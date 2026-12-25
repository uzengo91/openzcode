#!/usr/bin/env node
"use strict";

const { createOpenZCodeServer } = require("./server");

const DEFAULT_CLI_PORT = 3800;

const HELP_TEXT = `Usage: openzcode-server [options]

Options:
  -w, --workspace <dir>   Workspace root directory (default: current directory)
  -p, --port <port>       Port to listen on (default: ${DEFAULT_CLI_PORT})
      --host <host>       Host/interface to bind (default: 127.0.0.1)
      --token <token>     Explicit bearer/query auth token
      --no-token          Disable auto-generated token on non-loopback hosts
      --static-dir <dir>  Static UI bundle directory (default: packages/ui/dist)
  -h, --help              Show this help message
`;

function parseArgs(argv = []) {
  const opts = {
    host: "127.0.0.1",
    port: DEFAULT_CLI_PORT,
    workspace: process.cwd(),
    token: undefined,
    noToken: false,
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

async function startServerFromArgs(argv = [], { log = console.log, registerSignals = true } = {}) {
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
  DEFAULT_CLI_PORT,
  HELP_TEXT,
};
