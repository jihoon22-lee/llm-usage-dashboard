import { useLayoutEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { formatDateTimeKst, serviceFull, usd } from '../../lib/format';
import type { ConfigResponse } from '../../lib/types';

interface SubFormState {
  prices: Record<string, string>;
  effectiveMode: 'now' | 'at' | 'correct' | 'all';
  effectiveAt: string;
  claudeNames: Record<string, string>;
  antigravityNames: Record<string, string>;
  ended: Set<string>;
  residualLabel: string;
}

function hydrateSubForm(cfg: ConfigResponse): SubFormState {
  return {
    prices: Object.fromEntries(
      cfg.subscription_routes.map((r) => [r, cfg.subscription_prices[r] != null ? String(cfg.subscription_prices[r]) : ''])
    ),
    effectiveMode: 'now',
    effectiveAt: '',
    claudeNames: Object.fromEntries(
      (cfg.claude_accounts || []).map((a) => [a.route, cfg.claude_account_names?.[a.route] || ''])
    ),
    antigravityNames: Object.fromEntries(
      (cfg.antigravity_accounts || []).map((a) => [a.route, cfg.antigravity_account_names?.[a.route] || ''])
    ),
    ended: new Set(Object.keys(cfg.ended_subscriptions || {})),
    residualLabel: cfg.residual_label || '',
  };
}

export function SubscriptionsTab({
  edited,
  cfg,
  busy,
  runAction,
}: {
  cfg: ConfigResponse;
  edited?: string[];
  busy: boolean;
  runAction: (fn: () => Promise<void>, okText: string, group?: string) => Promise<void>;
}) {
  const [sub, setSub] = useState<SubFormState>(() => hydrateSubForm(cfg));
  const [aliases, setAliases] = useState<{ src: string; dst: string }[]>([]);
  const [budgets, setBudgets] = useState<{ project: string; usd: string; tokens: string }[]>([]);

  useLayoutEffect(() => {
    if (!edited?.includes('subscriptions')) setSub(hydrateSubForm(cfg));
    if (!edited?.includes('aliases')) setAliases(Object.entries(cfg.project_aliases || {}).map(([src, dst]) => ({ src, dst })));
    if (!edited?.includes('budgets')) setBudgets(
      Object.entries(cfg.project_budgets || {}).map(([project, b]) => ({
        project,
        usd: b.usd != null ? String(b.usd) : '',
        tokens: b.tokens != null ? String(b.tokens) : '',
      }))
    );
  }, [cfg, edited]);

  const patchSub = (next: Partial<SubFormState>) => setSub((cur) => ({ ...cur, ...next }));

  const saveSubscriptions = () =>
    runAction(async () => {
      const cleanPrices: Record<string, number> = {};
      for (const [r, v] of Object.entries(sub.prices)) {
        if (v.trim() !== '') cleanPrices[r] = Number(v);
      }
      const body: Record<string, unknown> = {
        prices: cleanPrices,
        ended: [...sub.ended],
        residual_label: sub.residualLabel,
        effective: sub.effectiveMode,
        names: sub.claudeNames,
        antigravity_names: sub.antigravityNames,
      };
      if (sub.effectiveMode === 'at' && sub.effectiveAt) {
        body.effective_at = new Date(sub.effectiveAt).getTime() / 1000;
      }
      await api('/api/config/subscription-prices', body);
    }, '구독 · 계정 이름 설정을 저장했습니다.');

  const saveAliases = () =>
    runAction(async () => {
      const map: Record<string, string> = {};
      for (const row of aliases) {
        if (row.src.trim() && row.dst.trim()) map[row.src.trim()] = row.dst.trim();
      }
      await api('/api/config/project-aliases', { aliases: map });
    }, '프로젝트 별칭을 저장했습니다.', 'aliases');

  const saveBudgets = () =>
    runAction(async () => {
      const map: Record<string, { usd?: number | null; tokens?: number | null }> = {};
      for (const row of budgets) {
        if (!row.project.trim()) continue;
        map[row.project.trim()] = {
          usd: row.usd.trim() ? Number(row.usd) : null,
          tokens: row.tokens.trim() ? Number(row.tokens) : null,
        };
      }
      await api('/api/config/project-budgets', { budgets: map });
    }, '프로젝트 예산을 저장했습니다.', 'budgets');

  const priceHistoryEntries = Object.entries(cfg.subscription_price_history || {}).filter(
    ([, v]) => Array.isArray(v) && v.length > 0
  );

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h3 className="text-[13px] font-semibold">월 구독료 · 종료 상태 · 적용 시점</h3>
        <p className="text-[11px] text-[var(--muted)]">
          구독 종료를 선택할 때 월 구독료를 남겨 두면 이번 달 정산에 포함되고 다음 달부터 제외됩니다.
        </p>
        <div className="space-y-2">
          {(cfg.subscription_routes || []).map((route) => (
            <div key={route} className="flex flex-wrap items-center gap-2 text-[12px]">
              <span className="w-44 truncate font-medium">{serviceFull(route)}</span>
              <input
                type="number"
                min={0}
                step="any"
                placeholder="USD/월"
                value={sub.prices[route] ?? ''}
                onChange={(e) => patchSub({ prices: { ...sub.prices, [route]: e.target.value } })}
                className="input h-8 w-28 tabular"
              />
              <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={sub.ended.has(route)}
                  onChange={(e) => {
                    const next = new Set(sub.ended);
                    if (e.target.checked) next.add(route);
                    else next.delete(route);
                    patchSub({ ended: next });
                  }}
                />
                구독 종료
              </label>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1 text-[12px]">
          <span className="text-[var(--text-secondary)]">가격 변경 적용 시점:</span>
          <select
            aria-label="가격 변경 적용 시점"
            value={sub.effectiveMode}
            onChange={(e) => patchSub({ effectiveMode: e.target.value as 'now' | 'at' | 'correct' | 'all' })}
            className="select h-8 text-[12px]"
          >
            <option value="now">지금부터 (플랜 변경)</option>
            <option value="at">지정 시각부터</option>
            <option value="correct">현재 가격 오타 수정</option>
            <option value="all">전체 기간에 적용</option>
          </select>
          {sub.effectiveMode === 'at' && (
            <input
              type="datetime-local"
              value={sub.effectiveAt}
              onChange={(e) => patchSub({ effectiveAt: e.target.value })}
              className="input h-8 text-[12px]"
            />
          )}
        </div>

        {priceHistoryEntries.length > 0 && (
          <details className="text-[11px] text-[var(--muted)]">
            <summary className="cursor-pointer hover:text-[var(--text)]">
              기록된 구독료 변경 이력 ({priceHistoryEntries.length}개 서비스)
            </summary>
            <ul className="mt-1.5 space-y-1 pl-2">
              {priceHistoryEntries.map(([route, hist]) => (
                <li key={route}>
                  <strong>{serviceFull(route)}</strong>:{' '}
                  {hist.map((h) => `${formatDateTimeKst(h.until)}까지 ${usd(h.usd)}`).join(' → ')}
                </li>
              ))}
            </ul>
          </details>
        )}

        {(cfg.claude_accounts || []).length > 0 && (
          <div className="space-y-2 border-t border-[var(--border)] pt-3">
            <h4 className="text-[12px] font-semibold">Claude 계정 표시 이름</h4>
            <div className="space-y-1.5">
              {(cfg.claude_accounts || []).map((a) => (
                <div key={a.route} className="flex flex-wrap items-center gap-2 text-[12px]">
                  <span className="w-44 truncate mono text-[11px] text-[var(--muted)]">{a.route}</span>
                  <input
                    value={sub.claudeNames[a.route] ?? ''}
                    onChange={(e) => patchSub({ claudeNames: { ...sub.claudeNames, [a.route]: e.target.value } })}
                    placeholder={a.label || '표시 이름 (최대 40자)'}
                    maxLength={40}
                    className="input h-8 w-52"
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        {(cfg.antigravity_accounts || []).length > 0 && (
          <div className="space-y-2 border-t border-[var(--border)] pt-3">
            <h4 className="text-[12px] font-semibold">Antigravity 계정 표시 이름</h4>
            <div className="space-y-1.5">
              {(cfg.antigravity_accounts || []).map((a) => (
                <div key={a.route} className="flex flex-wrap items-center gap-2 text-[12px]">
                  <span className="w-44 truncate mono text-[11px] text-[var(--muted)]">{a.route}</span>
                  <input
                    value={sub.antigravityNames[a.route] ?? ''}
                    onChange={(e) =>
                      patchSub({ antigravityNames: { ...sub.antigravityNames, [a.route]: e.target.value } })
                    }
                    placeholder={a.label || '표시 이름 (최대 40자)'}
                    maxLength={40}
                    className="input h-8 w-52"
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        <label className="block space-y-1 text-[12px] pt-1">
          <span className="text-[var(--text-secondary)]">Codex 계정 합계 차이 표시 이름</span>
          <input
            value={sub.residualLabel}
            onChange={(e) => patchSub({ residualLabel: e.target.value })}
            placeholder="로컬 미기록"
            maxLength={20}
            className="input w-56"
          />
        </label>
        <button type="button" disabled={busy} onClick={() => void saveSubscriptions()} className="btn btn-primary h-8 text-[12px]">
          구독 · 계정 설정 저장
        </button>
      </section>

      <section data-edit-group="aliases" id="project-aliases-section" className="space-y-3 border-t border-[var(--border)] pt-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-[13px] font-semibold">프로젝트 별칭 · 병합</h3>
            <p className="text-[11px] text-[var(--muted)]">
              원본 DB는 유지한 채 조회·예산 집계 시 여러 폴더 이름을 하나의 프로젝트로 통합합니다.
            </p>
          </div>
          <button
            type="button"
            data-edit-action onClick={() => setAliases([...aliases, { src: cfg.raw_projects?.[0] || '', dst: '' }])}
            className="btn h-7 text-[11px]"
          >
            <Plus className="h-3.5 w-3.5" />
            별칭 추가
          </button>
        </div>
        <div className="space-y-2">
          {aliases.map((row, idx) => (
            <div key={idx} className="flex items-center gap-2 text-[12px]">
              <input
                list="raw-projects-list"
                placeholder="원본 폴더명"
                value={row.src}
                onChange={(e) => setAliases(aliases.map((a, i) => (i === idx ? { ...a, src: e.target.value } : a)))}
                className="input h-8 flex-1"
              />
              <span className="text-[var(--muted)]">→</span>
              <input
                placeholder="통합 프로젝트명"
                value={row.dst}
                onChange={(e) => setAliases(aliases.map((a, i) => (i === idx ? { ...a, dst: e.target.value } : a)))}
                className="input h-8 flex-1"
              />
              <button
                type="button"
                data-edit-action onClick={() => setAliases(aliases.filter((_, i) => i !== idx))}
                className="btn btn-ghost h-8 w-8 p-0 text-[var(--low)]"
                aria-label="별칭 삭제"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <datalist id="raw-projects-list">
            {(cfg.raw_projects || []).map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
        </div>
        <button type="button" disabled={busy} onClick={() => void saveAliases()} className="btn btn-primary h-8 text-[12px]">
          별칭 저장
        </button>
      </section>

      <section data-edit-group="budgets" className="space-y-3 border-t border-[var(--border)] pt-4">
        <div className="flex items-center justify-between">
          <h3 className="text-[13px] font-semibold">프로젝트 월 예산</h3>
          <button
            type="button"
            data-edit-action onClick={() => setBudgets([...budgets, { project: '', usd: '', tokens: '' }])}
            className="btn h-7 text-[11px]"
          >
            <Plus className="h-3.5 w-3.5" />
            예산 추가
          </button>
        </div>
        <div className="space-y-2">
          {budgets.map((row, idx) => (
            <div key={idx} className="flex flex-wrap items-center gap-2 text-[12px]">
              <input
                list="raw-projects-list"
                placeholder="프로젝트명"
                value={row.project}
                onChange={(e) => setBudgets(budgets.map((b, i) => (i === idx ? { ...b, project: e.target.value } : b)))}
                className="input h-8 flex-1 min-w-[140px]"
              />
              <input
                type="number"
                step="any"
                placeholder="USD"
                value={row.usd}
                onChange={(e) => setBudgets(budgets.map((b, i) => (i === idx ? { ...b, usd: e.target.value } : b)))}
                className="input h-8 w-24 tabular"
              />
              <input
                type="number"
                placeholder="토큰"
                value={row.tokens}
                onChange={(e) => setBudgets(budgets.map((b, i) => (i === idx ? { ...b, tokens: e.target.value } : b)))}
                className="input h-8 w-32 tabular"
              />
              <button
                type="button"
                data-edit-action onClick={() => setBudgets(budgets.filter((_, i) => i !== idx))}
                className="btn btn-ghost h-8 w-8 p-0 text-[var(--low)]"
                aria-label="예산 삭제"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
        <button type="button" disabled={busy} onClick={() => void saveBudgets()} className="btn btn-primary h-8 text-[12px]">
          예산 저장
        </button>
      </section>
    </div>
  );
}
