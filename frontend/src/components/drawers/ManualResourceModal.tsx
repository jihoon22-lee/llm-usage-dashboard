import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { api } from '../../lib/api';
import { kstDateInput, ROUTE_NAMES } from '../../lib/format';
import type { ResourceRow } from '../../lib/types';

interface ResourceFormState {
  route: string;
  label: string;
  amountVal: string;
  unit: string;
  expiresDate: string;
  showAdvanced: boolean;
  kind: string;
  scope: string;
  model: string;
  spendRemaining: string;
}

function formFromResource(editing: ResourceRow | null): ResourceFormState {
  return {
    route: editing?.route || 'claude-code',
    label: editing?.label || '',
    amountVal: editing?.amount != null ? String(editing.amount) : '',
    unit: editing?.unit || 'USD',
    expiresDate: kstDateInput(editing?.expires),
    showAdvanced: Boolean(editing?.model || editing?.spend_remaining != null),
    kind: editing?.kind || 'usage_credit',
    scope: editing?.scope || 'subscription',
    model: editing?.model || '',
    spendRemaining: editing?.spend_remaining != null ? String(editing.spend_remaining) : '',
  };
}

export function ManualResourceModal({
  open,
  editing,
  onClose,
  onSaved,
}: {
  open: boolean;
  editing: ResourceRow | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState<ResourceFormState>(() => formFromResource(editing));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const patch = (next: Partial<ResourceFormState>) => setForm((cur) => ({ ...cur, ...next }));

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      setForm(formFromResource(editing));
      setError('');
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, editing]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const effectiveScope = form.kind === 'api_credit' ? 'api' : form.scope;
      const effectiveUnit = form.kind === 'reset' ? 'count' : form.unit;
      const payload: Record<string, unknown> = {
        route: form.route,
        kind: form.kind,
        scope: effectiveScope,
        label: form.label.trim(),
        unit: effectiveUnit,
        amount: Number(form.amountVal),
        checked: new Date().toISOString(),
      };
      if (form.expiresDate) payload.expires = `${form.expiresDate}T23:59:59+09:00`;
      if (form.model.trim()) payload.model = form.model.trim();
      if (form.spendRemaining.trim()) payload.spend_remaining = Number(form.spendRemaining);
      if (editing) {
        payload.revision = editing.revision ?? 1;
        await api(`/api/resources/manual/${encodeURIComponent(editing.id)}`, payload, { method: 'PATCH' });
      } else {
        await api('/api/resources/manual', payload, { method: 'POST' });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(String((err as Error)?.message || err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog ref={ref} onCancel={onClose} className="app-dialog max-w-[520px]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">{editing ? '수동 자원 수정' : '크레딧 · 추가 자원 기록'}</h2>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>
      <form onSubmit={handleSubmit} className="p-5 space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">서비스 *</span>
            <select value={form.route} onChange={(e) => patch({ route: e.target.value })} className="select w-full">
              {(['codex', 'claude-code', 'antigravity', 'opencode-go', 'devin'] as const).map((k) => (
                <option key={k} value={k}>
                  {ROUTE_NAMES[k] || k}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">이름 *</span>
            <input
              required
              value={form.label}
              onChange={(e) => patch({ label: e.target.value })}
              placeholder="예: 프로모션 크레딧"
              className="input w-full"
            />
          </label>
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">남은 잔액 · 횟수 *</span>
            <input
              required
              type="number"
              step="any"
              min="0"
              value={form.amountVal}
              onChange={(e) => patch({ amountVal: e.target.value })}
              placeholder="50"
              className="input w-full tabular"
            />
          </label>
          <label className="space-y-1 text-[12px]">
            <span className="text-[var(--text-secondary)]">단위 *</span>
            <select value={form.unit} onChange={(e) => patch({ unit: e.target.value })} className="select w-full">
              <option value="USD">USD ($)</option>
              <option value="credit">크레딧</option>
              <option value="KRW">KRW (원)</option>
              <option value="count">횟수 (초기화권)</option>
            </select>
          </label>
          <label className="space-y-1 text-[12px] sm:col-span-2">
            <span className="text-[var(--text-secondary)]">만료일 (선택 · KST)</span>
            <input
              type="date"
              value={form.expiresDate}
              onChange={(e) => patch({ expiresDate: e.target.value })}
              className="input w-full"
            />
          </label>
        </div>

        <div className="border-t border-[var(--border)] pt-3">
          <button
            type="button"
            onClick={() => patch({ showAdvanced: !form.showAdvanced })}
            className="flex items-center gap-1 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer bg-transparent border-0 p-0"
          >
            {form.showAdvanced ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            고급 조건 (종류 · 적용 범위 · 모델 · 지출 한도)
          </button>
          {form.showAdvanced && (
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">종류</span>
                <select value={form.kind} onChange={(e) => patch({ kind: e.target.value })} className="select w-full">
                  <option value="usage_credit">구독 추가 크레딧</option>
                  <option value="api_credit">API 선불 크레딧</option>
                  <option value="reset">한도 초기화권</option>
                </select>
              </label>
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">적용 범위</span>
                <select value={form.scope} onChange={(e) => patch({ scope: e.target.value })} className="select w-full">
                  <option value="subscription">구독 전체</option>
                  <option value="cloud">클라우드</option>
                  <option value="api">API</option>
                  <option value="five_hour">5시간 창</option>
                  <option value="weekly">주간 창</option>
                  <option value="model">특정 모델</option>
                </select>
              </label>
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">적용 모델 (선택)</span>
                <input value={form.model} onChange={(e) => patch({ model: e.target.value })} placeholder="예: claude-opus-4-6" className="input w-full" />
              </label>
              <label className="space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">남은 지출 한도</span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  value={form.spendRemaining}
                  onChange={(e) => patch({ spendRemaining: e.target.value })}
                  className="input w-full tabular"
                />
              </label>
            </div>
          )}
        </div>

        {error && <p className="text-[12px] text-[var(--low)]">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="btn">
            취소
          </button>
          <button type="submit" disabled={saving} className="btn btn-primary">
            {saving ? '저장 중…' : '저장'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
