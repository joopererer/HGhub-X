import { useEffect, useState } from "react";
import { fmtTime } from "../format";
import { useStore } from "../store";
import { clearResumeSnapshot, useResumeSnapshot } from "../resumePlayback";
import { IClose, IPlayF } from "../icons";

export default function MiniResumeBar() {
  const app = useStore();
  const snap = useResumeSnapshot();
  const [broken, setBroken] = useState(false);

  useEffect(() => { setBroken(false); }, [snap?.cover]);

  const top = app.stack[app.stack.length - 1];
  const hidden =
    !snap ||
    app.watching ||
    top?.kind === "media" ||
    top?.kind === "localPlayer";

  if (hidden) return null;

  const progressText = snap.durationSec > 0
    ? `${fmtTime(snap.positionSec)} / ${fmtTime(snap.durationSec)}`
    : fmtTime(snap.positionSec);
  const pct = snap.durationSec > 0
    ? Math.min(100, Math.max(0, (snap.positionSec / snap.durationSec) * 100))
    : 0;

  const resume = () => {
    app.push({
      kind: "media",
      pluginId: snap.pluginId,
      mediaId: snap.mediaId,
      start: {
        playlistId: snap.playlistId,
        episodeId: snap.episodeId,
        positionSec: Math.max(0, Math.floor(snap.positionSec)),
      },
    });
  };

  return (
    <aside className="mini-resume-bar" aria-label="继续观看">
      <div className="mini-resume-thumb">
        {snap.cover && !broken ? (
          <img src={snap.cover} alt="" onError={() => setBroken(true)} />
        ) : (
          <span>{[...snap.title].slice(0, 1).join("") || "剧"}</span>
        )}
      </div>
      <div className="mini-resume-info">
        <strong className="clamp-1">{snap.title}</strong>
        <span className="clamp-1">
          {snap.episodeLabel ? `${snap.episodeLabel} · ` : ""}{progressText}
        </span>
        {pct > 0 && (
          <div className="mini-resume-progress" aria-hidden="true">
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <button type="button" className="mini-resume-play" onClick={resume}>
        <IPlayF size={12} />继续播放
      </button>
      <button
        type="button"
        className="mini-resume-close"
        aria-label="关闭继续观看提示"
        title="关闭"
        onClick={clearResumeSnapshot}
      >
        <IClose size={14} />
      </button>
    </aside>
  );
}
