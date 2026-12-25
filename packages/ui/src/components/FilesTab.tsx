import React, { useEffect } from "react";
import type { OpenZCodeClient } from "../transport/client";
import { tokenizeCodeLine } from "../lib/markdown";
import { usePlatformStore } from "../store/platform";
import { useWorkbenchStore } from "../store/workbench";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconFile,
  IconFolder,
  IconRefresh,
} from "./Icons";

interface FilesTabProps {
  client: OpenZCodeClient;
}

function guessLanguage(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  if (ext === "ts" || ext === "tsx") return "ts";
  if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") return "js";
  if (ext === "py") return "python";
  if (ext === "sh" || ext === "bash" || ext === "zsh") return "bash";
  if (ext === "json") return "json";
  if (ext === "yml" || ext === "yaml") return "yaml";
  if (ext === "rs") return "rust";
  if (ext === "go") return "go";
  return ext;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const TreeNodeList: React.FC<{
  client: OpenZCodeClient;
  dirPath: string;
  depth: number;
}> = ({ client, dirPath, depth }) => {
  const entries = usePlatformStore((s) => s.fileTree[dirPath]);
  const expandedDirs = usePlatformStore((s) => s.expandedDirs);
  const loadingDirs = usePlatformStore((s) => s.loadingDirs);
  const toggleDir = usePlatformStore((s) => s.toggleDir);
  const readFile = usePlatformStore((s) => s.readFile);
  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const activeFilePath = useWorkbenchStore((s) => s.activeFilePath);

  if (!entries) {
    if (loadingDirs[dirPath]) {
      return (
        <div className="faint" style={{ paddingLeft: 12 + depth * 14, fontSize: 11.5 }}>
          加载中…
        </div>
      );
    }
    return null;
  }

  return (
    <>
      {entries.map((entry) => {
        const isDir = entry.type === "dir";
        const isExpanded = Boolean(expandedDirs[entry.path]);
        const isActive = !isDir && activeFilePath === entry.path;

        return (
          <React.Fragment key={entry.path}>
            <button
              type="button"
              className={`tree-row ${isActive ? "active" : ""}`}
              style={{ paddingLeft: 10 + depth * 14 }}
              onClick={() => {
                if (isDir) {
                  void toggleDir(client, entry.path);
                } else {
                  openFileTab(entry.path);
                  void readFile(client, entry.path);
                }
              }}
              title={entry.path}
            >
              {isDir ? (
                <>
                  {isExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                  <IconFolder size={13} />
                </>
              ) : (
                <>
                  <span style={{ width: 12, flex: "none" }} />
                  <IconFile size={13} />
                </>
              )}
              <span className="truncate" style={{ flex: 1 }}>
                {entry.name}
              </span>
            </button>
            {isDir && isExpanded && (
              <TreeNodeList client={client} dirPath={entry.path} depth={depth + 1} />
            )}
          </React.Fragment>
        );
      })}
    </>
  );
};

export const FilesTab: React.FC<FilesTabProps> = ({ client }) => {
  const fileTree = usePlatformStore((s) => s.fileTree);
  const loadDir = usePlatformStore((s) => s.loadDir);
  const fileContents = usePlatformStore((s) => s.fileContents);
  const readFile = usePlatformStore((s) => s.readFile);

  const openFileTabs = useWorkbenchStore((s) => s.openFileTabs);
  const activeFilePath = useWorkbenchStore((s) => s.activeFilePath);
  const setActiveFilePath = useWorkbenchStore((s) => s.setActiveFilePath);
  const closeFileTab = useWorkbenchStore((s) => s.closeFileTab);

  useEffect(() => {
    if (!fileTree["."]) {
      void loadDir(client, ".");
    }
  }, [client, fileTree, loadDir]);

  const activeFile = activeFilePath ? fileContents[activeFilePath] : null;
  const language = activeFilePath ? guessLanguage(activeFilePath) : "";
  const lines = activeFile && !activeFile.isBinary ? activeFile.content.split("\n") : [];

  return (
    <div className="files-layout">
      <div className="files-toolbar">
        <span style={{ fontWeight: 600 }}>工作区文件</span>
        <div style={{ display: "flex", gap: 4 }}>
          {activeFilePath && (
            <button
              type="button"
              className="icon-btn"
              title="刷新当前文件"
              onClick={() => void readFile(client, activeFilePath, true)}
            >
              <IconRefresh size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title="刷新目录树"
            onClick={() => void loadDir(client, ".")}
          >
            <IconFolder size={13} />
          </button>
        </div>
      </div>

      <div className="file-tree">
        <TreeNodeList client={client} dirPath="." depth={0} />
      </div>

      <div className="file-viewer">
        {openFileTabs.length > 0 && (
          <div className="file-open-tabs">
            {openFileTabs.map((filePath) => {
              const name = filePath.split("/").pop() || filePath;
              const active = filePath === activeFilePath;
              return (
                <div
                  key={filePath}
                  className={`file-tab ${active ? "active" : ""}`}
                  onClick={() => {
                    setActiveFilePath(filePath);
                    void readFile(client, filePath);
                  }}
                  title={filePath}
                >
                  <span className="truncate">{name}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ padding: 1 }}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeFileTab(filePath);
                    }}
                    title="关闭标签"
                  >
                    <IconClose size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {!activeFilePath ? (
          <div className="pane-empty">选择左侧文件以查看内容</div>
        ) : activeFile?.loading ? (
          <div className="pane-empty">正在读取 {activeFilePath}…</div>
        ) : activeFile?.error ? (
          <div className="pane-empty" style={{ color: "var(--red)" }}>
            读取失败: {activeFile.error}
          </div>
        ) : activeFile?.isBinary ? (
          <div className="pane-empty">
            <div>二进制文件不支持文本预览</div>
            <div className="mono faint">
              {activeFile.path} · {formatBytes(activeFile.size)}
            </div>
          </div>
        ) : activeFile ? (
          <>
            {activeFile.truncated && (
              <div className="pane-notice">
                文件较大（{formatBytes(activeFile.size)}），已截断显示前部内容
              </div>
            )}
            <div className="code-viewer-scroll">
              {lines.map((line, idx) => (
                <div key={idx} className="code-line">
                  <span className="code-line-num">{idx + 1}</span>
                  <span className="code-line-text">
                    {tokenizeCodeLine(line, language).map((tok, tIdx) =>
                      tok.kind === "plain" ? (
                        <React.Fragment key={tIdx}>{tok.value}</React.Fragment>
                      ) : (
                        <span key={tIdx} className={`tok-${tok.kind}`}>
                          {tok.value}
                        </span>
                      )
                    )}
                    {line === "" ? " " : null}
                  </span>
                </div>
              ))}
            </div>
          </>
        ) : (
          <div className="pane-empty">加载中…</div>
        )}
      </div>
    </div>
  );
};
