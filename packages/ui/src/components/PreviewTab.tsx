import React, { useState } from "react";
import { sanitizeUrl } from "../lib/markdown";
import { usePlatformStore } from "../store/platform";
import { IconGlobe, IconRefresh } from "./Icons";

export const PreviewTab: React.FC = () => {
  const previewUrl = usePlatformStore((s) => s.previewUrl);
  const setPreviewUrl = usePlatformStore((s) => s.setPreviewUrl);
  const [inputUrl, setInputUrl] = useState(previewUrl);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const safeActiveUrl = sanitizeUrl(previewUrl);

  const navigate = () => {
    const trimmed = inputUrl.trim();
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    const safe = sanitizeUrl(withProto);
    if (!safe || (!safe.startsWith("http://") && !safe.startsWith("https://"))) {
      setErrorMsg("仅支持 http:// 或 https:// 本地预览地址");
      return;
    }
    setErrorMsg(null);
    setPreviewUrl(safe);
    setReloadNonce((n) => n + 1);
  };

  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div className="preview-bar">
        <IconGlobe size={13} />
        <input
          type="text"
          className="preview-url-input"
          value={inputUrl}
          onChange={(e) => setInputUrl(e.target.value)}
          placeholder="http://127.0.0.1:5173"
          onKeyDown={(e) => {
            if (e.key === "Enter") navigate();
          }}
        />
        <button type="button" className="btn sm" onClick={navigate}>
          跳转
        </button>
        <button
          type="button"
          className="icon-btn"
          title="重新加载"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <IconRefresh size={13} />
        </button>
      </div>

      {errorMsg && <div className="pane-notice">{errorMsg}</div>}

      {safeActiveUrl && (safeActiveUrl.startsWith("http://") || safeActiveUrl.startsWith("https://")) ? (
        <iframe
          key={`${safeActiveUrl}#${reloadNonce}`}
          className="preview-frame"
          src={safeActiveUrl}
          title="本地预览"
          sandbox="allow-scripts allow-forms allow-popups"
          referrerPolicy="no-referrer"
        />
      ) : (
        <div className="pane-empty">输入有效的 HTTP/HTTPS 开发服务器地址进行沙箱预览</div>
      )}
    </div>
  );
};
