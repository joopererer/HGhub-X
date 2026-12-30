import { useEffect, useMemo, useState } from "react";
import { isMobile } from "../environment";
import {
  cancelDownload,
  formatBytes,
  formatSpeed,
  getDownloadDiskInfo,
  openDownloadDir,
  pauseAllDownloads,
  pauseDownload,
  refreshDownloads,
  removeDownload,
  resumeAllDownloads,
  resumeDownload,
  taskBytes,
  taskProgress,
  useDownloadTasks,
  type DiskInfo,
  type DownloadStatus,
  type DownloadTask,
} from "../downloadStore";
import { IBack, IClose, IDownload, IFileText, IPauseF, IPlayF, ITrash } from "../icons";
import { useAssetUrls } from "../plugins/MediaCards";

type DlTab = "all" | "active" | "done";
type SortKey = "recent" | "name" | "size";

const STATUS_LABEL: Record<DownloadStatus, string> = {
  queued: "排队中",
  downloading: "下载中",
  paused: "已暂停",
  merging: "合并中",
  done: "已完成",
  error: "失败",
  canceled: "已取消",
};

function TaskThumb({ task }: { task: DownloadTask }) {
  const [broken, setBroken] = useState(false);
  const assets = useMemo(
    () => (task.cover_ref ? [task.cover_ref] : []),
    [task.cover_ref],
  );
  const urls = useAssetUrls(task.plugin_id, assets);
  const src = urls[0] || task.cover;
  useEffect(() => { setBroken(false); }, [src]);
  const show = !!src && !broken;
  return (
    <div className="dl-task-thumb">
      {show ? (
        <img src={src} alt="" loading="lazy" onError={() => setBroken(true)} />
      ) : (
        <span>{[...task.title].slice(0, 1).join("") || "剧"}</span>
      )}
    </div>
  );
}

