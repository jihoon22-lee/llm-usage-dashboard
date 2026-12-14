import { useCallback, useEffect, useState } from 'react';
import { Activity, Bell, Check, Copy, Database, HardDriveDownload, RefreshCw, Terminal } from 'lucide-react';
import { api } from '../lib/api';
import {
  fmt,
  fmtBytes,
  serviceFull,
  NOTIFY_LOG_STATUS_LABELS,
  sourceGroup,
  sourceName,
  sourceProblems,
  STATUSES,
  when,
} from '../lib/format';
import {
  componentText,
  payloadNow,
  PROVIDER_STATE_BADGES,
  PROVIDER_STATE_LABELS,
  providerFor,
  providerState,
  reportsProblem,
  sourceProviderRoute,
} from '../lib/providerStatus';
import type {
  NotifyLogEntry,
  ProviderStatusEntry,
  ProviderStatusPayload,
  SourceRow,
  SystemDiagnosticsResponse,
} from '../lib/types';

const STATUS_PAGE_ROUTES = ['claude-code', 'codex'];

/** One line per provider; details only when it is not plainly normal. */
function ProviderStatusBlock({ payload }: { payload: ProviderStatusPayload | null }) {
  const now = payloadNow(payload);
  const byRoute = new Map((payload?.providers || []).map((p) => [p.route, p]));
  const line = (route: string, entry: ProviderStatusEntry | undefined) => {
    const state = entry && payload ? providerState(entry, now, payload.stale_after) : 'unknown';
    const affected = (entry?.components || []).filter((c) => c.status && c.status !== 'operational');
    const missing = (entry?.components || []).filter((c) => !c.status);
    const details: string[] = [];
    if (state === 'unknown') {
      if (!payload) details.push('불러오지 못함');
      else if (entry?.error) details.push(entry.error);
      else if (entry?.last_success) details.push('15분 넘게 확인되지 않음');
      else details.push('아직 확인 기록 없음');
    } else {
      if (reportsProblem(state)) {
        details.push(...affected.map(componentText));
        if (!affected.length && entry?.description) details.push(entry.description);
        details.push(...(entry?.incidents || []).map((i) => i.name).filter((n): n is string => !!n));
      }
      details.push(...missing.map(componentText));
    }
    const checked = state === 'unknown' ? entry?.last_success : entry?.checked;
    return (
      <li key={route} data-provider={route} data-state={state} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-medium">{serviceFull(route)}</span>
        <span className={`badge ${PROVIDER_STATE_BADGES[state]}`}>{PROVIDER_STATE_LABELS[state]}</span>
        {checked ? <span className="tabular text-[11px] text-[var(--muted)]">{state === 'unknown' ? '마지막 수신 ' : '확인 '}{when(checked)}</span> : null}
        {details.length > 0 && <span className="text-[11px] text-[var(--text-secondary)]">{details.join(' · ')}</span>}
      </li>
    );
  };
  return (
    <section id="provider-status" className="card p-4 space-y-2">
      <div className="flex items-center gap-2 text-[14px] font-semibold">
        <Activity className="h-4 w-4 text-[var(--accent)]" />
        제공사 서비스 상태
      </div>
      {payload && !payload.enabled ? (
        <p className="text-[12px] text-[var(--muted)]">꺼져 있음 (provider_status: false)</p>
      ) : (
        <ul className="space-y-1.5 text-[12px]">{STATUS_PAGE_ROUTES.map((route) => line(route, byRoute.get(route)))}</ul>
      )}
    </section>
  );
}

/** A co-occurrence only: the failure itself is shown unchanged. */
function ProviderCoincidence({ name, payload }: { name: string; payload: ProviderStatusPayload | null }) {
  const route = sourceProviderRoute(name);
  const state = route ? providerFor(payload, route)?.state : undefined;
  if (!reportsProblem(state)) return null;
  return (
    <div className="provider-coincidence text-[11px] text-[var(--muted)]">
      {state === 'maintenance' ? '제공사가 같은 시각 점검을 공지 중' : '제공사가 같은 시각 장애를 공지 중'}
    </div>
  );
}

const TARGET_LABELS: Record<string, string> = {
  all: '전체 갱신',
  local: '로컬 기록만',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  devin: 'Devin',
  'opencode-go': 'OpenCode Go',
};

