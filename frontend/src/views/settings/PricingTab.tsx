import { useState } from 'react';
import { Eye, EyeOff, Pencil, RotateCcw } from 'lucide-react';
import { api } from '../../lib/api';
import { compact, usd } from '../../lib/format';
import type { ConfigResponse } from '../../lib/types';

const EMPTY_RATE = { model: '', input: '', cached: '', cache_write: '', output: '', loaded: '' };

export function PricingTab({
  cfg,
  busy,
  runAction,
}: {
  cfg: ConfigResponse;
  busy: boolean;
  runAction: (fn: () => Promise<void>, okText: string, group?: string) => Promise<void>;
}) {
  const [pricingQuery, setPricingQuery] = useState('');
  const [pricingFilter, setPricingFilter] = useState<'all' | 'custom' | 'unpriced'>('all');
  const [newModel, setNewModel] = useState(EMPTY_RATE);

  const saveCustomPrice = () =>
    runAction(async () => {
      const model = newModel.model.trim();
      const loadedRate = cfg.models.find((m) => m.model === model)?.rate;
      const existing = loadedRate || cfg.pricing[model];
      if (!existing && (!newModel.input.trim() || !newModel.output.trim())) {
        throw new Error('새 모델은 입력·출력 단가를 모두 입력하세요.');
      }
      // An empty field clears a rate only when the editor actually loaded it.
      // Typing a model name and a partial update must leave other rates alone.
      const optionalRate = (key: 'cached' | 'cache_write') => {
        if (newModel[key].trim()) return { [key]: Number(newModel[key]) };
        return model === newModel.loaded && loadedRate?.[key] != null ? { [key]: null } : {};
      };
      await api('/api/config/pricing', {
        model,
        ...(newModel.input.trim() ? { input: Number(newModel.input) } : {}),
        ...(newModel.output.trim() ? { output: Number(newModel.output) } : {}),
        ...optionalRate('cached'),
        ...optionalRate('cache_write'),
      });
      setNewModel(EMPTY_RATE);
    }, '모델 단가를 저장했습니다.');

  const resetModelPrice = (model: string) =>
    runAction(async () => {
      await api('/api/config/pricing', { model, delete: true });
    }, `${model} 단가를 기본값으로 복원했습니다.`, 'visibility');

  const toggleHideModelPrice = (model: string, hide: boolean) =>
    runAction(
      async () => {
        await api('/api/config/pricing', hide ? { model, hide: true } : { model, unhide: true });
      },
      hide ? `${model} 단가를 숨겼습니다.` : `${model} 단가 숨김을 해제했습니다.`, 'visibility'
    );

  const filteredModels = (cfg.models || []).filter((m) => {
    if (pricingQuery && !m.model.toLowerCase().includes(pricingQuery.toLowerCase())) return false;
    if (pricingFilter === 'unpriced') return !m.rate;
    if (pricingFilter === 'custom') return cfg.pricing_origins?.[m.model] === 'user';
    return true;
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input
          data-no-edit
          value={pricingQuery}
          onChange={(e) => setPricingQuery(e.target.value)}
          placeholder="모델명 검색…"
          className="input h-8 flex-1 min-w-[180px]"
        />
        {(['all', 'custom', 'unpriced'] as const).map((f) => (
          <button
            key={f}
            type="button"
            onClick={() => setPricingFilter(f)}
            className={`btn h-8 text-[12px] ${pricingFilter === f ? 'btn-primary' : ''}`}
          >
            {f === 'all' ? '전체' : f === 'custom' ? '사용자 정의' : '미산정'}
          </button>
        ))}
      </div>

      <div className="card-subtle p-3 space-y-2">
        <div className="text-[12px] font-medium">모델 단가 편집 · 추가 (USD / 1M 토큰)</div>
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <input
            placeholder="모델명"
            value={newModel.model}
            onChange={(e) => setNewModel({ ...newModel, model: e.target.value })}
            className="input h-8 flex-1 min-w-[150px]"
          />
          <input
            type="number"
            step="any"
            placeholder="입력"
            value={newModel.input}
            onChange={(e) => setNewModel({ ...newModel, input: e.target.value })}
            className="input h-8 w-20 tabular"
          />
          <input
            type="number"
            step="any"
            placeholder="캐시읽기"
            value={newModel.cached}
            onChange={(e) => setNewModel({ ...newModel, cached: e.target.value })}
            className="input h-8 w-20 tabular"
          />
          <input
            type="number"
            step="any"
            placeholder="캐시생성"
            value={newModel.cache_write}
            onChange={(e) => setNewModel({ ...newModel, cache_write: e.target.value })}
            className="input h-8 w-20 tabular"
          />
          <input
            type="number"
            step="any"
            placeholder="출력"
            value={newModel.output}
            onChange={(e) => setNewModel({ ...newModel, output: e.target.value })}
            className="input h-8 w-20 tabular"
          />
          <button type="button" disabled={busy} onClick={() => void saveCustomPrice()} className="btn btn-primary h-8 text-[12px]">
            저장
          </button>
        </div>
      </div>

      <div className="table-wrap card">
        <table className="data-table">
          <thead>
            <tr>
              <th>모델</th>
              <th className="num">30일 토큰</th>
              <th className="num">입력</th>
              <th className="num">캐시</th>
              <th className="num">출력</th>
              <th>출처</th>
              <th className="num">작업</th>
            </tr>
          </thead>
          <tbody>
            {filteredModels.slice(0, 50).map((m) => {
              const origin = cfg.pricing_origins?.[m.model];
              const isUser = origin === 'user';
              const isHidden = origin === 'hidden' || (!m.rate && cfg.pricing_builtin?.includes(m.model));
              return (
                <tr key={m.model}>
                  <td className="font-medium">{m.model}</td>
                  <td className="num text-[var(--muted)]">{compact(cfg.model_usage_30d?.[m.model] || 0)}</td>
                  <td className="num">{m.rate ? usd(m.rate.input) : '—'}</td>
                  <td className="num">{m.rate?.cached != null ? usd(m.rate.cached) : '—'}</td>
                  <td className="num">{m.rate ? usd(m.rate.output) : '—'}</td>
                  <td>
                    <span className={`badge ${isUser ? 'badge-accent' : m.rate ? 'badge-neutral' : 'badge-mid'}`}>
                      {isUser ? '사용자' : isHidden ? '숨김' : m.rate ? '기본' : '미산정'}
                    </span>
                  </td>
                  <td className="num">
                    <div className="inline-flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() =>
                          setNewModel({
                            model: m.model,
                            loaded: m.model,
                            input: m.rate?.input != null ? String(m.rate.input) : '',
                            cached: m.rate?.cached != null ? String(m.rate.cached) : '',
                            cache_write: m.rate?.cache_write != null ? String(m.rate.cache_write) : '',
                            output: m.rate?.output != null ? String(m.rate.output) : '',
                          })
                        }
                        className="btn btn-ghost h-6 w-6 p-0"
                        title="편집 폼에 불러오기"
                        aria-label={`${m.model} 수정`}
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      {isUser && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void resetModelPrice(m.model)}
                          className="btn btn-ghost h-6 w-6 p-0"
                          title="기본값으로 복원"
                          aria-label={`${m.model} 복원`}
                        >
                          <RotateCcw className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void toggleHideModelPrice(m.model, !isHidden)}
                        className="btn btn-ghost h-6 w-6 p-0"
                        title={isHidden ? '숨김 해제' : '단가 숨김'}
                        aria-label={isHidden ? `${m.model} 숨김 해제` : `${m.model} 숨김`}
                      >
                        {isHidden ? <Eye className="h-3 w-3" /> : <EyeOff className="h-3 w-3" />}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
