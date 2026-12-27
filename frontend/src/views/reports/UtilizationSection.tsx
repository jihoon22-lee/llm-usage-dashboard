import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { compact, fmt, formatDateTimeKst, serviceFull, usd } from '../../lib/format';
import type { UtilizationResponse, UtilizationRow } from '../../lib/types';
import { QuotaUseTable } from './QuotaUseTable';

function Top({ title, rows }: { title: string; rows: UtilizationRow['models'] }) {
  if (!rows.length) return null;
  return (
    <p className="break-words">
      <strong>{title}</strong> · {rows.map((r) => r.name + ' ' + compact(r.tokens)).join(' · ')}
    </p>
  );
}

function Account({ row, span }: { row: UtilizationRow; span: UtilizationResponse }) {
  const tokens = row.recorded_tokens + row.supplemental_tokens;
  return (
    <article className="card-subtle min-w-0 space-y-3 p-3 text-[12px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{row.label || serviceFull(row.route)}</h3>
        {row.ratio != null && (
          <span className="badge badge-accent">
            구독료 대비 {row.ratio > 0 && row.ratio < 0.01 ? '0.01배 미만' : row.ratio.toFixed(2) + '배'}
          </span>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-2 text-[var(--text-secondary)] sm:grid-cols-4">
        <div>
          <dt>기록이 있는 날</dt>
          <dd>{row.active_days == null ? '미확인' : row.active_days + '일 / ' + span.days + '일'}</dd>
        </div>
        <div>
          <dt>확인한 토큰</dt>
          <dd title={fmt(tokens)}>{tokens ? compact(tokens) : '—'}</dd>
        </div>
        <div>
          <dt>정가 환산액</dt>
          <dd>{usd(row.period_cost)}</dd>
        </div>
        <div>
          <dt>기간 구독료 추정</dt>
          <dd>{usd(row.period_fee)}</dd>
        </div>
      </dl>
      {!!row.unpriced_tokens && (
        <p className="text-[var(--mid)]">
          환산 제외 {fmt(row.unpriced_tokens)} 토큰
          {row.supplemental_tokens > 0 && ` · 제공사 보완 ${fmt(row.supplemental_tokens)} 포함`}
        </p>
      )}
      {!row.history_before && <p>기간 시작 전 이력이 없어 배수를 계산하지 않았습니다.</p>}
      <Top title="주요 모델" rows={row.models} />
      <Top title="주요 프로젝트" rows={row.projects} />
      {row.windows.length ? (
        <QuotaUseTable rows={row.windows} durationHours={(span.end_exclusive - span.start) / 3600} />
      ) : (
        <p className="text-[var(--muted)]">이 기간에 연속 관측된 한도 기록이 없습니다.</p>
      )}
    </article>
  );
}

export function UtilizationSection({ refreshKey }: { refreshKey: number }) {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState(30);
  const [reply, setReply] = useState<UtilizationResponse | null>(null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const shown = reply?.days === days ? reply : null;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError('');
    void api<UtilizationResponse>('/api/utilization?days=' + days, undefined, { signal })
      .then((data) => {
        if (data.days !== days) throw new Error('다른 기간의 분석을 받았습니다.');
        if (!signal.aborted) setReply(data);
      })
      .catch((e) => {
        if (!signal.aborted) setError(String(e?.message || e));
      });
    return () => controller.abort();
  }, [days, open, retry, refreshKey]);

  return (
    <details className="card p-4" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-[14px] font-semibold">구독 활용 분석 · 최근 7일, 30일, 90일</summary>
      {open && (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            {[7, 30, 90].map((n) => (
              <button
                key={n}
                type="button"
                className={n === days ? 'btn btn-primary' : 'btn'}
                aria-pressed={n === days}
                onClick={() => setDays(n)}
              >
                {n}일
              </button>
            ))}
            {shown && <span className="text-[12px] tabular">{formatDateTimeKst(shown.end_exclusive)} KST 기준</span>}
          </div>
          <p className="text-[12px] text-[var(--text-secondary)]">
            직접 기록에서 사용일과 상위 항목을 집계합니다. 기록이 없는 날은 미사용 여부를 알 수 없습니다. 구독료는 월
            요금 변경 이력을 30.44일 기준으로 일할 계산한 비교용 추정치입니다. 실제 결제액과 다를 수 있습니다.
          </p>
          {error && (
            <div role="alert" className="text-[12px]">
              {error} {shown && '마지막 결과를 표시합니다.'}
              <button className="btn" type="button" onClick={() => setRetry((i) => i + 1)}>
                분석 다시 조회
              </button>
            </div>
          )}
          {!shown && !error && <p role="status">구독 활용 내역을 불러오는 중입니다.</p>}
          {shown && (
            <>
              {shown.quota_from > shown.start && (
                <p className="text-[12px]">보존된 한도 기록은 {formatDateTimeKst(shown.quota_from)} 이후입니다.</p>
              )}
              {!shown.rows.length && <p>확인한 사용 기록이나 구독 설정이 없습니다.</p>}
              {shown.rows.map((row) => (
                <Account key={row.route} row={row} span={shown} />
              ))}
            </>
          )}
        </div>
      )}
    </details>
  );
}
