"use strict";

const net = require("node:net");
const {
  createLocalScope,
  normalizeWorkspacePath,
  workspaceKey: computeWorkspaceKey,
} = require("../shared-ref");

const REMOTE_KINDS = Object.freeze(["ssh", "wsl", "docker"]);
const REMOTE_KIND_SET = new Set(REMOTE_KINDS);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const URI_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const IPV6_CHARS_RE = /^[0-9A-Fa-f:.]+$/;
const PORT_RE = /^[0-9]{1,5}$/;
const DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

const DEFAULT_REMOTE_CLI = "openzcode";
const DEFAULT_SSH_BIN = "ssh";
const DEFAULT_WSL_BIN = "wsl";
const DEFAULT_DOCKER_BIN = "docker";
const DEFAULT_SSH_CONNECT_TIMEOUT_SEC = 10;

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function assertNoControlChars(value, label) {
  if (typeof value !== "string") {
    throw makeCodedError(`${label} must be a string`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw makeCodedError(`${label} cannot contain control characters or newlines`, "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
}

function assertSafeAuthorityToken(value, label) {
  assertNoControlChars(value, label);
  if (!value) {
    throw makeCodedError(`${label} cannot be empty`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (value.startsWith("-")) {
    throw makeCodedError(`${label} cannot start with '-'`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (WHITESPACE_RE.test(value)) {
    throw makeCodedError(`${label} cannot contain whitespace`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (/[\\?#%@/:]/.test(value)) {
    throw makeCodedError(`${label} contains disallowed characters`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
}

function validateSshUser(user) {
  if (user === undefined || user === null || user === "") return null;
  assertSafeAuthorityToken(user, "SSH user");
  if (user === "." || user === ".." || !USER_RE.test(user)) {
    throw makeCodedError(`Invalid SSH user: ${user}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  return user;
}

function validateSshHost(rawHost, { bracketed = false } = {}) {
  assertNoControlChars(rawHost, "SSH host");
  if (!rawHost) {
    throw makeCodedError("SSH host cannot be empty", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (rawHost.startsWith("-")) {
    throw makeCodedError("SSH host cannot start with '-'", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (WHITESPACE_RE.test(rawHost)) {
    throw makeCodedError("SSH host cannot contain whitespace", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (bracketed || rawHost.includes(":")) {
    const inner = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    if (!inner || !IPV6_CHARS_RE.test(inner) || !net.isIPv6(inner)) {
      throw makeCodedError(`Invalid SSH IPv6 host: ${rawHost}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
    }
    return inner.toLowerCase();
  }
  if (/[\\?#%/@]/.test(rawHost) || rawHost.includes("..") || !HOSTNAME_RE.test(rawHost)) {
    throw makeCodedError(`Invalid SSH host: ${rawHost}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  return rawHost.toLowerCase();
}

function validateSshPort(port) {
  if (port === undefined || port === null || port === "") return null;
  if (typeof port === "number") {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw makeCodedError(`Invalid SSH port: ${port}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
    }
    return port;
  }
  assertNoControlChars(port, "SSH port");
  if (!PORT_RE.test(port)) {
    throw makeCodedError(`Invalid SSH port: ${port}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  const num = Number(port);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw makeCodedError(`Invalid SSH port: ${port}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  return num;
}

function validateWslDistro(distro) {
  assertSafeAuthorityToken(distro, "WSL distro");
  if (distro.includes("..") || !DISTRO_RE.test(distro)) {
    throw makeCodedError(`Invalid WSL distro: ${distro}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  return distro;
}

function validateDockerContainer(container) {
  assertSafeAuthorityToken(container, "Docker container");
  if (container.includes("..") || !CONTAINER_RE.test(container)) {
    throw makeCodedError(`Invalid Docker container: ${container}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  return container;
}

function normalizeRemotePath(rawPath, { decodePercent = false } = {}) {
  assertNoControlChars(rawPath, "Remote workspace path");
  if (!rawPath) {
    throw makeCodedError("Remote workspace path is required", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (decodePercent && /[?#]/.test(rawPath)) {
    throw makeCodedError("Remote workspace URI path cannot contain query or fragment delimiters", "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
  let candidate = rawPath;
  if (decodePercent && rawPath.includes("%")) {
    try {
      candidate = decodeURIComponent(rawPath);
    } catch {
      throw makeCodedError(`Malformed percent-encoding in remote path: ${rawPath}`, "INVALID_REMOTE_SCOPE", {
        rpcCode: -32602,
      });
    }
    assertNoControlChars(candidate, "Remote workspace path");
  }
  if (!candidate.startsWith("/")) {
    throw makeCodedError(`Remote workspace path must be absolute POSIX path: ${candidate}`, "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
  if (candidate.includes("\\")) {
    throw makeCodedError("Remote workspace path cannot contain backslashes", "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
  const rawSegments = candidate.split("/");
  if (rawSegments.includes("..")) {
    throw makeCodedError(`Remote workspace path cannot contain '..' segments: ${candidate}`, "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
  const cleanSegments = [];
  for (const seg of rawSegments) {
    if (!seg || seg === ".") continue;
    cleanSegments.push(seg);
  }
  return cleanSegments.length === 0 ? "/" : `/${cleanSegments.join("/")}`;
}

function formatSshIdentity(remote, workspacePath) {
  const userPart = remote.user ? `${remote.user}@` : "";
  const hostPart = remote.host.includes(":") ? `[${remote.host}]` : remote.host;
  const portPart = remote.port !== null && remote.port !== 22 ? `:${remote.port}` : "";
  return `ssh://${userPart}${hostPart}${portPart}${workspacePath}`;
}

function buildRemoteScopeObject(kind, workspacePath, remote) {
  let workspaceIdentity;
  if (kind === "ssh") {
    workspaceIdentity = formatSshIdentity(remote, workspacePath);
  } else if (kind === "wsl") {
    workspaceIdentity = `wsl://${remote.distro}${workspacePath}`;
  } else if (kind === "docker") {
    workspaceIdentity = `docker://${remote.container}${workspacePath}`;
  } else {
    throw makeCodedError(`Unsupported remote scope kind: ${kind}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  return {
    kind,
    workspacePath,
    workspaceIdentity,
    remote,
  };
}

function isRemoteUri(input) {
  if (typeof input !== "string") return false;
  const trimmed = input.trim();
  const match = trimmed.match(URI_SCHEME_RE);
  if (!match) return false;
  return REMOTE_KIND_SET.has(match[1].toLowerCase());
}

function parseSshAuthority(authority) {
  assertNoControlChars(authority, "SSH authority");
  if (!authority) {
    throw makeCodedError("SSH URI requires a host", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (WHITESPACE_RE.test(authority)) {
    throw makeCodedError("SSH URI authority cannot contain whitespace", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  if (/[\\?#%]/.test(authority)) {
    throw makeCodedError("SSH URI authority contains disallowed characters", "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }

  let user = null;
  let hostPort = authority;
  const atParts = authority.split("@");
  if (atParts.length > 2) {
    throw makeCodedError("SSH URI authority cannot contain multiple '@'", "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
  if (atParts.length === 2) {
    user = validateSshUser(atParts[0]);
    if (!user) {
      throw makeCodedError("SSH URI user before '@' cannot be empty", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
    }
    hostPort = atParts[1];
  }

  if (!hostPort) {
    throw makeCodedError("SSH URI host cannot be empty", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }

  let host;
  let port = null;
  if (hostPort.startsWith("[")) {
    const closeIdx = hostPort.indexOf("]");
    if (closeIdx === -1) {
      throw makeCodedError("SSH URI IPv6 literal is missing closing ']'", "INVALID_REMOTE_SCOPE", {
        rpcCode: -32602,
      });
    }
    const rawHost = hostPort.slice(1, closeIdx);
    const tail = hostPort.slice(closeIdx + 1);
    host = validateSshHost(rawHost, { bracketed: true });
    if (tail) {
      if (!tail.startsWith(":") || tail.length === 1) {
        throw makeCodedError(`Invalid SSH URI port suffix: ${tail}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
      }
      port = validateSshPort(tail.slice(1));
    }
  } else {
    const colonParts = hostPort.split(":");
    if (colonParts.length > 2) {
      throw makeCodedError("IPv6 SSH hosts must be wrapped in brackets '[...]'", "INVALID_REMOTE_SCOPE", {
        rpcCode: -32602,
      });
    }
    host = validateSshHost(colonParts[0]);
    if (colonParts.length === 2) {
      if (!colonParts[1]) {
        throw makeCodedError("SSH URI port cannot be empty", "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
      }
      port = validateSshPort(colonParts[1]);
    }
  }

  return { user, host, port };
}

function parseRemoteUri(rawUri) {
  assertNoControlChars(rawUri, "Remote workspace URI");
  const trimmed = rawUri.trim();
  const match = trimmed.match(URI_SCHEME_RE);
  if (!match) {
    throw makeCodedError(`Invalid remote workspace URI: ${rawUri}`, "INVALID_REMOTE_SCOPE", { rpcCode: -32602 });
  }
  const scheme = match[1].toLowerCase();
  if (!REMOTE_KIND_SET.has(scheme)) {
    throw makeCodedError(`Unsupported workspace URI scheme: ${scheme}://`, "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }

  const rest = trimmed.slice(match[0].length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx === -1) {
    throw makeCodedError(
      `Remote ${scheme} URI must include an absolute POSIX path (e.g. ${scheme}://target/abs/path)`,
      "INVALID_REMOTE_SCOPE",
      { rpcCode: -32602 }
    );
  }
  const authority = rest.slice(0, slashIdx);
  const rawPath = rest.slice(slashIdx);
  const workspacePath = normalizeRemotePath(rawPath, { decodePercent: true });

  if (scheme === "ssh") {
    return buildRemoteScopeObject("ssh", workspacePath, parseSshAuthority(authority));
  }
  if (scheme === "wsl") {
    return buildRemoteScopeObject("wsl", workspacePath, { distro: validateWslDistro(authority) });
  }
  return buildRemoteScopeObject("docker", workspacePath, { container: validateDockerContainer(authority) });
}

/**
 * Parse and validate a local path, remote URI (`ssh://`, `wsl://`, `docker://`),
 * or WorkspaceScope object into a canonical `RemoteScope`:
 * `{ kind: "local" | "ssh" | "wsl" | "docker", workspacePath, workspaceIdentity, remote }`.
 *
 * Invariant: `@openzcode/shared` `workspaceKey(scope) === scope.workspaceIdentity`.
 */
function parseWorkspaceScope(input) {
  if (typeof input === "string") {
    assertNoControlChars(input, "Workspace scope");
    const trimmed = input.trim();
    if (!trimmed) {
      throw makeCodedError("Workspace scope cannot be empty", "INVALID_WORKSPACE", { rpcCode: -32602 });
    }
    if (URI_SCHEME_RE.test(trimmed)) {
      return parseRemoteUri(trimmed);
    }
    const local = createLocalScope(trimmed);
    if (!local.workspacePath) {
      throw makeCodedError("Workspace scope requires a non-empty workspacePath", "INVALID_WORKSPACE", {
        rpcCode: -32602,
      });
    }
    return {
      kind: "local",
      workspacePath: local.workspacePath,
      workspaceIdentity: local.workspacePath,
      remote: null,
    };
  }

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw makeCodedError("Workspace scope must be a string or WorkspaceScope object", "INVALID_WORKSPACE", {
      rpcCode: -32602,
    });
  }

  if (input.kind === undefined || input.kind === null || input.kind === "") {
    if (typeof input.workspacePath === "string" && URI_SCHEME_RE.test(input.workspacePath.trim())) {
      return parseRemoteUri(input.workspacePath);
    }
  }

  const kind =
    typeof input.kind === "string" && input.kind.trim() ? input.kind.trim().toLowerCase() : "local";

  if (kind === "local") {
    if (typeof input.workspacePath !== "string" || !input.workspacePath.trim()) {
      throw makeCodedError("Local workspace scope requires a non-empty workspacePath", "INVALID_WORKSPACE", {
        rpcCode: -32602,
      });
    }
    assertNoControlChars(input.workspacePath, "Workspace path");
    const normalizedPath = normalizeWorkspacePath(input.workspacePath);
    if (!normalizedPath) {
      throw makeCodedError("Local workspace scope requires a non-empty workspacePath", "INVALID_WORKSPACE", {
        rpcCode: -32602,
      });
    }
    let identity = normalizedPath;
    if (typeof input.workspaceIdentity === "string" && input.workspaceIdentity.trim()) {
      assertNoControlChars(input.workspaceIdentity, "Workspace identity");
      identity = input.workspaceIdentity.trim();
      if (isRemoteUri(identity)) {
        throw makeCodedError(
          `Local workspace scope cannot use a remote URI scheme in workspaceIdentity: ${identity}`,
          "INVALID_REMOTE_SCOPE",
          { rpcCode: -32602 }
        );
      }
    }
    return {
      kind: "local",
      workspacePath: normalizedPath,
      workspaceIdentity: identity,
      remote: null,
    };
  }

  if (!REMOTE_KIND_SET.has(kind)) {
    throw makeCodedError(`Unsupported workspace scope kind: ${kind}`, "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }

  const workspacePath = normalizeRemotePath(input.workspacePath, { decodePercent: false });
  const remoteInput = input.remote && typeof input.remote === "object" ? input.remote : {};

  if (kind === "ssh") {
    const user = validateSshUser(remoteInput.user);
    const host = validateSshHost(remoteInput.host);
    const port = validateSshPort(remoteInput.port);
    return buildRemoteScopeObject("ssh", workspacePath, { user, host, port });
  }
  if (kind === "wsl") {
    const distro = validateWslDistro(remoteInput.distro);
    return buildRemoteScopeObject("wsl", workspacePath, { distro });
  }
  const container = validateDockerContainer(remoteInput.container);
  return buildRemoteScopeObject("docker", workspacePath, { container });
}

/**
 * Format a WorkspaceScope (or URI/path string) into its canonical URI/path string.
 */
function formatWorkspaceScope(scope) {
  const parsed = parseWorkspaceScope(scope);
  if (parsed.kind === "local") {
    return parsed.workspacePath;
  }
  return parsed.workspaceIdentity;
}

/**
 * Strictly single-quote a POSIX shell argument (safe against spaces, quotes, `$`, `;`, backticks).
 */
function quotePosixArg(value) {
  if (typeof value !== "string") {
    throw new TypeError("quotePosixArg requires a string");
  }
  if (value.includes("\0")) {
    throw makeCodedError("Shell argument cannot contain null bytes", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function validateBinaryPath(bin, defaultValue, label) {
  const candidate = bin === undefined || bin === null || bin === "" ? defaultValue : bin;
  assertNoControlChars(candidate, label);
  if (!candidate.trim()) {
    throw makeCodedError(`${label} cannot be empty`, "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  return candidate;
}

function validateRemoteCli(remoteCli) {
  const candidate = remoteCli === undefined || remoteCli === null || remoteCli === "" ? DEFAULT_REMOTE_CLI : remoteCli;
  assertNoControlChars(candidate, "remoteCli");
  if (!candidate.trim()) {
    throw makeCodedError("remoteCli cannot be empty", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  if (candidate.startsWith("-")) {
    throw makeCodedError("remoteCli cannot start with '-'", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  return candidate;
}

function validateArgList(args, label) {
  if (args === undefined || args === null) return [];
  if (!Array.isArray(args)) {
    throw makeCodedError(`${label} must be an array of strings`, "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    assertNoControlChars(item, `${label}[${i}]`);
    out.push(item);
  }
  return out;
}

function buildSshBaseArgs(remote, connectTimeoutSec = DEFAULT_SSH_CONNECT_TIMEOUT_SEC) {
  const args = ["-T", "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutSec}`];
  if (remote.port !== null && remote.port !== undefined) {
    args.push("-p", String(remote.port));
  }
  if (remote.user) {
    args.push("-l", remote.user);
  }
  args.push("--", remote.host);
  return args;
}

/**
 * Build an argv-only command spec `{ cmd, args }` for executing an arbitrary remote argv
 * inside `scope` without invoking a local shell.
 * For SSH, the remote command string is constructed solely from `quotePosixArg`-escaped tokens.
 */
function buildRemoteExecSpec(
  scope,
  remoteArgv,
  {
    sshBin = DEFAULT_SSH_BIN,
    wslBin = DEFAULT_WSL_BIN,
    dockerBin = DEFAULT_DOCKER_BIN,
    cwd,
    env,
    dockerInteractive = false,
  } = {}
) {
  const parsed = parseWorkspaceScope(scope);
  if (parsed.kind === "local") {
    throw makeCodedError("buildRemoteExecSpec requires a remote scope (ssh, wsl, or docker)", "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
  const argv = validateArgList(remoteArgv, "remoteArgv");
  if (argv.length === 0) {
    throw makeCodedError("remoteArgv must be non-empty", "INVALID_REMOTE_ARG", { rpcCode: -32602 });
  }
  const targetCwd = cwd !== undefined ? normalizeRemotePath(cwd) : parsed.workspacePath;
  const envEntries = [];
  if (env && typeof env === "object") {
    for (const [k, v] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        throw makeCodedError(`Invalid environment variable name: ${k}`, "INVALID_REMOTE_ARG", { rpcCode: -32602 });
      }
      assertNoControlChars(String(v), `env.${k}`);
      envEntries.push([k, String(v)]);
    }
  }

  if (parsed.kind === "ssh") {
    const cmd = validateBinaryPath(sshBin, DEFAULT_SSH_BIN, "sshBin");
    const envPrefix = envEntries.map(([k, v]) => `${k}=${quotePosixArg(v)}`);
    const remoteCmd = [
      "cd",
      "--",
      quotePosixArg(targetCwd),
      "&&",
      ...envPrefix,
      "exec",
      ...argv.map(quotePosixArg),
    ].join(" ");
    return {
      cmd,
      args: [...buildSshBaseArgs(parsed.remote), remoteCmd],
    };
  }

  if (parsed.kind === "wsl") {
    const cmd = validateBinaryPath(wslBin, DEFAULT_WSL_BIN, "wslBin");
    return {
      cmd,
      args: ["-d", parsed.remote.distro, "--cd", targetCwd, "--", ...argv],
    };
  }

  const cmd = validateBinaryPath(dockerBin, DEFAULT_DOCKER_BIN, "dockerBin");
  const args = ["exec"];
  if (dockerInteractive) args.push("-i");
  args.push("-w", targetCwd);
  for (const [k, v] of envEntries) {
    args.push("-e", `${k}=${v}`);
  }
  args.push(parsed.remote.container, ...argv);
  return { cmd, args };
}

/**
 * Build an argv-only `{ cmd, args }` spawn specification for launching the remote
 * `openzcode app-server --stdio` process over SSH, WSL, or Docker.
 */
function buildRemoteSpawnSpec(
  scope,
  {
    remoteCli = DEFAULT_REMOTE_CLI,
    sshBin = DEFAULT_SSH_BIN,
    wslBin = DEFAULT_WSL_BIN,
    dockerBin = DEFAULT_DOCKER_BIN,
    extraArgs = [],
  } = {}
) {
  const parsed = parseWorkspaceScope(scope);
  if (parsed.kind === "local") {
    throw makeCodedError("buildRemoteSpawnSpec requires a remote scope (ssh, wsl, or docker)", "INVALID_REMOTE_SCOPE", {
      rpcCode: -32602,
    });
  }
  const cli = validateRemoteCli(remoteCli);
  const extra = validateArgList(extraArgs, "extraArgs");
  return buildRemoteExecSpec(parsed, [cli, "app-server", "--stdio", ...extra], {
    sshBin,
    wslBin,
    dockerBin,
    cwd: parsed.workspacePath,
    env: { OPENZCODE_WORKSPACE: parsed.workspacePath },
    dockerInteractive: true,
  });
}

function getCanonicalWorkspaceKey(scope) {
  const parsed = parseWorkspaceScope(scope);
  return computeWorkspaceKey(parsed);
}

module.exports = {
  REMOTE_KINDS,
  DEFAULT_REMOTE_CLI,
  DEFAULT_SSH_BIN,
  DEFAULT_WSL_BIN,
  DEFAULT_DOCKER_BIN,
  isRemoteUri,
  normalizeRemotePath,
  parseWorkspaceScope,
  formatWorkspaceScope,
  quotePosixArg,
  validateRemoteCli,
  buildRemoteExecSpec,
  buildRemoteSpawnSpec,
  getCanonicalWorkspaceKey,
};
