import { useEffect, useMemo, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import Feed from "../components/Feed";
import { formatBytes, openDownloadDir, openLocalExternal, useDownloadTasks } from "../downloadStore";
import { useStore } from "../store";
import { pluginCommand, type PreparedMedia } from "./client";
import type { MediaDetail } from "./protocol";
import { IFileText, IPlayF } from "../icons";

export interface LocalEpisodeItem {
  episodeId?: string;
  label: string;
  filePath: string;
  bytes?: number;
}

export default function LocalPlayerPage({ pluginId, mediaId, title, episodeLabel, filePath, bytes, episodes, onBack }: {
  pluginId?: string;
  mediaId?: string;
  title: string;
  episodeLabel: string;
  filePath: string;
  bytes?: number;
  episodes?: LocalEpisodeItem[];
  onBack: () => void;
}) {
  const app = useStore();
  const tasks = useDownloadTasks();
  const list = useMemo<LocalEpisodeItem[]>(
    () => (episodes && episodes.length ? episodes : [{ label: episodeLabel || title, filePath, bytes }]),
    [episodes, episodeLabel, title, filePath, bytes],
  );
  const [currentIdx, setCurrentIdx] = useState(() => {
    const idx = list.findIndex((e) => e.filePath === filePath);
    return idx >= 0 ? idx : 0;
  });
  const [error, setError] = useState("");
  const [remoteDetail, setRemoteDetail] = useState<MediaDetail | null>(null);
  const current = list[currentIdx] ?? list[0];

  useEffect(() => {
    app.setWatching(true);
    return () => app.setWatching(false);
  }, []);

  useEffect(() => {
    setError("");
  }, [current.filePath]);

  // 按需拉取完整剧集列表（离线或失败时自动降级为仅显示已下载分集）
  useEffect(() => {
    if (!pluginId || !mediaId) return;
    let live = true;
    const requestId = crypto.randomUUID();
    void pluginCommand<MediaDetail>("call", {
      id: pluginId,
      method: "media.getDetail",
      args: { id: mediaId },
      requestId,
    }).then((res) => {
      if (live) setRemoteDetail(res);
    }).catch(() => {
      // 离线或插件不可用时静默降级为已下载列表
    });
    return () => {
      live = false;
      void pluginCommand("cancel", { requestId }).catch(() => {});
    };
  }, [pluginId, mediaId]);

  const downloadedMap = useMemo(() => {
    const map = new Map<string, LocalEpisodeItem>();
    for (const item of list) {
      if (item.episodeId) map.set(item.episodeId, item);
    }
    if (pluginId && mediaId) {
      for (const t of tasks) {
        if (t.plugin_id === pluginId && t.media_id === mediaId) {
          for (const ep of t.episodes) {
            if (ep.status === "done" && ep.file_path) {
              map.set(ep.episode_id, {
                episodeId: ep.episode_id,
                label: ep.label || `第 ${ep.index} 集`,
                filePath: ep.file_path,
                bytes: ep.bytes,
              });
            }
          }
        }
      }
    }
    return map;
  }, [list, tasks, pluginId, mediaId]);

  const media = useMemo<PreparedMedia>(() => ({
    sessionId: `local-${currentIdx}`,
    version: 1,
    url: convertFileSrc(current.filePath),
    format: "progressive",
    providerId: "local",
    playback: { subtitles: [] },
    choices: {
      source: { pluginId: "local", servers: [], streams: [], streamIndex: 0 },
    },
  }), [current.filePath, currentIdx]);

  const handleFailure = () => {
    const vid = document.querySelector<HTMLVideoElement>(".local-unified-player video");
    const code = vid?.error?.code;
    const sizeText = current.bytes ? formatBytes(current.bytes) : "未知大小";
    const codePart = code !== undefined ? `（video.error.code = ${code}，文件大小 ${sizeText}）` : `（文件大小 ${sizeText}）`;
    setError(`内置播放器无法解码该本地文件${codePart}。可在「更多」或下方使用系统播放器打开。`);
  };

  const openExternal = async () => {
    try { await openLocalExternal(current.filePath); }
    catch (e) { setError(e instanceof Error ? e.message : "无法用系统播放器打开"); }
  };

  const openDir = async () => {
    try { await openDownloadDir(current.filePath); }
    catch (e) { setError(e instanceof Error ? e.message : "无法打开目录"); }
  };

  const remotePlaylist = remoteDetail?.playlists?.[0];
  const episodesPanel = remotePlaylist?.episodes?.length ? (
    <div className="hpp-episodes">
      {remotePlaylist.episodes.map((ep) => {
        const local = downloadedMap.get(ep.id);
        const isCurrent = local ? local.filePath === current.filePath : false;
        const label = ep.label || ep.title || `第 ${ep.index} 集`;
        return (
          <button
            key={ep.id}
            type="button"
            disabled={!!ep.locked}
            className={`${isCurrent ? "selected " : ""}${local ? "is-downloaded" : "is-not-downloaded"}`.trim()}
            aria-pressed={isCurrent}
            title={local ? `${label}（已下载，本地秒开）` : `${label}（未下载，点击在线播放）`}
            onClick={() => {
              if (local) {
                const idx = list.findIndex((item) => item.filePath === local.filePath);
                if (idx >= 0) setCurrentIdx(idx);
              } else if (pluginId && mediaId) {
                app.replace({
                  kind: "media",
                  pluginId,
                  mediaId,
                  start: { playlistId: remotePlaylist.id, episodeId: ep.id, positionSec: 0 },
                });
              }
            }}
          >
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  ) : list.length > 1 ? (
    <div className="hpp-episodes">
      {list.map((ep, idx) => (
        <button
          key={ep.filePath}
          type="button"
          className={`${idx === currentIdx ? "selected " : ""}is-downloaded`.trim()}
          aria-pressed={idx === currentIdx}
          onClick={() => setCurrentIdx(idx)}
        >
          <span>{ep.label || `第 ${idx + 1} 集`}</span>
        </button>
      ))}
    </div>
  ) : undefined;

  const detailPanel = (
    <div className="local-panel-actions">
      <h2>{title}</h2>
      <p>{current.label}</p>
      {current.bytes ? <p>文件大小：{formatBytes(current.bytes)}</p> : null}
      <p className="local-panel-path">{current.filePath}</p>
      <div className="local-panel-buttons">
        <button type="button" onClick={() => void openDir()}><IFileText size={14} />打开所在目录</button>
        <button type="button" className="selected" onClick={() => void openExternal()}><IPlayF size={13} />用系统播放器打开</button>
      </div>
    </div>
  );

  const playbackPanel = (
    <div className="local-panel-actions">
      <p>当前为本地已下载文件播放，支持倍速、画中画、锁定与全屏。</p>
      <div className="local-panel-buttons">
        <button type="button" onClick={() => void openDir()}><IFileText size={14} />打开所在目录</button>
        <button type="button" className="selected" onClick={() => void openExternal()}><IPlayF size={13} />用系统播放器打开</button>
      </div>
    </div>
  );

  const totalCount = remotePlaylist?.episodes?.length || list.length;

  return (
    <div className="legacy-media-page hg-watching local-unified-player">
      <Feed
        mode="full"
        media={media}
        position={0}
        active
        error={error}
        onRetry={() => { setError(""); void openExternal(); }}
        title={title}
        author="本地播放"
        episodeLabel={current.label}
        episodeCount={totalCount > 1 ? totalCount : undefined}
        onBack={onBack}
        onPreviousEpisode={currentIdx > 0 ? () => setCurrentIdx((i) => Math.max(0, i - 1)) : undefined}
        onNextEpisode={currentIdx < list.length - 1 ? () => setCurrentIdx((i) => Math.min(list.length - 1, i + 1)) : undefined}
        onPosition={() => {}}
        onFailure={handleFailure}
        panels={{
          detail: detailPanel,
          episodes: episodesPanel,
          playback: playbackPanel,
        }}
      />
    </div>
  );
}
