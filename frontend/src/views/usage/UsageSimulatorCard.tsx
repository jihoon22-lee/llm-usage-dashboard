import { useEffect, useMemo, useState } from 'react';
import { Calculator, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { compact, percent, serviceFull, usd } from '../../lib/format';
import type { SimulatorResponse, DashboardUsage } from '../../lib/types';
import type { UsageQueryState } from './types';

export function UsageSimulatorCard({
  usage,
  query,
}: {
  usage: DashboardUsage;
  query: UsageQueryState;
}) {
  const [simRules, setSimRules] = useState<{ from_model: string; to_model: string; ratio: number }[]>([]);
  const [submitted, setSubmitted] = useState(simRules);
  const modelNames = useMemo(
    () => [...new Set((usage.rows || []).map((r) => r.model).filter((m) => m && !m.startsWith('/')))],
    [usage]
  );

  const request = useMemo(() => simRules !== submitted ? null : ({
    period: query.period,
    start: query.period === 'custom' ? query.start : null,
    end: query.period === 'custom' ? query.end : null,
    ...(query.period === '1h' ? { as_of: Date.parse(usage.end_exclusive) / 1000 } : {}),
    scope: query.scope || null,
    substitutions: submitted,
  }), [query.period, query.start, query.end, query.scope, usage.end_exclusive, simRules, submitted]);
  const [response, setResponse] = useState<{
    request: typeof request;
    result?: SimulatorResponse;
    error?: string;
  }>();
  const simLoading = !!request && response?.request !== request;
  const simError = response?.request === request ? response?.error : undefined;
  const simResult = response?.request === request ? response?.result : undefined;

  function runSimulation(rules: typeof simRules) {
    setSimRules(rules);
    setSubmitted(rules);
  }

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<SimulatorResponse>('/api/simulate', request, { signal }).then(
      (result) => {
        if (!signal.aborted) setResponse({ request, result });
      },
      (error) => {
        if (!signal.aborted) setResponse({ request, error: String(error?.message || error) });
      }
    );
    return () => controller.abort();
  }, [request]);

  return (
    <section id="simulator-panel" className="card p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Calculator className="h-4 w-4 text-[var(--accent)]" />
          <div>
            <h2 className="text-[14px] font-semibold">비용 · 구독 시뮬레이터 (모델 A→B 부분 대체 & 종량제 비교)</h2>
            <p className="text-[11px] text-[var(--muted)]">
              선택 기간의 실제 토큰 기록을 기준으로 모델 대체 시 예상 절감액과 월 구독료 대비 API 종량제 손익을 비교합니다.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const src = modelNames[0] || 'claude-opus-4-6';
              const dst = modelNames[1] || 'claude-sonnet-4-6';
              const next = [...simRules, { from_model: src, to_model: dst, ratio: 0.5 }];
              runSimulation(next);
            }}
            className="btn h-8 text-[12px]"
          >
            <Plus className="h-3.5 w-3.5" />
            대체 규칙 추가
          </button>
          <button
            type="button"
            disabled={simLoading}
            onClick={() => runSimulation([...simRules])}
            className="btn btn-primary h-8 text-[12px]"
          >
            {simLoading ? '계산 중…' : '시뮬레이션 실행'}
          </button>
        </div>
      </div>

      {simRules.length > 0 && (
        <div className="space-y-2">
          {simRules.map((rule, idx) => (
            <div key={idx} className="card-subtle p-3 flex flex-wrap items-center gap-2.5 text-[12px]">
              <select
                aria-label="원본 모델"
                value={rule.from_model}
                onChange={(e) => {
                  setSimRules(simRules.map((r, i) => (i === idx ? { ...r, from_model: e.target.value } : r)));
                }}
                className="select h-8 text-[12px]"
              >
                {modelNames.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              <span className="text-[var(--muted)]">→</span>
              <input
                aria-label="대체 대상 모델"
                list="sim-model-options"
                value={rule.to_model}
                onChange={(e) => {
                  setSimRules(simRules.map((r, i) => (i === idx ? { ...r, to_model: e.target.value } : r)));
                }}
                className="input h-8 w-44 text-[12px]"
              />
              <label className="flex items-center gap-2">
                <span className="text-[var(--muted)]">대체 비율</span>
                <input
                  type="range"
                  min={10}
                  max={100}
                  step={5}
                  value={Math.round(rule.ratio * 100)}
                  onChange={(e) => {
                    setSimRules(
                      simRules.map((r, i) => (i === idx ? { ...r, ratio: Number(e.target.value) / 100 } : r))
                    );
                  }}
                />
                <span className="w-10 text-right font-semibold tabular">{Math.round(rule.ratio * 100)}%</span>
              </label>
              <button
                type="button"
                onClick={() => {
                  const next = simRules.filter((_, i) => i !== idx);
                  runSimulation(next);
                }}
                className="btn btn-ghost h-7 w-7 p-0 text-[var(--low)] ml-auto"
                aria-label="규칙 삭제"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <datalist id="sim-model-options">
            {modelNames.map((m) => (
              <option key={m} value={m} />
            ))}
            <option value="claude-sonnet-4-6" />
            <option value="claude-haiku-4-5" />
            <option value="gpt-5-mini" />
          </datalist>
        </div>
      )}

      {simResult?.coverage != null && simResult.coverage < 100 && (
        <p className="text-[12px] text-[var(--muted)]">원본 단가 반영률 {percent(simResult.coverage)}</p>
      )}
      {!!simResult?.unpriced_targets.length && (
        <p role="status" className="text-[12px] text-[var(--muted)]">
          대체 단가 미제공 · {simResult.unpriced_targets.join(', ')} · 전체 토큰의 {percent(simResult.unpriced_target_percent)}.
          대체 후 비용과 구독 비교를 보류합니다.
        </p>
      )}
      {!request && <p className="text-[12px] text-[var(--muted)]">규칙을 변경했습니다. 시뮬레이션을 실행해 결과를 확인하세요.</p>}
      {simError && <p className="text-[12px] text-[var(--low)]">{simError}</p>}

      {simResult && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="card-subtle p-3">
            <div className="text-[11px] text-[var(--muted)]">현재 월 환산 API 비용</div>
            <div className="mt-1 text-[18px] font-semibold tabular">{usd(simResult.baseline_api_monthly)}</div>
            <div className="text-[11px] text-[var(--muted)]">기간 {usd(simResult.baseline_api_period)}</div>
          </div>
          <div className="card-subtle p-3">
            <div className="text-[11px] text-[var(--muted)]">대체 후 월 환산 API 비용</div>
            <div className="mt-1 text-[18px] font-semibold tabular text-[var(--accent)]">
              {usd(simResult.simulated_api_monthly)}
            </div>
            <div className="text-[11px] text-[var(--muted)]">
              월 절감 {usd(simResult.savings_monthly)} ({percent(simResult.savings_pct)})
            </div>
          </div>
          <div className="card-subtle p-3">
            <div className="text-[11px] text-[var(--muted)]">활성 월 구독료 합계</div>
            <div className="mt-1 text-[18px] font-semibold tabular">{usd(simResult.subscription_monthly)}</div>
            <div className="text-[11px] text-[var(--muted)]">
              구독 vs 종량제{' '}
              {simResult.simulated_vs_subscription.verdict === 'subscription_cheaper'
                ? '구독 유리'
                : simResult.simulated_vs_subscription.verdict === 'api_cheaper'
                  ? 'API 종량제 유리'
                  : simResult.simulated_vs_subscription.verdict === 'equal'
                    ? '비용 동일'
                    : '비교 데이터 부족'}
            </div>
          </div>
          <div className="card-subtle p-3">
            <div className="text-[11px] text-[var(--muted)]">대체 후 구독 효율 배수</div>
            <div className="mt-1 text-[18px] font-semibold tabular">
              {simResult.simulated_vs_subscription.ratio != null
                ? `${simResult.simulated_vs_subscription.ratio.toFixed(2)}×`
                : '—'}
            </div>
            <div className="text-[11px] text-[var(--muted)]">
              월 차액 {usd(simResult.simulated_vs_subscription.delta_monthly)}
            </div>
          </div>
        </div>
      )}

      {!!simResult?.ended_routes_excluded?.length && (
        <p className="text-[11px] text-[var(--muted)]">
          종료된 구독({simResult.ended_routes_excluded.map((r) => serviceFull(r)).join(', ')})의 사용량은 전체 API
          환산액에 포함하고 활성 월 구독료 비교에서 제외했습니다.
        </p>
      )}

      {simResult && simResult.by_route.length > 0 && (
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>서비스</th>
                <th className="num">월 구독료</th>
                <th className="num">현재 월 API</th>
                <th className="num">대체 후 월 API</th>
                <th className="num">토큰</th>
              </tr>
            </thead>
            <tbody>
              {simResult.by_route.map((r) => (
                <tr key={r.route}>
                  <td className="font-medium">
                    <span>{serviceFull(r.route)}</span>
                    {r.ended && <span className="badge badge-neutral ml-1.5 text-[10px]">구독 종료</span>}
                  </td>
                  <td className="num">{usd(r.subscription_monthly)}</td>
                  <td className="num">{usd(r.baseline_api_monthly)}</td>
                  <td className="num text-[var(--accent)] font-medium">{usd(r.simulated_api_monthly)}</td>
                  <td className="num text-[var(--muted)]">{compact(r.tokens)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
