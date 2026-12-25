export interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export interface AnsiSegment {
  text: string;
  style: AnsiStyle;
}

const ANSI_FG_COLORS: Record<number, string> = {
  30: "#4b5563",
  31: "#f87171",
  32: "#34d399",
  33: "#fbbf24",
  34: "#60a5fa",
  35: "#c084fc",
  36: "#22d3ee",
  37: "#e5e7eb",
  90: "#6b7280",
  91: "#fca5a5",
  92: "#6ee7b7",
  93: "#fde68a",
  94: "#93c5fd",
  95: "#d8b4fe",
  96: "#67e8f9",
  97: "#f9fafb",
};

const ANSI_BG_COLORS: Record<number, string> = {
  40: "#1f2937",
  41: "#7f1d1d",
  42: "#064e3b",
  43: "#78350f",
  44: "#1e3a8a",
  45: "#581c87",
  46: "#164e63",
  47: "#4b5563",
  100: "#374151",
  101: "#991b1b",
  102: "#065f46",
  103: "#92400e",
  104: "#1d4ed8",
  105: "#6b21a8",
  106: "#0e7490",
  107: "#6b7280",
};

// Matches CSI SGR sequences (\x1b[...m) and strips unrelated CSI/OSC control sequences safely.
const ANSI_TOKEN_RE = /\x1b\[([0-9;]*)m|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Parse ANSI escape sequences into styled text segments for safe React rendering.
 * Also handles carriage returns (\r\n -> \n, stripping bare \r).
 */
export function parseAnsi(input: string): AnsiSegment[] {
  const normalized = String(input ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "");
  if (!normalized) return [];

  const segments: AnsiSegment[] = [];
  let current: AnsiStyle = {};
  let lastIndex = 0;

  const pushText = (text: string) => {
    if (!text) return;
    segments.push({ text, style: { ...current } });
  };

  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushText(normalized.slice(lastIndex, match.index));
    }
    lastIndex = ANSI_TOKEN_RE.lastIndex;

    const sgr = match[1];
    if (sgr === undefined) {
      // Non-SGR escape sequence stripped
      continue;
    }

    const codes = sgr === "" ? [0] : sgr.split(";").map((part) => Number.parseInt(part, 10));
    for (let idx = 0; idx < codes.length; idx += 1) {
      const code = Number.isFinite(codes[idx]) ? codes[idx] : 0;
      if (code === 0) {
        current = {};
      } else if (code === 1) {
        current.bold = true;
      } else if (code === 2) {
        current.dim = true;
      } else if (code === 3) {
        current.italic = true;
      } else if (code === 4) {
        current.underline = true;
      } else if (code === 22) {
        delete current.bold;
        delete current.dim;
      } else if (code === 23) {
        delete current.italic;
      } else if (code === 24) {
        delete current.underline;
      } else if (code === 39) {
        delete current.fg;
      } else if (code === 49) {
        delete current.bg;
      } else if (ANSI_FG_COLORS[code]) {
        current.fg = ANSI_FG_COLORS[code];
      } else if (ANSI_BG_COLORS[code]) {
        current.bg = ANSI_BG_COLORS[code];
      } else if ((code === 38 || code === 48) && codes[idx + 1] === 5 && idx + 2 < codes.length) {
        // Skip 256-color params cleanly
        idx += 2;
      } else if ((code === 38 || code === 48) && codes[idx + 1] === 2 && idx + 4 < codes.length) {
        const r = codes[idx + 2];
        const g = codes[idx + 3];
        const b = codes[idx + 4];
        const hex = `rgb(${Math.max(0, Math.min(255, r))},${Math.max(0, Math.min(255, g))},${Math.max(0, Math.min(255, b))})`;
        if (code === 38) current.fg = hex;
        else current.bg = hex;
        idx += 4;
      }
    }
  }

  if (lastIndex < normalized.length) {
    pushText(normalized.slice(lastIndex));
  }

  return segments;
}

/**
 * Strip all ANSI control sequences, returning plain text.
 */
export function stripAnsi(input: string): string {
  return parseAnsi(input).map((seg) => seg.text).join("");
}
