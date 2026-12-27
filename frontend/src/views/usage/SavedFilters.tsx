import { useState } from 'react';
import { PERIOD_KEY, readUsageQuery, validPeriod } from '../../hooks/useUrlState';
import { useChoice } from '../../lib/preferences';
import type { UsageQueryState } from './types';

type Preset = { label: string; parameters: string };
function readPresets(value: unknown): Preset[] {
  return Array.isArray(value)
    ? value.filter((p) => typeof p?.label === 'string' && typeof p?.parameters === 'string').slice(0, 12)
    : [];
}

export function SavedFilters({
  periods,
  query,
  onChange,
}: {
  periods: { id: string; label: string }[];
  query: UsageQueryState;
  onChange: (query: UsageQueryState) => void;
}) {
  const [saved, save, limited] = useChoice('llmSavedUsageFilters', readPresets, []);
  const [period, setPeriod, restricted] = useChoice(PERIOD_KEY, validPeriod, '7d');
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState('');
  const add = () => {
    const name = label.trim();
    if (!name || saved.some((p) => p.label === name) || saved.length >= 12) return;
    const params = new URLSearchParams({ ...query, cumulative: query.cumulative ? '1' : '0' });
    if (query.period !== 'custom') {
      params.delete('start');
      params.delete('end');
    }
    save([...saved, { label: name, parameters: params.toString() }]);
    setLabel('');
  };
  const duplicate = saved.some((p) => p.label === label.trim());
  return (
    <details
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="border-t border-[var(--border)] pt-1 text-[12px]"
    >
      <summary className="cursor-pointer py-1 font-medium text-[var(--text-secondary)]">
        저장한 조건 {saved.length} · 기본 기간
      </summary>
      {open && (
        <>
          <div className="flex flex-wrap items-center gap-2 py-2">
            <input
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              className="input h-8 max-w-full"
              aria-label="조회 조건 이름"
              placeholder="조회 조건 이름"
              maxLength={40}
            />
            <button
              type="button"
              className="btn"
              onClick={add}
              disabled={!label.trim() || duplicate || saved.length >= 12}
            >
              현재 조건 저장
            </button>
            <label className="flex items-center gap-2">
              기본 기간
              <select
                aria-label="기본 기간"
                value={period}
                className="select h-8"
                onChange={(e) => setPeriod(e.target.value)}
              >
                {periods
                  .filter((p) => p.id !== 'custom')
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {duplicate && <p role="status">이미 사용 중인 조건 이름입니다.</p>}
          <p className="text-[var(--muted)]">
            {limited || restricted
              ? '이 브라우저에 저장할 수 없어 현재 화면에만 적용됩니다.'
              : '기간과 필터에 포함된 프로젝트·계정 식별자를 이 브라우저에만 최대 12개까지 저장합니다. 기본 기간은 다음 접속과 초기화 때 적용됩니다.'}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {saved.map((item, i) => (
              <div key={item.label} className="inline-flex max-w-full items-center gap-1">
                <button
                  type="button"
                  className="btn min-w-0"
                  onClick={() => onChange(readUsageQuery(new URLSearchParams(item.parameters)))}
                >
                  <span className="truncate">{item.label}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  aria-label={item.label + ' 삭제'}
                  onClick={() => save(saved.filter((_, index) => i !== index))}
                >
                  삭제
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </details>
  );
}
