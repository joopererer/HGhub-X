import { useEffect, useMemo, useRef, useState } from "react";
import { enqueueDownload, useDownloadTasks, type EnqueueEpisodeInput } from "../downloadStore";
import { useHost } from "./HostContext";
import { pluginCommand, pluginError } from "./client";
import type { MediaDetail } from "./protocol";
import { ICheck, IClose, IDownload } from "../icons";

export interface DownloadPickerTarget {
  pluginId: string;
  mediaId: string;
  title: string;
  cover?: string;
  sourceName?: string;
  detail?: MediaDetail | null;
  activePlaylistId?: string;
  defaultSelectedEpisodeId?: string;
  streamIndex?: number;
  resolverId?: string | null;
}

export default function DownloadPickerDialog({ target, onClose, onEnqueued }: {
  target: DownloadPickerTarget;
  onClose: () => void;
  onEnqueued?: (taskId: number, count: number) => void;
}) {
  const host = useHost();
  const tasks = useDownloadTasks();
  const ref = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<MediaDetail | null>(target.detail ?? null);
  const [playlistId, setPlaylistId] = useState(target.activePlaylistId ?? target.detail?.playlists?.[0]?.id ?? "");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(!target.detail);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [doneMsg, setDoneMsg] = useState("");
  const preselectedRef = useRef(false);

  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, []);

  useEffect(() => {
    if (target.detail) {
      setDetail(target.detail);
      setPlaylistId(target.activePlaylistId ?? target.detail.playlists?.[0]?.id ?? "");
      setLoading(false);
      return;
    }
    let live = true;
    const requestId = crypto.randomUUID();
    setLoading(true);
    setError("");
    void pluginCommand<MediaDetail>("call", {
      id: target.pluginId,
      method: "media.getDetail",
      args: { id: target.mediaId },
      requestId,
    }).then((res) => {
      if (!live) return;
      setDetail(res);
      setPlaylistId(target.activePlaylistId ?? res.playlists?.[0]?.id ?? "");
    }).catch((e) => {
      if (live) setError(pluginError(e));
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => {
      live = false;
      void pluginCommand("cancel", { requestId }).catch(() => {});
    };
  }, [target.pluginId, target.mediaId, target.detail, target.activePlaylistId]);

  const activePlaylist = useMemo(() => {
    if (!detail?.playlists?.length) return undefined;
    return detail.playlists.find((p) => p.id === playlistId) ?? detail.playlists[0];
  }, [detail, playlistId]);

  const episodes = activePlaylist?.episodes ?? [];

  const existingStatus = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of tasks) {
      if (t.plugin_id === target.pluginId && t.media_id === target.mediaId && t.status !== "canceled") {
        for (const ep of t.episodes) map.set(ep.episode_id, ep.status);
      }
    }
    return map;
  }, [tasks, target.pluginId, target.mediaId]);

  useEffect(() => {
    if (preselectedRef.current || !target.defaultSelectedEpisodeId || !episodes.length) return;
    const ep = episodes.find((e) => e.id === target.defaultSelectedEpisodeId);
    if (ep && !ep.locked && existingStatus.get(ep.id) !== "done") {
      setSelected(new Set([ep.id]));
    }
    preselectedRef.current = true;
  }, [target.defaultSelectedEpisodeId, episodes, existingStatus]);

  const toggleEp = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllAvailable = () => {
    const next = new Set<string>();
    for (const ep of episodes) {
      if (!ep.locked && existingStatus.get(ep.id) !== "done") next.add(ep.id);
    }
    setSelected(next);
  };

  const invertSelection = () => {
    const next = new Set<string>();
    for (const ep of episodes) {
      if (ep.locked || existingStatus.get(ep.id) === "done") continue;
      if (!selected.has(ep.id)) next.add(ep.id);
    }
    setSelected(next);
  };

  const submit = async () => {
    if (!selected.size || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const chosen: EnqueueEpisodeInput[] = episodes
        .filter((ep) => selected.has(ep.id))
        .map((ep) => ({
          episode_id: ep.id,
          playlist_id: activePlaylist?.id ?? null,
          label: ep.label || ep.title || `第 ${ep.index} 集`,
          index: ep.index,
        }));
      const sourceName =
        target.sourceName ||
        host.sources.find((p) => p.meta.id === target.pluginId)?.meta.name ||
        target.pluginId;
      const taskId = await enqueueDownload({
        plugin_id: target.pluginId,
        source_name: sourceName,
        media_id: target.mediaId,
        title: detail?.title || target.title,
        cover: target.cover || "",
        episodes: chosen,
        stream_index: target.streamIndex ?? 0,
        resolver_id: target.resolverId ?? null,
      });
      setDoneMsg(`已加入下载队列（${chosen.length} 集）`);
      onEnqueued?.(taskId, chosen.length);
      window.setTimeout(onClose, 450);
    } catch (e) {
      setError(pluginError(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={ref}
      className="dl-picker-dialog"
      aria-labelledby="dl-picker-title"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="dl-picker-frame">
        <header className="dl-picker-header">
          <div className="min-w-0">
            <h2 id="dl-picker-title">下载选集</h2>
            <p>{detail?.title || target.title}</p>
          </div>
          <button type="button" aria-label="关闭" onClick={onClose}><IClose size={20} /></button>
        </header>

        <div className="dl-picker-body">
          {error && <p role="alert" className="hpp-error">{error}</p>}
          {doneMsg && <p role="status" className="dl-picker-success"><ICheck size={14} />{doneMsg}</p>}
          {loading ? (
            <div className="dl-picker-loading">正在读取剧集列表…</div>
          ) : !episodes.length ? (
            <div className="dl-picker-loading">暂无可下载剧集</div>
          ) : (
            <>
              {(detail?.playlists?.length ?? 0) > 1 && (
                <div className="dl-picker-playlists" aria-label="选择线路">
                  {detail!.playlists.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      aria-pressed={activePlaylist?.id === p.id}
                      onClick={() => { setPlaylistId(p.id); setSelected(new Set()); }}
                    >
                      {p.label || p.id}
                    </button>
                  ))}
                </div>
              )}
              <div className="dl-picker-toolbar">
                <span>已选 {selected.size} / {episodes.length} 集</span>
                <div>
                  <button type="button" onClick={selectAllAvailable}>全选</button>
                  <button type="button" onClick={invertSelection}>反选</button>
                  <button type="button" onClick={() => setSelected(new Set())}>清空</button>
                </div>
              </div>
              <div className="dl-picker-grid">
                {episodes.map((ep) => {
                  const st = existingStatus.get(ep.id);
                  const isDone = st === "done";
                  const inQueue = st === "queued" || st === "downloading" || st === "merging" || st === "paused";
                  const isSel = selected.has(ep.id);
                  return (
                    <button
                      key={ep.id}
                      type="button"
                      disabled={!!ep.locked || isDone}
                      aria-pressed={isSel}
                      className={`dl-ep-chip ${isSel ? "is-selected" : ""} ${isDone ? "is-done" : ""}`}
                      onClick={() => toggleEp(ep.id)}
                    >
                      <span>{ep.label || ep.title || `第 ${ep.index} 集`}</span>
                      {isDone && <small>已下载</small>}
                      {!isDone && inQueue && <small>队列中</small>}
                      {ep.locked && <small>不可用</small>}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>

        <footer className="dl-picker-footer">
          <button type="button" onClick={onClose}>取消</button>
          <button type="button" className="primary" disabled={!selected.size || submitting} onClick={() => void submit()}>
            <IDownload size={15} />
            {submitting ? "加入中…" : `开始下载 (${selected.size})`}
          </button>
        </footer>
      </div>
    </dialog>
  );
}
