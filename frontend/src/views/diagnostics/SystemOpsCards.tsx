import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Database, HardDriveDownload, RefreshCw, Terminal } from 'lucide-react';
import { api } from '../../lib/api';
import { fmt, fmtBytes, when } from '../../lib/format';
import { FOLLOW_UP_LABELS } from '../../lib/refresh';
import type { SystemDiagnosticsResponse } from '../../lib/types';

const TARGET_LABELS: Record<string, string> = {
  all: '전체 갱신',
  local: '로컬 기록만',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  devin: 'Devin',
  'opencode-go': 'OpenCode Go',
};

const BACKUP_POLL_MS = 1500;
const BACKUP_WAIT_MAX_MS = 180000;

export function SystemOpsCards({
  sysInfo,
  onReloadSystem,
  onTriggerRefresh,
}: {
  sysInfo: SystemDiagnosticsResponse | null;
  onReloadSystem: () => void;
  onTriggerRefresh: (targets?: string[]) => Promise<void>;
}) {
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMsg, setBackupMsg] = useState('');
  const [selectedTarget, setSelectedTarget] = useState('all');
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const backupAbortRef = useRef<AbortController | null>(null);

  useEffect(() => () => backupAbortRef.current?.abort(), []);

  const handleManualBackup = async () => {
    backupAbortRef.current?.abort();
    const ac = new AbortController();
    backupAbortRef.current = ac;
    setBackupBusy(true);
    setBackupMsg('');
    try {
      const res = await api<{
        ok: boolean;
        accepted?: boolean;
        request_id?: number;
        backup?: { file?: string; size?: number };
      }>('/api/diagnostics/backup', {}, { method: 'POST', signal: ac.signal });
      if (ac.signal.aborted) return;
      if (res.accepted && res.request_id) {
        const reqId = res.request_id;
        setBackupMsg(`백업 요청 #${reqId} 접수 · 수집기에서 실행 중…`);
        const deadline = Date.now() + BACKUP_WAIT_MAX_MS;
        while (!ac.signal.aborted && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, BACKUP_POLL_MS));
          if (ac.signal.aborted) return;
          const status = await api<SystemDiagnosticsResponse>('/api/diagnostics/system', undefined, {
            signal: ac.signal,
          });
          if (ac.signal.aborted) return;
          if ((status.backups.completed_id ?? 0) >= reqId) {
            const latest = status.backups.latest;
            setBackupMsg(
              latest?.ok
                ? `백업 완료: ${latest.file || ''} (${fmtBytes(latest.size)})`
                : `백업 실패${latest?.error ? `: ${latest.error}` : ''}`
            );
            onReloadSystem();
            return;
          }
        }
        if (!ac.signal.aborted) {
          setBackupMsg(`백업 요청 #${reqId}이 수집기에서 계속 진행 중입니다. 잠시 후 새로고침하세요.`);
          onReloadSystem();
        }
        return;
      }
      setBackupMsg(
        res.ok
          ? `백업 완료: ${res.backup?.file || ''} (${fmtBytes(res.backup?.size)})`
          : '백업 실패'
      );
      onReloadSystem();
    } catch (e) {
      if (!ac.signal.aborted) setBackupMsg(String((e as Error)?.message || e));
    } finally {
      if (!ac.signal.aborted) setBackupBusy(false);
    }
  };

  const handleSelectiveRefresh = async () => {
    setRefreshBusy(true);
    try {
      await onTriggerRefresh(selectedTarget === 'all' ? undefined : [selectedTarget]);
      onReloadSystem();
    } finally {
      setRefreshBusy(false);
    }
  };

  const copyRepairCmd = async () => {
    if (!sysInfo?.hooks?.repair_command) return;
    try {
      await navigator.clipboard.writeText(sysInfo.hooks.repair_command);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // ignore
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
      <article className="card p-4 space-y-2.5">
        <div className="flex items-center gap-2 text-[13px] font-semibold">
          <Database className="h-4 w-4 text-[var(--accent)]" />
          데이터베이스 상태
        </div>
        {sysInfo ? (
          <>
            <div className="grid grid-cols-2 gap-2 text-[12px]">
              <div className="card-subtle p-2.5">
                <div className="text-[11px] text-[var(--muted)]">DB 크기</div>
                <div className="font-semibold tabular">{fmtBytes(sysInfo.database.bytes)}</div>
              </div>
              <div className="card-subtle p-2.5">
                <div className="text-[11px] text-[var(--muted)]">WAL 크기</div>
                <div className="font-semibold tabular">{fmtBytes(sysInfo.database.wal_bytes)}</div>
              </div>
            </div>
            <p className="text-[11px] text-[var(--muted)] tabular">
              스키마 v{sysInfo.database.schema_version} · 이벤트 {fmt(sysInfo.database.table_counts.events)}건 · 시간 집계{' '}
              {fmt(sysInfo.database.table_counts.usage_hourly)}행
            </p>
          </>
        ) : (
          <p className="text-[12px] text-[var(--muted)]">불러오는 중…</p>
        )}
      </article>

      <article className="card p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13px] font-semibold">
            <HardDriveDownload className="h-4 w-4 text-[var(--accent)]" />
            온라인 백업
          </div>
          <button
            id="btn-manual-backup"
            type="button"
            disabled={backupBusy}
            onClick={handleManualBackup}
            className="btn btn-primary h-7 px-2.5 text-[11px]"
          >
            {backupBusy ? '백업 중…' : '지금 백업'}
          </button>
        </div>
        {sysInfo && (
          <div className="text-[12px] text-[var(--text-secondary)] space-y-1">
            <p>
              보관 <strong className="text-[var(--text)] tabular">{sysInfo.backups.count}개</strong> ({fmtBytes(sysInfo.backups.total_bytes)})
            </p>
            <p className="text-[11px] text-[var(--muted)]">
              최근: {sysInfo.backups.latest?.ts ? when(sysInfo.backups.latest.ts) : '기록 없음'}{' '}
              {sysInfo.backups.latest?.file ? `· ${sysInfo.backups.latest.file}` : ''}
            </p>
            {sysInfo.backups.files.length > 0 && (
              <details className="pt-1">
                <summary className="cursor-pointer text-[11px] text-[var(--muted)] hover:text-[var(--text)]">
                  백업 파일 목록 ({sysInfo.backups.files.length})
                </summary>
                <ul className="mt-1.5 space-y-1 text-[11px] mono text-[var(--text-secondary)]">
                  {sysInfo.backups.files.slice(0, 7).map((f) => (
                    <li key={f.name} className="flex justify-between gap-2">
                      <span className="truncate">{f.name}</span>
                      <span className="shrink-0">{fmtBytes(f.bytes)}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        {backupMsg && <p className="text-[11px] text-[var(--accent)]">{backupMsg}</p>}
      </article>

      <article className="card p-4 space-y-3">
        <div className="flex items-center gap-2 text-[13px] font-semibold">
          <RefreshCw className="h-4 w-4 text-[var(--accent)]" />
          선택적 수집 갱신 · 훅 점검
        </div>
        <div className="flex items-center gap-2">
          <select
            id="selective-refresh-target"
            aria-label="갱신 대상 선택"
            value={selectedTarget}
            onChange={(e) => setSelectedTarget(e.target.value)}
            className="select h-8 flex-1 text-[12px]"
          >
            {(sysInfo?.available_targets || Object.keys(TARGET_LABELS)).map((t) => (
              <option key={t} value={t}>
                {TARGET_LABELS[t] || t}
              </option>
            ))}
          </select>
          <button
            id="btn-selective-refresh"
            type="button"
            disabled={refreshBusy}
            onClick={handleSelectiveRefresh}
            className="btn h-8 px-3 text-[12px]"
          >
            {refreshBusy ? '요청 중…' : '실행'}
          </button>
        </div>
        {sysInfo?.refresh && sysInfo.refresh.request_id > sysInfo.refresh.completed_id && (
          <p role="status" className="text-[12px] text-[var(--muted)]">
            갱신 #{sysInfo.refresh.request_id} · 기본 처리 대기
          </p>
        )}
        {sysInfo?.refresh?.follow_up && (
          <p role="status" className="text-[12px] text-[var(--text-secondary)]">
            갱신 #{sysInfo.refresh.follow_up.request_id} · {FOLLOW_UP_LABELS[sysInfo.refresh.follow_up.status]} ·{' '}
            {when(sysInfo.refresh.follow_up.finished ?? sysInfo.refresh.follow_up.started)}
          </p>
        )}
        {sysInfo?.hooks && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[11px]">
            <span className="inline-flex items-center gap-1.5 truncate">
              <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
              <code className="mono">{sysInfo.hooks.repair_command}</code>
            </span>
            <button
              type="button"
              onClick={copyRepairCmd}
              className="btn btn-ghost h-6 px-1.5 text-[11px]"
              title="훅 재설치 명령 복사"
            >
              {copiedCmd ? <Check className="h-3 w-3 text-[var(--ok)]" /> : <Copy className="h-3 w-3" />}
              {copiedCmd ? '복사됨' : '복사'}
            </button>
          </div>
        )}
      </article>
    </div>
  );
}
