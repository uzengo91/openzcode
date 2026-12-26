import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { WorkspaceProcessPool } from "@openzcode/host";

export const DEFAULT_MAX_HTTP_BODY_BYTES: number;
export const DEFAULT_MAX_PAYLOAD_BYTES: number;
export const DEFAULT_CLI_PORT: number;
export const WS_GUID: string;
export const OPCODES: Readonly<{
  CONTINUATION: 0x0;
  TEXT: 0x1;
  BINARY: 0x2;
  CLOSE: 0x8;
  PING: 0x9;
  PONG: 0xa;
}>;

export interface AuthConfig {
  authRequired: boolean;
  token: string | null;
  generated: boolean;
}

export interface AuthResult {
  ok: boolean;
  status?: number;
  code?: string;
  message?: string;
}

export function isLoopbackHost(host: string): boolean;
export function generateToken(): string;
export function resolveAuthConfig(options?: {
  host?: string;
  token?: string;
  noToken?: boolean;
}): AuthConfig;
export function safeTokenEqual(provided: string, expected: string): boolean;
export function extractToken(req: IncomingMessage, parsedUrl?: URL): string | null;
export function isOriginAllowed(
  req: IncomingMessage,
  options?: { authRequired?: boolean; serverHost?: string }
): boolean;
export function authorizeRequest(
  req: IncomingMessage,
  parsedUrl: URL | undefined,
  authConfig: AuthConfig,
  options?: { serverHost?: string }
): AuthResult;

export class WebSocketConnection {
  readonly maxPayloadBytes: number;
  readonly isOpen: boolean;
  constructor(socket: Duplex, options?: { maxPayloadBytes?: number; initialBuffer?: Buffer });
  onMessage(cb: (message: string | Buffer, meta: { isBinary: boolean }) => void): () => void;
  onClose(cb: (info: { code: number; reason: string }) => void): () => void;
  onError(cb: (err: unknown) => void): () => void;
  onPing(cb: (payload: Buffer) => void): () => void;
  sendText(text: string): boolean;
  sendJson(obj: unknown): boolean;
  sendBinary(data: Buffer | Uint8Array): boolean;
  ping(payload?: Buffer | Uint8Array): boolean;
  close(code?: number, reason?: string): void;
}

export function computeAcceptKey(secWebSocketKey: string): string;
export function encodeFrame(opcode: number, payload?: Buffer | string): Buffer;
export function handleUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head?: Buffer,
  options?: { maxPayloadBytes?: number }
): WebSocketConnection | null;

export const MIME_TYPES: Readonly<Record<string, string>>;
export function getMimeType(filePath: string): string;
export function resolveDefaultStaticDir(): string | null;
export function createStaticHandler(
  staticDir?: string | null
): (req: IncomingMessage, res: ServerResponse, pathname: string) => boolean;

export interface OpenZCodeServerOptions {
  host?: string;
  port?: number;
  workspace?: string;
  configDir?: string;
  token?: string;
  noToken?: boolean;
  staticDir?: string | null;
  cliPath?: string;
  execPath?: string;
  useElectronAsNode?: boolean;
  env?: NodeJS.ProcessEnv;
  pool?: WorkspaceProcessPool;
  keepWarmMs?: number;
  maxPayloadBytes?: number;
  ptyModule?: { spawn: (...args: unknown[]) => unknown } | null;
  allowedWorkspaces?: readonly string[] | "*";
  allowRemote?: boolean;
  remoteCli?: string;
  sshBin?: string;
  wslBin?: string;
  dockerBin?: string;
  spawnImpl?: (...args: unknown[]) => unknown;
  execFileImpl?: (...args: unknown[]) => unknown;
}

export interface OpenZCodeServerAddress {
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  token: string | null;
  authRequired: boolean;
}

export interface OpenZCodeServer {
  start(): Promise<OpenZCodeServerAddress>;
  stop(): Promise<void>;
  getAddress(): OpenZCodeServerAddress | null;
  getClientCount(): number;
  pool: WorkspaceProcessPool;
}

export function createOpenZCodeServer(options?: OpenZCodeServerOptions): OpenZCodeServer;

export interface ParsedCliArgs {
  host: string;
  port: number;
  workspace: string;
  token?: string;
  noToken: boolean;
  allowedWorkspaces?: string[] | "*";
  allowRemote: boolean;
  open: boolean;
  staticDir?: string;
  help: boolean;
}

export function buildBrowserOpenCommand(
  rawUrl: string,
  platform?: NodeJS.Platform
): { cmd: string; args: string[] };
export function openBrowser(
  rawUrl: string,
  options?: { execFileImpl?: (...args: unknown[]) => unknown; platform?: NodeJS.Platform }
): Promise<{ cmd: string; args: string[] }>;

export function parseArgs(argv?: string[]): ParsedCliArgs;
export function startServerFromArgs(
  argv?: string[],
  options?: {
    log?: (...args: unknown[]) => void;
    registerSignals?: boolean;
    openBrowserImpl?: (url: string) => unknown | Promise<unknown>;
    isTTY?: boolean;
    env?: NodeJS.ProcessEnv;
  }
): Promise<
  | { help: true }
  | {
      help: false;
      server: OpenZCodeServer;
      info: OpenZCodeServerAddress;
      accessUrl: string;
      browserOpened: boolean;
      stop(): Promise<void>;
    }
>;
