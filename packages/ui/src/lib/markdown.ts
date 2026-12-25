export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; inlines: MarkdownInline[] }
  | { type: "code"; language: string; code: string }
  | { type: "blockquote"; lines: MarkdownInline[][] }
  | { type: "list"; ordered: boolean; items: MarkdownInline[][] }
  | { type: "hr" }
  | { type: "table"; headers: MarkdownInline[][]; rows: MarkdownInline[][][] }
  | { type: "paragraph"; inlines: MarkdownInline[] };

export type MarkdownInline =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong"; children: MarkdownInline[] }
  | { type: "em"; children: MarkdownInline[] }
  | { type: "strike"; children: MarkdownInline[] }
  | { type: "link"; label: string; href: string };

export type CodeTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "type"
  | "punctuation";

export interface CodeToken {
  kind: CodeTokenKind;
  value: string;
}

const SAFE_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * Only permit safe external protocols. Blocks javascript:, data:, vbscript:, file:, etc.
 */
export function sanitizeUrl(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Parse inline markdown safely into structured AST tokens (never produces raw HTML).
 */
export function parseInlineMarkdown(input: string): MarkdownInline[] {
  const tokens: MarkdownInline[] = [];
  const text = String(input ?? "");
  let i = 0;

  const pushText = (value: string) => {
    if (!value) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      prev.value += value;
    } else {
      tokens.push({ type: "text", value });
    }
  };

  while (i < text.length) {
    // Escaped character
    if (text[i] === "\\" && i + 1 < text.length) {
      pushText(text[i + 1]);
      i += 2;
      continue;
    }

    // Inline code span
    if (text[i] === "`") {
      let tickLen = 1;
      while (text[i + tickLen] === "`") tickLen += 1;
      const closeIdx = text.indexOf("`".repeat(tickLen), i + tickLen);
      if (closeIdx !== -1) {
        tokens.push({ type: "code", value: text.slice(i + tickLen, closeIdx) });
        i = closeIdx + tickLen;
        continue;
      }
    }

    // Link [label](url)
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const rawUrl = text.slice(closeBracket + 2, closeParen);
          const safeHref = sanitizeUrl(rawUrl);
          if (safeHref) {
            tokens.push({ type: "link", label, href: safeHref });
          } else {
            // Neutralize unsafe schemes as literal text instead of rendering an executable href.
            pushText(label);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold **...** or __...__
    if (text.startsWith("**", i) || text.startsWith("__", i)) {
      const marker = text.slice(i, i + 2);
      const closeIdx = text.indexOf(marker, i + 2);
      if (closeIdx > i + 2) {
        tokens.push({
          type: "strong",
          children: parseInlineMarkdown(text.slice(i + 2, closeIdx)),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (text.startsWith("~~", i)) {
      const closeIdx = text.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        tokens.push({
          type: "strike",
          children: parseInlineMarkdown(text.slice(i + 2, closeIdx)),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic *...* (avoid matching list bullets or stray spaces)
    if (text[i] === "*" && text[i + 1] && text[i + 1] !== " " && text[i + 1] !== "*") {
      const closeIdx = text.indexOf("*", i + 1);
      if (closeIdx > i + 1 && text[closeIdx - 1] !== " ") {
        tokens.push({
          type: "em",
          children: parseInlineMarkdown(text.slice(i + 1, closeIdx)),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    // Bare URL autolink
    const urlMatch = text.slice(i).match(/^https?:\/\/[^\s<>"')\]]+/);
    if (urlMatch) {
      const safeHref = sanitizeUrl(urlMatch[0]);
      if (safeHref) {
        tokens.push({ type: "link", label: urlMatch[0], href: safeHref });
        i += urlMatch[0].length;
        continue;
      }
    }

    pushText(text[i]);
    i += 1;
  }

  return tokens;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

/**
 * Parse block-level markdown into a safe AST.
 * All text remains unescaped string data intended strictly for React text nodes.
 */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const normalized = String(source ?? "").replace(/\r\n/g, "\n");
  if (!normalized) return [];

  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip empty lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^```([\w.+#-]*)\s*$/);
    if (fenceMatch) {
      const language = fenceMatch[1] || "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing ```
      blocks.push({ type: "code", language, code: codeLines.join("\n") });
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        type: "heading",
        level,
        inlines: parseInlineMarkdown(headingMatch[2]),
      });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line).map((cell) => parseInlineMarkdown(cell));
      const rows: MarkdownInline[][][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]).map((cell) => parseInlineMarkdown(cell)));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines: MarkdownInline[][] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(parseInlineMarkdown(lines[i].replace(/^>\s?/, "")));
        i += 1;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: MarkdownInline[][] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(parseInlineMarkdown(lines[i].replace(/^\s*[-*+]\s+/, "")));
        i += 1;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: MarkdownInline[][] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(parseInlineMarkdown(lines[i].replace(/^\s*\d+[.)]\s+/, "")));
        i += 1;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph (consume until blank or next block starter)
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({
      type: "paragraph",
      inlines: parseInlineMarkdown(paraLines.join("\n")),
    });
  }

  return blocks;
}

const KEYWORD_SET = new Set([
  "const", "let", "var", "function", "return", "if", "else", "for", "while", "do",
  "switch", "case", "break", "continue", "default", "try", "catch", "finally", "throw",
  "new", "class", "extends", "implements", "interface", "type", "import", "from", "export",
  "as", "async", "await", "yield", "true", "false", "null", "undefined", "void", "typeof",
  "instanceof", "in", "of", "def", "elif", "lambda", "pass", "with", "fn", "pub", "mut",
  "impl", "struct", "enum", "match", "use", "mod", "go", "func", "defer", "package",
  "select", "echo", "fi", "then", "done", "esac", "readonly", "local", "static", "private",
  "public", "protected",
]);

/**
 * Lightweight, safe tokenizer for syntax highlighting code blocks without innerHTML.
 */
export function tokenizeCodeLine(line: string, language = ""): CodeToken[] {
  const tokens: CodeToken[] = [];
  const lang = language.toLowerCase();
  const isHashComment = lang === "py" || lang === "python" || lang === "sh" || lang === "bash" || lang === "zsh" || lang === "yaml" || lang === "yml" || lang === "toml";
  const isJson = lang === "json";

  let i = 0;
  const push = (kind: CodeTokenKind, value: string) => {
    if (!value) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) prev.value += value;
    else tokens.push({ kind, value });
  };

  while (i < line.length) {
    // Line comments
    if (!isJson && (line.startsWith("//", i) || (isHashComment && line[i] === "#"))) {
      push("comment", line.slice(i));
      break;
    }

    // Strings
    const ch = line[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      push("string", line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      const m = line.slice(i).match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/);
      if (m) {
        push("number", m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const m = line.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (m) {
        const word = m[0];
        if (KEYWORD_SET.has(word)) {
          push("keyword", word);
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
          push("type", word);
        } else {
          push("plain", word);
        }
        i += word.length;
        continue;
      }
    }

    // Punctuation
    if (/[{}()[\].,;:=<>!&|?+\-*/%~^]/.test(ch)) {
      push("punctuation", ch);
      i += 1;
      continue;
    }

    push("plain", ch);
    i += 1;
  }

  return tokens;
}
