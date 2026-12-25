import React, { useEffect, useMemo, useRef, useState } from "react";
import { parseAnsi } from "../lib/ansi";
import type { OpenZCodeClient } from "../transport/client";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import { IconClose, IconPlus, IconTerminal } from "./Icons";

interface TerminalTabProps {
  client: OpenZCodeClient;
}

export const TerminalTab: React.FC<TerminalTabProps> = ({ client }) => {
  const terminals = usePlatformStore((s) => s.terminals);
  const activeTerminalId = usePlatformStore((s) => s.activeTerminalId);
  const setActiveTerminalId = usePlatformStore((s) => s.setActiveTerminalId);
  const createTerminal = usePlatformStore((s) => s.createTerminal);
  const refreshTerminals = usePlatformStore((s) => s.refreshTerminals);
  const writeTerminal = usePlatformStore((s) => s.writeTerminal);
  const killTerminal = usePlatformStore((s) => s.killTerminal);
  const clearTerminalOutput = usePlatformStore((s) => s.clearTerminalOutput);
  const workspace = useSessionStore((s) => s.workspace);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const [commandInput, setCommandInput] = useState("");
  const outRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void refreshTerminals(client);
  }, [client, refreshTerminals]);

  const activeTerm = terminals.find((t) => t.terminalId === activeTerminalId) ?? terminals[0] ?? null;

  const segments = useMemo(
    () => parseAnsi(activeTerm?.output || ""),
    [activeTerm?.output]
  );

  useEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [activeTerm?.output]);

  const handleCreate = async () => {
    try {
      await createTerminal(client, workspace || undefined);
    } catch (err) {
      pushToast(`新建终端失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const sendLine = async () => {
    if (!activeTerm || activeTerm.exited) return;
    const data = `${commandInput}\n`;
    setCommandInput("");
    try {
      await writeTerminal(client, activeTerm.terminalId, data);
    } catch (err) {
      pushToast(`写入终端失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const sendCtrlC = async () => {
    if (!activeTerm || activeTerm.exited) return;
    try {
      await writeTerminal(client, activeTerm.terminalId, "\x03");
    } catch (err) {
      pushToast(`发送 Ctrl+C 失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  return (
    <div className="term-shell">
      <div className="term-tabs">
        {terminals.map((term) => (
          <div
            key={term.terminalId}
            className={`term-tab ${activeTerm?.terminalId === term.terminalId ? "active" : ""}`}
            onClick={() => setActiveTerminalId(term.terminalId)}
          >
            <IconTerminal size={12} />
            <span>{term.title}</span>
            <span className={`badge mono ${term.mode === "pty" ? "green" : "blue"}`} style={{ padding: "0 5px", fontSize: 9.5 }}>
              {term.mode}
            </span>
            <button
              type="button"
              className="icon-btn"
              style={{ padding: 1 }}
              title="关闭终端"
              onClick={(e) => {
                e.stopPropagation();
                void killTerminal(client, term.terminalId);
              }}
            >
              <IconClose size={11} />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => void handleCreate()}
          title="新建终端"
        >
          <IconPlus size={12} />
          <span>新建</span>
        </button>
        {activeTerm && (
          <div style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => void sendCtrlC()}
              title="发送 Ctrl+C"
            >
              Ctrl+C
            </button>
            <button
              type="button"
              className="btn ghost sm"
              onClick={() => clearTerminalOutput(activeTerm.terminalId)}
              title="清屏"
            >
              清屏
            </button>
          </div>
        )}
      </div>

      {!activeTerm ? (
        <div className="pane-empty" style={{ color: "#8b95a5" }}>
          <div>内置终端尚未启动</div>
          <button type="button" className="btn primary sm" onClick={() => void handleCreate()}>
            新建终端会话
          </button>
        </div>
      ) : (
        <>
          <div ref={outRef} className="term-output">
            {segments.length === 0 ? (
              <span style={{ color: "#5a6475" }}>
                已连接终端 [{activeTerm.mode}] cwd: {activeTerm.cwd || workspace}
                {activeTerm.pid ? ` (pid ${activeTerm.pid})` : ""}
              </span>
            ) : (
              segments.map((seg, idx) => (
                <span
                  key={idx}
                  style={{
                    color: seg.style.fg,
                    backgroundColor: seg.style.bg,
                    fontWeight: seg.style.bold ? 700 : undefined,
                    opacity: seg.style.dim ? 0.65 : undefined,
                    fontStyle: seg.style.italic ? "italic" : undefined,
                    textDecoration: seg.style.underline ? "underline" : undefined,
                  }}
                >
                  {seg.text}
                </span>
              ))
            )}
            {activeTerm.exited && (
              <div style={{ color: "#fbbf24", marginTop: 8 }}>
                [进程已退出 code={activeTerm.exitCode ?? "null"} signal={activeTerm.exitSignal ?? "none"}]
              </div>
            )}
          </div>

          <div className="term-input-row">
            <span className="term-prompt">$</span>
            <input
              type="text"
              className="term-input"
              value={commandInput}
              disabled={activeTerm.exited}
              placeholder={activeTerm.exited ? "终端已退出" : "输入命令并按 Enter 发送（Ctrl+C 中断）…"}
              onChange={(e) => setCommandInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void sendLine();
                } else if (e.key.toLowerCase() === "c" && e.ctrlKey) {
                  e.preventDefault();
                  void sendCtrlC();
                } else if (e.key.toLowerCase() === "l" && e.ctrlKey) {
                  e.preventDefault();
                  clearTerminalOutput(activeTerm.terminalId);
                }
              }}
            />
            <button
              type="button"
              className="btn sm"
              disabled={activeTerm.exited}
              onClick={() => void sendLine()}
            >
              执行
            </button>
          </div>
        </>
      )}
    </div>
  );
};
