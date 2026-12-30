import { useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { openDownloadDir, openLocalExternal } from "../downloadStore";
import { IBack, IFileText, IPlayF } from "../icons";

export default function LocalPlayerPage({ title, episodeLabel, filePath, onBack }: {
  title: string;
  episodeLabel: string;
  filePath: string;
  onBack: () => void;
}) {
  const [error, setError] = useState("");
  const src = convertFileSrc(filePath);

  const openExternal = async () => {
    setError("");
    try { await openLocalExternal(filePath); }
    catch (e) { setError(e instanceof Error ? e.message : "无法用系统播放器打开"); }
  };

  const openDir = async () => {
    setError("");
    try { await openDownloadDir(filePath); }
    catch (e) { setError(e instanceof Error ? e.message : "无法打开目录"); }
  };

  return (
    <div className="hpp-page refined-page local-player-page">
      <header className="local-player-header">
        <button type="button" onClick={onBack} aria-label="返回"><IBack size={20} /></button>
        <div className="min-w-0 flex-1">
          <h1>{title}</h1>
          <p>{episodeLabel || filePath}</p>
        </div>
        <div className="local-player-tools">
          <button type="button" onClick={() => void openDir()}><IFileText size={15} />打开目录</button>
          <button type="button" className="primary" onClick={() => void openExternal()}><IPlayF size={14} />用系统播放器打开</button>
        </div>
      </header>
      <div className="local-player-stage">
        {error && <p role="alert" className="hpp-error">{error}</p>}
        <video
          key={src}
          src={src}
          controls
          autoPlay
          playsInline
          className="local-player-video"
          onError={() => setError("内置播放器无法解码该本地文件，可点击右上角「用系统播放器打开」。")}
        />
      </div>
    </div>
  );
}
