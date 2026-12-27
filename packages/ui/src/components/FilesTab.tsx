import React, { useEffect, useRef, useState } from "react";
import type { OpenZCodeClient } from "../transport/client";
import { tokenizeCodeLine } from "../lib/markdown";
import { usePlatformStore } from "../store/platform";
import { useWorkbenchStore } from "../store/workbench";
import type { FsEntry } from "../types";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEdit,
  IconFile,
  IconFilePlus,
  IconFolder,
  IconFolderPlus,
  IconRefresh,
  IconSave,
  IconSearch,
  IconTrash,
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
  onStartRename: (entry: FsEntry) => void;
  onDelete: (entry: FsEntry) => void;
  confirmDeletePath: string | null;
  onCancelDelete: () => void;
}> = ({ client, dirPath, depth, onStartRename, onDelete, confirmDeletePath, onCancelDelete }) => {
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
        const confirming = confirmDeletePath === entry.path;

        return (
          <React.Fragment key={entry.path}>
            <div
              className={`tree-row ${isActive ? "active" : ""}`}
              style={{ paddingLeft: 10 + depth * 14 }}
              title={entry.path}
              role="button"
              tabIndex={0}
              onClick={() => {
                if (confirming) return;
                if (isDir) {
                  void toggleDir(client, entry.path);
                } else {
                  openFileTab(entry.path);
                  void readFile(client, entry.path);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  if (isDir) void toggleDir(client, entry.path);
                  else {
                    openFileTab(entry.path);
                    void readFile(client, entry.path);
                  }
                }
              }}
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
              {confirming ? (
                <span className="tree-row-actions always" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="btn danger sm"
                    style={{ padding: "1px 5px", fontSize: 10.5 }}
                    onClick={() => onDelete(entry)}
                  >
                    确认
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 18, height: 18 }}
                    title="取消"
                    onClick={onCancelDelete}
                  >
                    <IconClose size={10} />
                  </button>
                </span>
              ) : (
                <span className="tree-row-actions" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    title="重命名"
                    onClick={() => onStartRename(entry)}
                  >
                    <IconEdit size={11} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 20, height: 20 }}
                    title="删除"
                    onClick={() => onDelete(entry)}
                  >
                    <IconTrash size={11} />
                  </button>
                </span>
              )}
            </div>
            {isDir && isExpanded && (
              <TreeNodeList
                client={client}
                dirPath={entry.path}
                depth={depth + 1}
                onStartRename={onStartRename}
                onDelete={onDelete}
                confirmDeletePath={confirmDeletePath}
                onCancelDelete={onCancelDelete}
              />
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
  const searchFiles = usePlatformStore((s) => s.searchFiles);
  const writeFile = usePlatformStore((s) => s.writeFile);
  const mkdir = usePlatformStore((s) => s.mkdir);
  const renameEntry = usePlatformStore((s) => s.renameEntry);
  const deleteEntry = usePlatformStore((s) => s.deleteEntry);

  const openFileTabs = useWorkbenchStore((s) => s.openFileTabs);
  const activeFilePath = useWorkbenchStore((s) => s.activeFilePath);
  const setActiveFilePath = useWorkbenchStore((s) => s.setActiveFilePath);
  const closeFileTab = useWorkbenchStore((s) => s.closeFileTab);
  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const wrapLines = useWorkbenchStore((s) => s.wrapLines);
  const fileSearchFocusTick = useWorkbenchStore((s) => s.fileSearchFocusTick);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FsEntry[] | null>(null);
  const [inlineAction, setInlineAction] = useState<
    | { kind: "newFile" | "newDir"; value: string }
    | { kind: "rename"; from: string; value: string }
    | null
  >(null);
  const [confirmDeletePath, setConfirmDeletePath] = useState<string | null>(null);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [savingFile, setSavingFile] = useState(false);

  useEffect(() => {
    if (!fileTree["."]) {
      void loadDir(client, ".");
    }
  }, [client, fileTree, loadDir]);

  useEffect(() => {
    if (fileSearchFocusTick > 0) {
      searchRef.current?.focus();
    }
  }, [fileSearchFocusTick]);

  useEffect(() => {
    if (editingPath && editingPath !== activeFilePath) {
      setEditingPath(null);
      setEditDraft("");
    }
  }, [activeFilePath, editingPath]);

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    const timer = setTimeout(() => {
      void searchFiles(client, q).then((entries) => setSearchResults(entries));
    }, 180);
    return () => clearTimeout(timer);
  }, [client, searchFiles, searchQuery]);

  const submitInlineAction = async () => {
    if (!inlineAction) return;
    const val = inlineAction.value.trim();
    if (!val) {
      setInlineAction(null);
      return;
    }
    try {
      if (inlineAction.kind === "newFile") {
        await writeFile(client, val, "", false);
        openFileTab(val);
        pushToast(`已创建文件 ${val}`, "success");
      } else if (inlineAction.kind === "newDir") {
        await mkdir(client, val);
        pushToast(`已创建目录 ${val}`, "success");
      } else if (inlineAction.kind === "rename" && val !== inlineAction.from) {
        await renameEntry(client, inlineAction.from, val);
        if (activeFilePath === inlineAction.from) setActiveFilePath(val);
        pushToast(`已重命名为 ${val}`, "success");
      }
      setInlineAction(null);
    } catch (err) {
      pushToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleDelete = async (entry: FsEntry) => {
    if (confirmDeletePath !== entry.path) {
      setConfirmDeletePath(entry.path);
      return;
    }
    setConfirmDeletePath(null);
    try {
      await deleteEntry(client, entry.path);
      if (activeFilePath === entry.path) closeFileTab(entry.path);
      pushToast(`已删除 ${entry.path}`, "info");
    } catch (err) {
      pushToast(`删除失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const activeFile = activeFilePath ? fileContents[activeFilePath] : null;
  const isEditingActive = Boolean(activeFilePath && editingPath === activeFilePath);
  const canEditActive = Boolean(activeFile && !activeFile.loading && !activeFile.error && !activeFile.isBinary && !activeFile.truncated);
  const isDirty = Boolean(isEditingActive && activeFile && editDraft !== activeFile.content);

  const handleSaveEdit = async () => {
    if (!activeFilePath || !canEditActive || savingFile) return;
    setSavingFile(true);
    try {
      await writeFile(client, activeFilePath, editDraft, true);
      pushToast(`已保存 ${activeFilePath}`, "success");
    } catch (err) {
      pushToast(`保存失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      setSavingFile(false);
    }
  };

  const language = activeFilePath ? guessLanguage(activeFilePath) : "";
  const lines = activeFile && !activeFile.isBinary ? activeFile.content.split("\n") : [];

  return (
    <div className="files-layout">
      <div className="files-toolbar">
        <span style={{ fontWeight: 600 }}>工作区文件</span>
        <div style={{ display: "flex", gap: 2 }}>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24 }}
            title="新建文件"
            onClick={() => setInlineAction({ kind: "newFile", value: "" })}
          >
            <IconFilePlus size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24 }}
            title="新建文件夹"
            onClick={() => setInlineAction({ kind: "newDir", value: "" })}
          >
            <IconFolderPlus size={13} />
          </button>
          {activeFilePath && (
            <button
              type="button"
              className="icon-btn"
              style={{ width: 24, height: 24 }}
              title="刷新当前文件"
              onClick={() => void readFile(client, activeFilePath, true)}
            >
              <IconRefresh size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 24, height: 24 }}
            title="刷新目录树"
            onClick={() => void loadDir(client, ".")}
          >
            <IconFolder size={13} />
          </button>
        </div>
      </div>

      <div className="files-search-bar">
        <IconSearch size={12} className="muted" />
        <input
          ref={searchRef}
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="快速搜索文件名…"
          data-testid="files-search-input"
        />
        {searchQuery && (
          <button
            type="button"
            className="icon-btn"
            style={{ width: 18, height: 18 }}
            onClick={() => setSearchQuery("")}
            title="清除搜索"
          >
            <IconClose size={10} />
          </button>
        )}
      </div>

      {inlineAction && (
        <div className="files-inline-form">
          <input
            type="text"
            value={inlineAction.value}
            autoFocus
            placeholder={
              inlineAction.kind === "newFile"
                ? "相对文件路径，如 src/demo.ts"
                : inlineAction.kind === "newDir"
                  ? "相对目录路径，如 src/utils"
                  : "输入新路径"
            }
            onChange={(e) => setInlineAction({ ...inlineAction, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitInlineAction();
              else if (e.key === "Escape") setInlineAction(null);
            }}
          />
          <button type="button" className="btn primary sm" onClick={() => void submitInlineAction()}>
            确定
          </button>
          <button type="button" className="btn ghost sm" onClick={() => setInlineAction(null)}>
            取消
          </button>
        </div>
      )}

      <div className="file-tree">
        {searchResults !== null ? (
          searchResults.length === 0 ? (
            <div className="pane-empty" style={{ padding: 16 }}>
              未找到匹配文件
            </div>
          ) : (
            searchResults.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className={`tree-row ${activeFilePath === entry.path ? "active" : ""}`}
                style={{ paddingLeft: 10 }}
                title={entry.path}
                onClick={() => {
                  openFileTab(entry.path);
                  void readFile(client, entry.path);
                }}
              >
                <IconFile size={13} />
                <span className="truncate">{entry.name}</span>
                <span className="mono faint truncate" style={{ marginLeft: "auto", fontSize: 10.5 }}>
                  {entry.path}
                </span>
              </button>
            ))
          )
        ) : (
          <TreeNodeList
            client={client}
            dirPath="."
            depth={0}
            onStartRename={(entry) => setInlineAction({ kind: "rename", from: entry.path, value: entry.path })}
            onDelete={(entry) => void handleDelete(entry)}
            confirmDeletePath={confirmDeletePath}
            onCancelDelete={() => setConfirmDeletePath(null)}
          />
        )}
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
                  <span className="truncate">
                    {name}
                    {filePath === activeFilePath && isDirty ? " ●" : ""}
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 18, height: 18 }}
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
                文件较大（{formatBytes(activeFile.size)}），已截断显示前部内容（只读）
              </div>
            )}
            <div className="file-editor-bar">
              <span className="mono faint truncate" style={{ flex: 1 }} title={activeFilePath}>
                {activeFilePath}
                {isDirty && <span style={{ color: "var(--yellow)", marginLeft: 6 }}>● 未保存</span>}
              </span>
              {canEditActive && !isEditingActive && (
                <button
                  type="button"
                  className="btn ghost sm"
                  data-testid="file-edit-toggle"
                  onClick={() => {
                    setEditingPath(activeFilePath);
                    setEditDraft(activeFile.content);
                  }}
                >
                  <IconEdit size={11} />
                  <span>编辑</span>
                </button>
              )}
              {isEditingActive && (
                <>
                  <button
                    type="button"
                    className="btn primary sm"
                    data-testid="file-save-btn"
                    disabled={!isDirty || savingFile}
                    onClick={() => void handleSaveEdit()}
                    title="保存 (Ctrl/Cmd+S)"
                  >
                    <IconSave size={11} />
                    <span>{savingFile ? "保存中…" : "保存"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={() => {
                      setEditingPath(null);
                      setEditDraft("");
                    }}
                  >
                    {isDirty ? "取消" : "预览"}
                  </button>
                </>
              )}
            </div>
            {isEditingActive ? (
              <textarea
                className="file-editor-textarea mono"
                data-testid="file-editor-textarea"
                style={{ fontSize: "var(--code-font-size, 12px)" }}
                value={editDraft}
                spellCheck={false}
                onChange={(e) => setEditDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    void handleSaveEdit();
                  } else if (e.key === "Escape" && !isDirty) {
                    setEditingPath(null);
                    setEditDraft("");
                  }
                }}
              />
            ) : (
              <div
                className={`code-viewer-scroll ${wrapLines ? "wrap-lines" : ""}`}
                style={{ fontSize: "var(--code-font-size, 12px)" }}
              >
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
            )}
          </>
        ) : (
          <div className="pane-empty">加载中…</div>
        )}
      </div>
    </div>
  );
};
