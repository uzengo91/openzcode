export type DiffLineKind = "file" | "meta" | "hunk" | "add" | "del" | "context";

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffFileSummary {
  path: string;
  additions: number;
  deletions: number;
  lines: DiffLine[];
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Parse a unified git diff string into structured lines with old/new line numbers.
 */
export function parseUnifiedDiff(diffText: string): DiffLine[] {
  const raw = String(diffText ?? "").replace(/\r\n/g, "\n");
  if (!raw.trim()) return [];

  const lines = raw.split("\n");
  // Drop trailing empty split line from final newline
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const parsed: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      parsed.push({ kind: "file", content: line, oldLine: null, newLine: null });
      continue;
    }

    const hunkMatch = line.match(HUNK_RE);
    if (hunkMatch) {
      inHunk = true;
      oldLine = Number.parseInt(hunkMatch[1], 10);
      newLine = Number.parseInt(hunkMatch[2], 10);
      parsed.push({ kind: "hunk", content: line, oldLine: null, newLine: null });
      continue;
    }

    if (!inHunk) {
      parsed.push({ kind: "meta", content: line, oldLine: null, newLine: null });
      continue;
    }

    if (line.startsWith("+") && !line.startsWith("+++")) {
      parsed.push({ kind: "add", content: line, oldLine: null, newLine });
      newLine += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      parsed.push({ kind: "del", content: line, oldLine, newLine: null });
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      parsed.push({ kind: "meta", content: line, oldLine: null, newLine: null });
    } else {
      parsed.push({ kind: "context", content: line, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }

  return parsed;
}

/**
 * Group parsed unified diff into per-file sections with addition/deletion counts.
 */
export function splitDiffByFile(diffText: string): DiffFileSummary[] {
  const lines = parseUnifiedDiff(diffText);
  const files: DiffFileSummary[] = [];
  let current: DiffFileSummary | null = null;

  for (const line of lines) {
    if (line.kind === "file") {
      const m = line.content.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const path = m ? m[2] : line.content.slice(11);
      current = { path, additions: 0, deletions: 0, lines: [line] };
      files.push(current);
      continue;
    }
    if (!current) {
      current = { path: "diff", additions: 0, deletions: 0, lines: [] };
      files.push(current);
    }
    if (line.kind === "add") current.additions += 1;
    if (line.kind === "del") current.deletions += 1;
    current.lines.push(line);
  }

  return files;
}