export function DiagnosticsView({
  sources,
  providerStatus = null,
  onTriggerRefresh,
}: {
  sources: SourceRow[];
  providerStatus?: ProviderStatusPayload | null;
  onTriggerRefresh: (targets?: string[]) => Promise<void>;
}) {
  const [sysInfo, setSysInfo] = useState<SystemDiagnosticsResponse | null>(null);
  const [sysError, setSysError] = useState('');
  const [notifyLog, setNotifyLog] = useState<NotifyLogEntry[]>([]);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupMsg, setBackupMsg] = useState('');
  const [selectedTarget, setSelectedTarget] = useState('all');
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const loadSystem = useCallback((signal?: AbortSignal) => {
    setSysError('');
    Promise.all([
      api<SystemDiagnosticsResponse>('/api/diagnostics/system', undefined, { signal }),
      api<{ log: NotifyLogEntry[] }>('/api/notify/log', undefined, { signal }),
    ])
      .then(([info, logRes]) => {
        if (signal?.aborted) return;
        setSysInfo(info);
        setNotifyLog(logRes.log || []);
      })
      .catch((e) => {
        if (!signal?.aborted) {
          setSysError(String((e as Error)?.message || e));
        }
      });
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    loadSystem(ac.signal);
    return () => ac.abort();
  }, [sources, loadSystem]);

  const handleManualBackup = async () => {
    setBackupBusy(true);
    setBackupMsg('');
    try {
      const res = await api<{ ok: boolean; backup?: { file?: string; size?: number } }>(
        '/api/diagnostics/backup',
        {},
        { method: 'POST' }
      );
      setBackupMsg(
        res.ok
          ? `백업 완료: ${res.backup?.file || ''} (${fmtBytes(res.backup?.size)})`
          : '백업 실패'
      );
      loadSystem();
    } catch (e) {
      setBackupMsg(String((e as Error)?.message || e));
    } finally {
      setBackupBusy(false);
    }
  };

  const handleSelectiveRefresh = async () => {
    setRefreshBusy(true);
    try {
      await onTriggerRefresh(selectedTarget === 'all' ? undefined : [selectedTarget]);
      loadSystem();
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

  const { action, retry } = sourceProblems(sources);
  const grouped = new Map<string, SourceRow[]>();
  for (const s of sources) {
    const g = sourceGroup(s.name);
    const list = grouped.get(g) || [];
    list.push(s);
    grouped.set(g, list);
  }

  return (
    <section id="view-status" data-view="status" className="space-y-6">
      {sysError && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--low)]/40 bg-[var(--low-soft)] px-4 py-2 text-[12px] text-[var(--low)]"
        >
          진단 정보를 불러오지 못했습니다: {sysError}
        </div>
      )}
      {/* Operational Controls Row */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* DB & Schema Health */}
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

        {/* Manual Online Backup */}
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

        {/* Selective Refresh + Hook Repair */}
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

      {/* Problem Summary Banner */}
      {(action.length > 0 || retry.length > 0) && (
        <div className="card border-[var(--low)]/40 bg-[var(--low-soft)] p-3.5 text-[13px]">
          <strong>확인 필요 항목 {action.length}건</strong>
          {retry.length > 0 ? ` · 일시 재시도 대기 ${retry.length}건` : ''}
          <ul className="mt-1.5 space-y-1 text-[12px]">
            {action.map((s) => (
              <li key={s.name}>
                <strong>{sourceName(s.name)}</strong>: {s.detail || STATUSES[s.status] || s.status}
                <ProviderCoincidence name={s.name} payload={providerStatus} />
              </li>
            ))}
          </ul>
        </div>
      )}

      <ProviderStatusBlock payload={providerStatus} />

      {/* External Notification Delivery Log (P1) */}
      <section className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[14px] font-semibold">
            <Bell className="h-4 w-4 text-[var(--accent)]" />
            외부 알림 발송 이력
          </div>
          <span className="text-[11px] text-[var(--muted)]">최근 {notifyLog.length}건</span>
        </div>
        {notifyLog.length === 0 ? (
          <p className="text-[12px] text-[var(--muted)]">기록된 외부 알림 발송 이력이 없습니다.</p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>시각</th>
                  <th>종류</th>
                  <th>제목</th>
                  <th>상태</th>
                  <th>상세</th>
                </tr>
              </thead>
              <tbody>
                {notifyLog.slice(0, 25).map((entry, idx) => {
                  const st = NOTIFY_LOG_STATUS_LABELS[entry.status] || {
                    label: entry.status,
                    cls: 'badge-neutral',
                  };
                  return (
                    <tr key={`${entry.ts}-${idx}`}>
                      <td className="tabular text-[var(--muted)] whitespace-nowrap">{when(entry.ts)}</td>
                      <td><span className="badge badge-neutral">{entry.kind}</span></td>
                      <td className="font-medium">{entry.title}</td>
                      <td><span className={`badge ${st.cls}`}>{st.label}</span></td>
                      <td className="text-[12px] text-[var(--text-secondary)]">
                        {entry.error || (entry.channels?.length ? entry.channels.join(', ') : '—')}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Grouped Sources Table */}
      <div className="space-y-4">
        {[...grouped.entries()].map(([groupName, rows]) => (
          <section key={groupName} className="card p-4 space-y-2.5">
            <h2 className="text-[14px] font-semibold">{groupName}</h2>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>수집 항목</th>
                    <th>상태</th>
                    <th>마지막 확인</th>
                    <th>상세</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((s) => {
                    const stCls =
                      s.status === 'ok' || s.status === 'fresh'
                        ? 'badge-ok'
                        : s.status === 'error'
                          ? 'badge-low'
                          : s.status === 'stale' || s.status === 'partial'
                            ? 'badge-mid'
                            : 'badge-neutral';
                    return (
                      <tr key={s.name}>
                        <td className="font-medium">{sourceName(s.name)}</td>
                        <td>
                          <span className={`badge ${stCls}`}>{STATUSES[s.status] || s.status}</span>
                        </td>
                        <td className="tabular text-[var(--muted)]">{when(s.checked)}</td>
                        <td className="text-[12px] text-[var(--text-secondary)]">
                          {s.detail || '—'}
                          {s.status === 'error' && <ProviderCoincidence name={s.name} payload={providerStatus} />}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        ))}
      </div>
    </section>
  );
}