export default function Downloads({ onBack, onPlayLocal }: {
  onBack: () => void;
  onPlayLocal: (title: string, episodeLabel: string, filePath: string, bytes?: number, episodes?: { episodeId?: string; label: string; filePath: string; bytes?: number }[], pluginId?: string, mediaId?: string) => void;
}) {
  const tasks = useDownloadTasks();
  const [tab, setTab] = useState<DlTab>("all");
  const [sortKey, setSortKey] = useState<SortKey>("recent");
  const [sortAsc, setSortAsc] = useState(false);
  const [diskInfo, setDiskInfo] = useState<DiskInfo | null>(null);
  const [error, setError] = useState("");
  const [removeTarget, setRemoveTarget] = useState<DownloadTask | null>(null);
  const [deleteFiles, setDeleteFiles] = useState(false);

  const loadDisk = () => {
    void getDownloadDiskInfo().then(setDiskInfo).catch(() => {});
  };

  useEffect(() => {
    void refreshDownloads();
    loadDisk();
  }, []);

  const activeTasks = useMemo(() => tasks.filter((t) => t.status !== "done"), [tasks]);
  const doneTasks = useMemo(() => tasks.filter((t) => t.status === "done"), [tasks]);

  useEffect(() => {
    loadDisk();
  }, [doneTasks.length]);

  const visible = useMemo(() => {
    const base = tab === "all" ? tasks : tab === "active" ? activeTasks : doneTasks;
    const list = [...base];
    list.sort((a, b) => {
      let cmp = 0;
      if (sortKey === "recent") cmp = (a.updated_at || a.created_at) - (b.updated_at || b.created_at);
      else if (sortKey === "name") cmp = a.title.localeCompare(b.title, "zh-Hans-CN");
      else cmp = taskBytes(a) - taskBytes(b);
      return sortAsc ? cmp : -cmp;
    });
    return list;
  }, [tab, tasks, activeTasks, doneTasks, sortKey, sortAsc]);

  const hasRunning = activeTasks.some((t) => t.status === "queued" || t.status === "downloading" || t.status === "merging");
  const hasPausedOrError = activeTasks.some((t) => t.status === "paused" || t.status === "error");

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      await fn();
      loadDisk();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const confirmRemove = async () => {
    if (!removeTarget) return;
    const id = removeTarget.id;
    const del = deleteFiles;
    setRemoveTarget(null);
    setDeleteFiles(false);
    await run(() => removeDownload(id, del));
  };

  const usedPct = diskInfo && diskInfo.total_bytes > 0
    ? Math.min(100, Math.round(((diskInfo.total_bytes - diskInfo.free_bytes) / diskInfo.total_bytes) * 100))
    : 0;

  return (
    <div className={`hpp-page refined-page downloads-page${isMobile ? " refined-mobile" : ""}`}>
      <header className="dl-page-header">
        <div className="dl-header-left">
          <button type="button" onClick={onBack} aria-label="返回"><IBack size={20} /></button>
          <h1>下载中心</h1>
        </div>
        <div className="dl-header-tools">
          {hasRunning && (
            <button type="button" onClick={() => void run(pauseAllDownloads)}>
              <IPauseF size={13} />全部暂停
            </button>
          )}
          {hasPausedOrError && (
            <button type="button" onClick={() => void run(resumeAllDownloads)}>
              <IPlayF size={13} />全部继续
            </button>
          )}
          <button type="button" onClick={() => void run(() => openDownloadDir(""))}>
            <IFileText size={14} />打开下载目录
          </button>
        </div>
      </header>

      {diskInfo && (
        <div className="dl-disk-bar" aria-label="磁盘空间统计">
          <div className="dl-disk-stats">
            <span>已下载 <strong>{formatBytes(diskInfo.downloaded_bytes)}</strong></span>
            {diskInfo.free_bytes > 0 && (
              <span>可用空间 <strong>{formatBytes(diskInfo.free_bytes)}</strong></span>
            )}
            {diskInfo.total_bytes > 0 && (
              <span className="dl-disk-total">共 {formatBytes(diskInfo.total_bytes)}（已用 {usedPct}%）</span>
            )}
          </div>
          {diskInfo.total_bytes > 0 && (
            <div className="dl-disk-meter" aria-hidden="true">
              <div style={{ width: `${usedPct}%` }} />
            </div>
          )}
        </div>
      )}

      <div className="dl-tabs-bar">
        <div className="dl-tabs-group" role="tablist" aria-label="下载列表筛选">
          <button type="button" role="tab" aria-selected={tab === "all"} aria-pressed={tab === "all"} onClick={() => setTab("all")}>
            全部 <span className="dl-tab-count">{tasks.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === "active"} aria-pressed={tab === "active"} onClick={() => setTab("active")}>
            正在下载 <span className="dl-tab-count">{activeTasks.length}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === "done"} aria-pressed={tab === "done"} onClick={() => setTab("done")}>
            已完成 <span className="dl-tab-count">{doneTasks.length}</span>
          </button>
        </div>
        <div className="dl-sort-bar" aria-label="列表排序">
          <select
            aria-label="排序字段"
            value={sortKey}
            onChange={(e) => {
              const next = e.target.value as SortKey;
              setSortKey(next);
              setSortAsc(next === "name");
            }}
          >
            <option value="recent">按最近</option>
            <option value="name">按名称</option>
            <option value="size">按大小</option>
          </select>
          <button
            type="button"
            aria-label={sortAsc ? "切换为降序" : "切换为升序"}
            title={sortAsc ? "当前升序，点击切换降序" : "当前降序，点击切换升序"}
            onClick={() => setSortAsc((v) => !v)}
          >
            {sortAsc ? "↑" : "↓"}
          </button>
        </div>
      </div>

      <div className="hpp-scroll">
        <div className="hpp-content dl-content">
          {error && <p role="alert" className="hpp-error">{error}</p>}
          {!visible.length ? (
            <div className="hpp-empty">
              <IDownload size={34} />
              <h2>{tab === "active" ? "暂无进行中的下载任务" : tab === "done" ? "暂无已完成的下载" : "暂无下载任务"}</h2>
              <p>在视频详情页、播放页或卡片悬停菜单点击下载即可加入队列。</p>
            </div>
          ) : (
            <div className="dl-task-list">
              {visible.map((task) => {
                const isDone = task.status === "done";
                const pct = taskProgress(task);
                const bytes = taskBytes(task);
                const doneEpCount = task.episodes.filter((e) => e.status === "done").length;
                const speedText = task.status === "downloading" ? formatSpeed(task.speed) : "";
                const doneEps = task.episodes
                  .filter((e) => e.status === "done" && e.file_path)
                  .map((e) => ({ episodeId: e.episode_id, label: e.label || `第 ${e.index} 集`, filePath: e.file_path, bytes: e.bytes }));
                const firstPlayable = doneEps[0];

                return (
                  <article key={task.id} className="dl-task-card">
                    <TaskThumb task={task} />
                    <div className="dl-task-main">
                      <div className="dl-task-title-row">
                        <strong className="clamp-1">{task.title}</strong>
                        <span className={`dl-status-badge is-${task.status}`}>{STATUS_LABEL[task.status]}</span>
                      </div>
                      <div className="dl-task-meta">
                        <span>{task.source_name || task.plugin_id}</span>
                        <span>·</span>
                        <span>{doneEpCount}/{task.episodes.length} 集</span>
                        {bytes > 0 && (
                          <>
                            <span>·</span>
                            <span>{formatBytes(bytes)}</span>
                          </>
                        )}
                        {speedText && (
                          <>
                            <span>·</span>
                            <span className="dl-speed">{speedText}</span>
                          </>
                        )}
                      </div>

                      {!isDone && (
                        <div className="dl-progress-wrap">
                          <div className="dl-progress-track">
                            <div className={`dl-progress-fill is-${task.status}`} style={{ width: `${pct}%` }} />
                          </div>
                          <span className="dl-progress-pct">{pct}%</span>
                        </div>
                      )}

                      {task.error && <p className="dl-task-error">{task.error}</p>}

                      <div className="dl-task-actions">
                        {!isDone ? (
                          <>
                            {(task.status === "downloading" || task.status === "queued" || task.status === "merging") && (
                              <button type="button" onClick={() => void run(() => pauseDownload(task.id))}>
                                <IPauseF size={12} />暂停
                              </button>
                            )}
                            {(task.status === "paused" || task.status === "error" || task.status === "canceled") && (
                              <button type="button" className="primary" onClick={() => void run(() => resumeDownload(task.id))}>
                                <IPlayF size={12} />继续
                              </button>
                            )}
                            <button type="button" onClick={() => void run(() => cancelDownload(task.id))}>
                              <IClose size={13} />取消
                            </button>
                            <button type="button" onClick={() => void run(() => openDownloadDir(task.folder))}>
                              <IFileText size={13} />打开目录
                            </button>
                            <button type="button" className="danger" onClick={() => { setDeleteFiles(false); setRemoveTarget(task); }}>
                              <ITrash size={13} />删除
                            </button>
                          </>
                        ) : (
                          <>
                            {firstPlayable && (
                              <button
                                type="button"
                                className="primary"
                                onClick={() => onPlayLocal(task.title, firstPlayable.label, firstPlayable.filePath, firstPlayable.bytes, doneEps, task.plugin_id, task.media_id)}
                              >
                                <IPlayF size={12} />本地播放
                              </button>
                            )}
                            <button type="button" onClick={() => void run(() => openDownloadDir(firstPlayable?.filePath || task.folder))}>
                              <IFileText size={13} />打开所在目录
                            </button>
                            <button type="button" className="danger" onClick={() => { setDeleteFiles(false); setRemoveTarget(task); }}>
                              <ITrash size={13} />删除记录
                            </button>
                          </>
                        )}
                      </div>

                      {isDone && doneEps.length > 1 && (
                        <div className="dl-done-episodes">
                          {doneEps.map((ep) => (
                            <button
                              key={ep.filePath}
                              type="button"
                              onClick={() => onPlayLocal(task.title, ep.label, ep.filePath, ep.bytes, doneEps, task.plugin_id, task.media_id)}
                            >
                              <IPlayF size={10} />{ep.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {removeTarget && (
        <div className="dl-confirm-backdrop" onClick={() => setRemoveTarget(null)}>
          <div className="dl-confirm-dialog" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h3>删除下载记录</h3>
            <p>确认删除「{removeTarget.title}」的下载记录？</p>
            <label className="hpp-check dl-confirm-check">
              <input type="checkbox" checked={deleteFiles} onChange={(e) => setDeleteFiles(e.target.checked)} />
              同时删除本地文件
            </label>
            <div className="dl-confirm-actions">
              <button type="button" onClick={() => setRemoveTarget(null)}>取消</button>
              <button type="button" className="primary" onClick={() => void confirmRemove()}>确认删除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
