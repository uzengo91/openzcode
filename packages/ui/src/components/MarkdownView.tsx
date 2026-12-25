import React, { useState } from "react";
import {
  parseMarkdown,
  tokenizeCodeLine,
  type MarkdownBlock,
  type MarkdownInline,
} from "../lib/markdown";
import { IconCopy } from "./Icons";

interface CodeBlockViewProps {
  language: string;
  code: string;
}

export const CodeBlockView: React.FC<CodeBlockViewProps> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);
  const lines = code.split("\n");

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{language || "text"}</span>
        <button className="btn ghost sm" type="button" onClick={handleCopy} title="复制代码">
          <IconCopy size={12} />
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre>
        <code>
          {lines.map((line, lineIdx) => (
            <React.Fragment key={lineIdx}>
              {tokenizeCodeLine(line, language).map((tok, tokIdx) =>
                tok.kind === "plain" ? (
                  <React.Fragment key={tokIdx}>{tok.value}</React.Fragment>
                ) : (
                  <span key={tokIdx} className={`tok-${tok.kind}`}>
                    {tok.value}
                  </span>
                )
              )}
              {lineIdx < lines.length - 1 ? "\n" : null}
            </React.Fragment>
          ))}
        </code>
      </pre>
    </div>
  );
};

function renderInlines(inlines: MarkdownInline[]): React.ReactNode {
  return inlines.map((node, idx) => {
    switch (node.type) {
      case "text":
        return <React.Fragment key={idx}>{node.value}</React.Fragment>;
      case "code":
        return (
          <code key={idx} className="md-inline-code">
            {node.value}
          </code>
        );
      case "strong":
        return <strong key={idx}>{renderInlines(node.children)}</strong>;
      case "em":
        return <em key={idx}>{renderInlines(node.children)}</em>;
      case "strike":
        return <del key={idx}>{renderInlines(node.children)}</del>;
      case "link":
        return (
          <a key={idx} href={node.href} target="_blank" rel="noopener noreferrer">
            {node.label}
          </a>
        );
      default:
        return null;
    }
  });
}

function renderBlock(block: MarkdownBlock, key: number): React.ReactNode {
  switch (block.type) {
    case "heading": {
      const content = renderInlines(block.inlines);
      if (block.level === 1) return <h1 key={key}>{content}</h1>;
      if (block.level === 2) return <h2 key={key}>{content}</h2>;
      if (block.level === 3) return <h3 key={key}>{content}</h3>;
      if (block.level === 4) return <h4 key={key}>{content}</h4>;
      if (block.level === 5) return <h5 key={key}>{content}</h5>;
      return <h6 key={key}>{content}</h6>;
    }
    case "code":
      return <CodeBlockView key={key} language={block.language} code={block.code} />;
    case "blockquote":
      return (
        <blockquote key={key}>
          {block.lines.map((line, i) => (
            <p key={i}>{renderInlines(line)}</p>
          ))}
        </blockquote>
      );
    case "list":
      if (block.ordered) {
        return (
          <ol key={key}>
            {block.items.map((item, i) => (
              <li key={i}>{renderInlines(item)}</li>
            ))}
          </ol>
        );
      }
      return (
        <ul key={key}>
          {block.items.map((item, i) => (
            <li key={i}>{renderInlines(item)}</li>
          ))}
        </ul>
      );
    case "hr":
      return <hr key={key} />;
    case "table":
      return (
        <div key={key} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {block.headers.map((cell, ci) => (
                  <th key={ci}>{renderInlines(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci}>{renderInlines(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "paragraph":
      return (
        <p key={key}>
          {renderInlines(block.inlines)}
        </p>
      );
    default:
      return null;
  }
}

export const MarkdownView: React.FC<{ content: string }> = React.memo(({ content }) => {
  const blocks = parseMarkdown(content);
  return <div className="md-body">{blocks.map((block, idx) => renderBlock(block, idx))}</div>;
});

MarkdownView.displayName = "MarkdownView";
