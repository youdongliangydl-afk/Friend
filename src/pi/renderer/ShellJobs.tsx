import { useEffect, useState } from 'react';
import type { ShellJob, ShellJobOutput } from '../shared';
import './shell-jobs.css';

const stateLabel = {
  running: '进行中',
  completed: '已完成',
  stopped: '已终止',
  timeout: '已超时',
  failed: '失败',
};

function JobRow({ id, job }: { id: string; job: ShellJob }) {
  const [expanded, setExpanded] = useState(false);
  const [snapshot, setSnapshot] = useState<ShellJobOutput>();
  const [refresh, setRefresh] = useState(0);
  const [stopping, setStopping] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!expanded) return;
    let live = true;
    window.friendPi
      .readJob(id, job.jobId)
      .then((result) => {
        if (live) {
          setSnapshot(result);
          setError('');
        }
      })
      .catch((err) => {
        if (live) setError(String(err));
      });
    return () => {
      live = false;
    };
  }, [id, job.jobId, job.status, expanded, refresh]);
  async function stop() {
    setStopping(true);
    setError('');
    try {
      await window.friendPi.stopJob(id, job.jobId);
    } catch (err) {
      setError(String(err));
    } finally {
      setStopping(false);
    }
  }
  return (
    <div className="pwb-job">
      <div className="pwb-job-controls">
        <span data-status={job.status}>{stateLabel[job.status]}</span>
        <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起输出' : '查看输出'}
        </button>
        {job.status === 'running' && (
          <>
            {expanded && <button onClick={() => setRefresh(refresh + 1)}>刷新</button>}
            {!confirm ? <button className="pwb-job-stop" onClick={() => setConfirm(true)}>终止</button> :
              <>
                <button disabled={stopping} onClick={() => setConfirm(false)}>取消</button>
                <button className="pwb-job-stop" disabled={stopping} onClick={() => void stop()}>
                  {stopping ? '终止中' : '确认终止'}
                </button>
              </>}
          </>
        )}
      </div>
      <code title={job.command}>{job.command}</code>
      {expanded && (
        <>
          <small title={job.jobId}>
            {job.jobId.slice(0, 8)} · {job.cwd}
            {job.exitCode != null && ` · 退出码 ${job.exitCode}`}
            {job.signal && ` · ${job.signal}`}
          </small>
          <pre>{snapshot ? snapshot.output || '暂无输出' : '读取中…'}</pre>
          {snapshot?.truncated && <small>输出已截断，仅显示开头部分。</small>}
        </>
      )}
      {error && <div role="alert">{error}</div>}
    </div>
  );
}

export function ShellJobs({ id, openActivity }: { id: string; openActivity?: () => void }) {
  const [jobs, setJobs] = useState<ShellJob[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    let revision = 0;
    const load = () => {
      const current = ++revision;
      window.friendPi
        .listJobs(id)
        .then((rows) => {
          if (current !== revision) return;
          setJobs(rows);
          setError('');
        })
        .catch((err) => {
          if (current !== revision) return;
          setJobs([]);
          setError(String(err));
        });
    };
    const unsubscribe = window.friendPi.jobsChanged((changed) => {
      if (changed === id) load();
    });
    load();
    return () => {
      revision++;
      unsubscribe();
    };
  }, [id]);
  if (error) return <div role="alert">{error}</div>;
  if (!jobs.length) return null;
  const running = jobs.filter((job) => job.status === 'running').length;
  return (
    <section className="pwb-jobs" aria-label="后台命令">
      <div className="pwb-section-title">
        <span>后台命令 · {running} 进行中</span>
        {openActivity && <button onClick={openActivity}>查看全部 {jobs.length} 条</button>}
      </div>
      {!openActivity && jobs.map((job) => <JobRow key={job.jobId} id={id} job={job} />)}
    </section>
  );
}
