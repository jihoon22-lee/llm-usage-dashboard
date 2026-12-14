import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { sourceName, sourceProblems, STATUSES } from '../lib/format';
import type {
  NotifyLogEntry,
  ProviderStatusPayload,
  SourceRow,
  SystemDiagnosticsResponse,
} from '../lib/types';
import { ProviderCoincidence, ProviderStatusBlock } from './diagnostics/ProviderStatusBlock';
import { SourcesTable } from './diagnostics/SourcesTable';
import { SystemOpsCards } from './diagnostics/SystemOpsCards';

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

  const { action, retry } = sourceProblems(sources);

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

      <SystemOpsCards
        sysInfo={sysInfo}
        onReloadSystem={() => loadSystem()}
        onTriggerRefresh={onTriggerRefresh}
      />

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

      <SourcesTable sources={sources} notifyLog={notifyLog} providerStatus={providerStatus} />
    </section>
  );
}
