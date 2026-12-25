import React from "react";
import type { OpenZCodeClient } from "../transport/client";
import type { SidePaneTab } from "../types";
import { useWorkbenchStore } from "../store/workbench";
import { FilesTab } from "./FilesTab";
import { GitDiffTab } from "./GitDiffTab";
import { TerminalTab } from "./TerminalTab";
import { PreviewTab } from "./PreviewTab";
import { IconFile, IconGitBranch, IconGlobe, IconTerminal } from "./Icons";

interface SidePaneProps {
  client: OpenZCodeClient;
  width: number;
}

const TABS: Array<{ id: SidePaneTab; label: string; Icon: React.FC<{ size?: number }> }> = [
  { id: "files", label: "Files", Icon: IconFile },
  { id: "diff", label: "Diff", Icon: IconGitBranch },
  { id: "terminal", label: "Terminal", Icon: IconTerminal },
  { id: "preview", label: "Preview", Icon: IconGlobe },
];

export const SidePane: React.FC<SidePaneProps> = ({ client, width }) => {
  const activeSideTab = useWorkbenchStore((s) => s.activeSideTab);
  const setActiveSideTab = useWorkbenchStore((s) => s.setActiveSideTab);

  return (
    <aside className="side-pane" style={{ width }}>
      <div className="side-tabs" role="tablist">
        {TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={activeSideTab === id}
            className={`side-tab-btn ${activeSideTab === id ? "active" : ""}`}
            onClick={() => setActiveSideTab(id)}
          >
            <Icon size={13} />
            <span>{label}</span>
          </button>
        ))}
      </div>

      <div className="side-tab-body">
        {activeSideTab === "files" && <FilesTab client={client} />}
        {activeSideTab === "diff" && <GitDiffTab client={client} />}
        {activeSideTab === "terminal" && <TerminalTab client={client} />}
        {activeSideTab === "preview" && <PreviewTab />}
      </div>
    </aside>
  );
};
