import { Bell } from 'lucide-react';
import { NOTIFY_LOG_STATUS_LABELS, sourceGroup, sourceName, STATUSES, when } from '../../lib/format';
import type { NotifyLogEntry, ProviderStatusPayload, SourceRow } from '../../lib/types';
import { ProviderCoincidence } from './ProviderStatusBlock';

export function SourcesTable({
  sources,
  notifyLog,
  logFailed,
  providerStatus,
}: {
  sources: SourceRow[];
  notifyLog: NotifyLogEntry[];
  logFailed?: boolean;
  providerStatus: ProviderStatusPayload | null;
}) {
  const grouped = new Map<string, SourceRow[]>();
  for (const s of sources) {
    const g = sourceGroup(s.name);
    const list = grouped.get(g) || [];
    list.push(s);
    grouped.set(g, list);
  }

  return (
    <>
      <section className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[14px] font-semibold">
            <Bell className="h-4 w-4 text-[var(--accent)]" />
            외부 알림 발송 이력
          </div>
          <span className="text-[11px] text-[var(--muted)]">{logFailed ? '새 이력 미확인' : `최근 ${notifyLog.length}건`}</span>
        </div>
        {logFailed && !notifyLog.length ? null : notifyLog.length === 0 ? (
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
                      <td>
                        <span className="badge badge-neutral">{entry.kind}</span>
                      </td>
                      <td className="font-medium">{entry.title}</td>
                      <td>
                        <span className={`badge ${st.cls}`}>{st.label}</span>
                      </td>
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
                        <td className="tabular text-[var(--muted)]">
                          {when(s.checked)}
                          {(s.record_route || 'last_success' in s) && (
                            <p className="text-[11px]">최근 성공 {when(s.last_success)}</p>
                          )}
                        </td>
                        <td className="text-[12px] text-[var(--text-secondary)]">
                          {s.detail || '—'}
                          {s.status === 'error' && (
                            <p className="mt-1 text-[var(--text)]">
                              {s.failure_kind === 'auth' ? '해당 도구에서 다시 로그인하고 한도를 갱신하세요.'
                                : s.retry_at ? `자동 재시도 예정 · ${when(s.retry_at)}`
                                  : s.record_route ? '기록 폴더와 읽기 권한을 확인한 뒤 로컬 기록을 갱신하세요.' : null}
                            </p>
                          )}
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
    </>
  );
}
