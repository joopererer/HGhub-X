import { useEffect, useMemo, useState } from "react";
import { isMobile } from "../environment";
import {
  cancelDownload,
  formatBytes,
  formatSpeed,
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
  type DownloadStatus,
  type DownloadTask,
} from "../downloadStore";
import { IBack, IClose, IDownload, IFileText, IPauseF, IPlayF, ITrash } from "../icons";

type DlTab = "active" | "done";

const STATUS_LABEL: Record<DownloadStatus, string> = {
  queued: "排队中",
  downloading: "下载中",
  paused: "已暂停",
  merging: "合并中",
  done: "已完成",
  error: "失败",
  canceled: "已取消",
};

function TaskThumb({ cover, title }: { cover?: string; title: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => { setBroken(false); }, [cover]);
  const show = !!cover && !broken;
  return (
    <div className="dl-task-thumb">
      {show ? (
        <img src={cover} alt="" loading="lazy" onError={() => setBroken(true)} />
      ) : (
        <span>{[...title].slice(0, 1).join("") || "剧"}</span>
      )}
    </div>
  );
}

export default function Downloads({ onBack, onPlayLocal }: {
  onBack: () => void;
  onPlayLocal: (title: string, episodeLabel: string, filePath: string) => void;
}) {
  const tasks = useDownloadTasks();
  const [tab, setTab] = useState<DlTab>("active");
  const [error, setError] = useState("");
  const [removeTarget, setRemoveTarget] = useState<DownloadTask | null>(null);
  const [deleteFiles, setDeleteFiles] = useState(false);

  useEffect(() => { void refreshDownloads(); }, []);

  const activeTasks = useMemo(
    () => tasks.filter((t) => t.status !== "done"),
    [tasks],
  );
  const doneTasks = useMemo(
    () => tasks.filter((t) => t.status === "done"),
    [tasks],
  );

  const visible = tab === "active" ? activeTasks : doneTasks;
  const hasRunning = activeTasks.some((t) => t.status === "queued" || t.status === "downloading" || t.status === "merging");
  const hasPausedOrError = activeTasks.some((t) => t.status === "paused" || t.status === "error");

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try { await fn(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const confirmRemove = async () => {
    if (!removeTarget) return;
    const id = removeTarget.id;
    const del = deleteFiles;
    setRemoveTarget(null);
    setDeleteFiles(false);
    await run(() => removeDownload(id, del));
  };

  return (
    <div className={`hpp-page refined-page downloads-page${isMobile ? " refined-mobile" : ""}`}>
      <header className="dl-page-header">
        <div className="dl-header-left">
          <button type="button" onClick={onBack} aria-label="返回"><IBack size={20} /></button>
          <h1>下载中心</h1>
        </div>
        <div className="dl-header-tools">
          {tab === "active" && hasRunning && (
            <button type="button" onClick={() => void run(pauseAllDownloads)}>
              <IPauseF size={13} />全部暂停
            </button>
          )}
          {tab === "active" && hasPausedOrError && (
            <button type="button" onClick={() => void run(resumeAllDownloads)}>
              <IPlayF size={13} />全部继续
            </button>
          )}
          <button type="button" onClick={() => void run(() => openDownloadDir(""))}>
            <IFileText size={14} />打开下载目录
          </button>
        </div>
      </header>

      <div className="dl-tabs-bar" role="tablist" aria-label="下载列表筛选">
        <button type="button" role="tab" aria-selected={tab === "active"} aria-pressed={tab === "active"} onClick={() => setTab("active")}>
          正在下载 <span className="dl-tab-count">{activeTasks.length}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === "done"} aria-pressed={tab === "done"} onClick={() => setTab("done")}>
          已完成 <span className="dl-tab-count">{doneTasks.length}</span>
        </button>
      </div>

      <div className="hpp-scroll">
        <div className="hpp-content dl-content">
          {error && <p role="alert" className="hpp-error">{error}</p>}
          {!visible.length ? (
            <div className="hpp-empty">
              <IDownload size={34} />
              <h2>{tab === "active" ? "暂无进行中的下载任务" : "暂无已完成的下载"}</h2>
              <p>{tab === "active" ? "在视频详情页或卡片悬停菜单点击下载即可加入队列。" : "下载完成后的视频将显示在这里。"}</p>
            </div>
          ) : (
            <div className="dl-task-list">
              {visible.map((task) => {
                const pct = taskProgress(task);
                const bytes = taskBytes(task);
                const doneEpCount = task.episodes.filter((e) => e.status === "done").length;
                const speedText = task.status === "downloading" ? formatSpeed(task.speed) : "";
                const firstPlayable = task.episodes.find((e) => e.status === "done" && e.file_path);

                return (
                  <article key={task.id} className="dl-task-card">
                    <TaskThumb cover={task.cover} title={task.title} />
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

                      {tab === "active" && (
                        <div className="dl-progress-wrap">
                          <div className="dl-progress-track">
                            <div className={`dl-progress-fill is-${task.status}`} style={{ width: `${pct}%` }} />
                          </div>
                          <span className="dl-progress-pct">{pct}%</span>
                        </div>
                      )}

                      {task.error && <p className="dl-task-error">{task.error}</p>}

                      <div className="dl-task-actions">
                        {tab === "active" ? (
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
                                onClick={() => onPlayLocal(task.title, firstPlayable.label, firstPlayable.file_path)}
                              >
                                <IPlayF size={12} />本地播放
                              </button>
                            )}
                            <button type="button" onClick={() => void run(() => openDownloadDir(firstPlayable?.file_path || task.folder))}>
                              <IFileText size={13} />打开所在目录
                            </button>
                            <button type="button" className="danger" onClick={() => { setDeleteFiles(false); setRemoveTarget(task); }}>
                              <ITrash size={13} />删除记录
                            </button>
                          </>
                        )}
                      </div>

                      {tab === "done" && task.episodes.length > 1 && (
                        <div className="dl-done-episodes">
                          {task.episodes.filter((e) => e.status === "done" && e.file_path).map((ep) => (
                            <button
                              key={ep.episode_id}
                              type="button"
                              onClick={() => onPlayLocal(task.title, ep.label, ep.file_path)}
                            >
                              <IPlayF size={10} />{ep.label || `第 ${ep.index} 集`}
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
