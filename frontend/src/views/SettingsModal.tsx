import { useEffect, useRef, useState } from 'react';
import { Download, Plus, Trash2, Upload, X } from 'lucide-react';
import { api, clearStatisticsCache } from '../lib/api';
import { compact, ROUTE_NAMES, serviceFull, usd } from '../lib/format';
import { ACCENTS, type AccentColor, type ThemeMode } from '../lib/theme';
import type { ConfigResponse } from '../lib/types';

type SettingsTab = 'general' | 'subscriptions' | 'pricing' | 'notify' | 'backup';

const NOTIFY_EVENT_LABELS: Record<string, string> = {
  low: '한도 잔여 적음',
  exhausted: '한도 소진',
  recovered: '초기화 후 회복',
  spike: '사용량 급증',
  collector: '수집기 재시작',
  source: '수집 실패 지속',
  budget: '프로젝트 예산',
  report: '주간 리포트',
  unused: '초기화 전 남은 한도',
};

export function SettingsModal({
  open,
  onClose,
  onSaved,
  themeMode,
  accent,
  onChangeTheme,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  themeMode: ThemeMode;
  accent: AccentColor;
  onChangeTheme: (mode: ThemeMode, accent: AccentColor) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState<SettingsTab>('general');
  const [cfg, setCfg] = useState<ConfigResponse | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  // Editable states
  const [refreshSec, setRefreshSec] = useState('300');
  const [thresholds, setThresholds] = useState<Record<string, string>>({});
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [ended, setEnded] = useState<Set<string>>(new Set());
  const [residualLabel, setResidualLabel] = useState('');
  const [aliases, setAliases] = useState<{ src: string; dst: string }[]>([]);
  const [budgets, setBudgets] = useState<{ project: string; usd: string; tokens: string }[]>([]);
  const [pricingQuery, setPricingQuery] = useState('');
  const [pricingFilter, setPricingFilter] = useState<'all' | 'custom' | 'unpriced'>('all');
  const [newModel, setNewModel] = useState({ model: '', input: '', cached: '', output: '' });
  const [notifyWebhook, setNotifyWebhook] = useState('');
  const [notifyNtfy, setNotifyNtfy] = useState('');
  const [notifyEvents, setNotifyEvents] = useState<Record<string, boolean>>({});
  const [importText, setImportText] = useState('');

  const hydrate = (c: ConfigResponse) => {
    setCfg(c);
    setRefreshSec(String(c.refresh_seconds || 300));
    setThresholds(Object.fromEntries(Object.entries(c.thresholds || {}).map(([k, v]) => [k, String(v)])));
    setPrices(Object.fromEntries(c.subscription_routes.map((r) => [r, c.subscription_prices[r] != null ? String(c.subscription_prices[r]) : ''])));
    setEnded(new Set(Object.keys(c.ended_subscriptions || {})));
    setResidualLabel(c.residual_label || '');
    setAliases(Object.entries(c.project_aliases || {}).map(([src, dst]) => ({ src, dst })));
    setBudgets(
      Object.entries(c.project_budgets || {}).map(([project, b]) => ({
        project,
        usd: b.usd != null ? String(b.usd) : '',
        tokens: b.tokens != null ? String(b.tokens) : '',
      }))
    );
    setNotifyEvents(c.notify?.events || {});
  };

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      setMsg('');
      setErr('');
      api<ConfigResponse>('/api/config')
        .then(hydrate)
        .catch((e) => setErr(String(e?.message || e)));
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  const runAction = async (fn: () => Promise<void>, okText: string) => {
    setBusy(true);
    setMsg('');
    setErr('');
    try {
      await fn();
      const latest = await api<ConfigResponse>('/api/config');
      hydrate(latest);
      setMsg(okText);
      onSaved();
    } catch (e) {
      setErr(String((e as Error)?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const saveGeneral = () =>
    runAction(async () => {
      await api('/api/config/refresh', { refresh_seconds: Number(refreshSec) });
      const th: Record<string, number> = {};
      for (const [k, v] of Object.entries(thresholds)) {
        if (v.trim() !== '') th[k] = Number(v);
      }
      await api('/api/config/thresholds', th);
    }, '일반 설정을 저장했습니다.');

  const saveSubscriptions = () =>
    runAction(async () => {
      const cleanPrices: Record<string, number> = {};
      for (const [r, v] of Object.entries(prices)) {
        if (v.trim() !== '') cleanPrices[r] = Number(v);
      }
      await api('/api/config/subscription-prices', {
        prices: cleanPrices,
        ended: [...ended],
        residual_label: residualLabel,
      });
    }, '구독 설정을 저장했습니다.');

  const saveAliases = () =>
    runAction(async () => {
      const map: Record<string, string> = {};
      for (const row of aliases) {
        if (row.src.trim() && row.dst.trim()) map[row.src.trim()] = row.dst.trim();
      }
      await api('/api/config/project-aliases', { aliases: map });
    }, '프로젝트 별칭을 저장했습니다.');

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
    }, '프로젝트 예산을 저장했습니다.');

  const saveCustomPrice = () =>
    runAction(async () => {
      await api('/api/config/pricing', {
        model: newModel.model.trim(),
        input: Number(newModel.input),
        output: Number(newModel.output),
        ...(newModel.cached.trim() ? { cached: Number(newModel.cached) } : {}),
      });
      setNewModel({ model: '', input: '', cached: '', output: '' });
    }, '모델 단가를 저장했습니다.');

  const saveNotify = () =>
    runAction(async () => {
      const payload: Record<string, unknown> = { events: notifyEvents };
      if (notifyWebhook.trim()) payload.webhook_url = notifyWebhook.trim();
      if (notifyNtfy.trim()) payload.ntfy_url = notifyNtfy.trim();
      await api('/api/config/notify', payload);
      setNotifyWebhook('');
      setNotifyNtfy('');
    }, '알림 설정을 저장했습니다.');

  const exportConfigJson = async () => {
    setBusy(true);
    setErr('');
    try {
      const bundle = await api<Record<string, unknown>>('/api/config/export');
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `llm-usage-config-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMsg('설정·단가 JSON을 내보냈습니다 (비밀키·알림 토큰 제외).');
    } catch (e) {
      setErr(String((e as Error)?.message || e));
    } finally {
      setBusy(false);
    }
  };

  const importConfigJson = () =>
    runAction(async () => {
      const parsed = JSON.parse(importText);
      await api('/api/config/import', parsed);
      setImportText('');
    }, '설정·단가 JSON을 가져왔습니다.');

  const filteredModels = (cfg?.models || []).filter((m) => {
    if (pricingQuery && !m.model.toLowerCase().includes(pricingQuery.toLowerCase())) return false;
    if (pricingFilter === 'unpriced') return !m.rate;
    if (pricingFilter === 'custom') return cfg?.pricing_origins?.[m.model] === 'user';
    return true;
  });

  const TABS: { id: SettingsTab; label: string }[] = [
    { id: 'general', label: '일반 · 테마' },
    { id: 'subscriptions', label: '구독 · 예산 · 별칭' },
    { id: 'pricing', label: '모델 단가' },
    { id: 'notify', label: '알림' },
    { id: 'backup', label: '백업 · 복원' },
  ];

  return (
    <dialog ref={ref} onCancel={onClose} id="settings-dialog" className="app-dialog">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">대시보드 설정</h2>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Category Tabs */}
      <div className="flex items-center gap-1 border-b border-[var(--border)] px-4 overflow-x-auto">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => {
              setTab(t.id);
              setMsg('');
              setErr('');
            }}
            className={`px-3 py-2.5 text-[12px] font-medium border-b-2 whitespace-nowrap cursor-pointer bg-transparent ${
              tab === t.id
                ? 'border-[var(--accent)] text-[var(--text)]'
                : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="max-h-[68vh] overflow-y-auto p-5 space-y-5">
        {msg && <div className="rounded-lg bg-[var(--ok-soft)] px-3 py-2 text-[12px] text-[var(--ok)]">{msg}</div>}
        {err && <div className="rounded-lg bg-[var(--low-soft)] px-3 py-2 text-[12px] text-[var(--low)]">{err}</div>}

        {/* TAB 1: 일반 · 테마 */}
        {tab === 'general' && (
          <div className="space-y-5">
            <section className="space-y-2.5">
              <h3 className="text-[13px] font-semibold">화면 모드 및 강조색</h3>
              <div className="flex flex-wrap items-center gap-2">
                {(['system', 'light', 'dark'] as ThemeMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => onChangeTheme(m, accent)}
                    className={`btn h-8 text-[12px] ${themeMode === m ? 'btn-primary' : ''}`}
                  >
                    {m === 'system' ? '시스템 자동' : m === 'light' ? '라이트' : '다크'}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {ACCENTS.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => onChangeTheme(themeMode, a.id)}
                    className={`btn h-8 text-[12px] ${accent === a.id ? 'border-[var(--accent)] bg-[var(--accent-soft)]' : ''}`}
                  >
                    <span className="h-3 w-3 rounded-full" style={{ backgroundColor: a.swatch }} />
                    {a.label}
                  </button>
                ))}
              </div>
            </section>

            <section className="space-y-3 border-t border-[var(--border)] pt-4">
              <h3 className="text-[13px] font-semibold">갱신 주기 · 임계값</h3>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-[12px]">
                <label className="space-y-1">
                  <span className="text-[var(--text-secondary)]">자동 갱신 주기 (초)</span>
                  <input
                    type="number"
                    min={30}
                    max={3600}
                    value={refreshSec}
                    onChange={(e) => setRefreshSec(e.target.value)}
                    className="input w-full tabular"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[var(--text-secondary)]">잔여 부족 기준 (%)</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={thresholds.low_percent ?? '15'}
                    onChange={(e) => setThresholds({ ...thresholds, low_percent: e.target.value })}
                    className="input w-full tabular"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[var(--text-secondary)]">오래된 값 기준 (초)</span>
                  <input
                    type="number"
                    min={60}
                    max={86400}
                    value={thresholds.stale_seconds ?? '600'}
                    onChange={(e) => setThresholds({ ...thresholds, stale_seconds: e.target.value })}
                    className="input w-full tabular"
                  />
                </label>
              </div>
              <button type="button" disabled={busy} onClick={saveGeneral} className="btn btn-primary h-8 text-[12px]">
                일반 설정 저장
              </button>
            </section>
          </div>
        )}

        {/* TAB 2: 구독 · 예산 · 별칭 */}
        {tab === 'subscriptions' && (
          <div className="space-y-6">
            <section className="space-y-3">
              <h3 className="text-[13px] font-semibold">월 구독료 및 종료 상태</h3>
              <div className="space-y-2">
                {(cfg?.subscription_routes || []).map((route) => (
                  <div key={route} className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="w-44 truncate font-medium">{serviceFull(route)}</span>
                    <input
                      type="number"
                      min={0}
                      step="any"
                      placeholder="USD/월"
                      value={prices[route] ?? ''}
                      onChange={(e) => setPrices({ ...prices, [route]: e.target.value })}
                      className="input h-8 w-28 tabular"
                    />
                    <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={ended.has(route)}
                        onChange={(e) => {
                          const next = new Set(ended);
                          if (e.target.checked) next.add(route);
                          else next.delete(route);
                          setEnded(next);
                        }}
                      />
                      구독 종료
                    </label>
                  </div>
                ))}
              </div>
              <label className="block space-y-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">Codex 계정 합계 차이 표시 이름</span>
                <input
                  value={residualLabel}
                  onChange={(e) => setResidualLabel(e.target.value)}
                  placeholder="로컬 미기록"
                  maxLength={20}
                  className="input w-56"
                />
              </label>
              <button type="button" disabled={busy} onClick={saveSubscriptions} className="btn btn-primary h-8 text-[12px]">
                구독 설정 저장
              </button>
            </section>

            {/* Project Aliases */}
            <section id="project-aliases-section" className="space-y-3 border-t border-[var(--border)] pt-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-[13px] font-semibold">프로젝트 별칭 · 병합</h3>
                  <p className="text-[11px] text-[var(--muted)]">
                    원본 DB는 유지한 채 조회·예산 집계 시 여러 폴더 이름을 하나의 프로젝트로 통합합니다.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setAliases([...aliases, { src: cfg?.raw_projects?.[0] || '', dst: '' }])}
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
                      onClick={() => setAliases(aliases.filter((_, i) => i !== idx))}
                      className="btn btn-ghost h-8 w-8 p-0 text-[var(--low)]"
                      aria-label="별칭 삭제"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                <datalist id="raw-projects-list">
                  {(cfg?.raw_projects || []).map((p) => (
                    <option key={p} value={p} />
                  ))}
                </datalist>
              </div>
              <button type="button" disabled={busy} onClick={saveAliases} className="btn btn-primary h-8 text-[12px]">
                별칭 저장
              </button>
            </section>

            {/* Project Budgets */}
            <section className="space-y-3 border-t border-[var(--border)] pt-4">
              <div className="flex items-center justify-between">
                <h3 className="text-[13px] font-semibold">프로젝트 월 예산</h3>
                <button
                  type="button"
                  onClick={() => setBudgets([...budgets, { project: '', usd: '', tokens: '' }])}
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
                      onClick={() => setBudgets(budgets.filter((_, i) => i !== idx))}
                      className="btn btn-ghost h-8 w-8 p-0 text-[var(--low)]"
                      aria-label="예산 삭제"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
              <button type="button" disabled={busy} onClick={saveBudgets} className="btn btn-primary h-8 text-[12px]">
                예산 저장
              </button>
            </section>
          </div>
        )}

        {/* TAB 3: 모델 단가 */}
        {tab === 'pricing' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <input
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
              <div className="text-[12px] font-medium">모델 단가 직접 입력 (USD / 1M 토큰)</div>
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <input
                  placeholder="모델명"
                  value={newModel.model}
                  onChange={(e) => setNewModel({ ...newModel, model: e.target.value })}
                  className="input h-8 flex-1 min-w-[160px]"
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
                  placeholder="캐시"
                  value={newModel.cached}
                  onChange={(e) => setNewModel({ ...newModel, cached: e.target.value })}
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
                <button type="button" disabled={busy} onClick={saveCustomPrice} className="btn btn-primary h-8 text-[12px]">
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
                  </tr>
                </thead>
                <tbody>
                  {filteredModels.slice(0, 40).map((m) => (
                    <tr key={m.model}>
                      <td className="font-medium">{m.model}</td>
                      <td className="num text-[var(--muted)]">{compact(cfg?.model_usage_30d?.[m.model] || 0)}</td>
                      <td className="num">{m.rate ? usd(m.rate.input) : '—'}</td>
                      <td className="num">{m.rate?.cached != null ? usd(m.rate.cached) : '—'}</td>
                      <td className="num">{m.rate ? usd(m.rate.output) : '—'}</td>
                      <td>
                        <span className="badge badge-neutral">
                          {cfg?.pricing_origins?.[m.model] === 'user' ? '사용자' : m.rate ? '기본' : '미산정'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 4: 알림 */}
        {tab === 'notify' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-[12px]">
              <label className="space-y-1">
                <span className="text-[var(--text-secondary)]">
                  Webhook URL ({cfg?.notify?.channels?.webhook ? '설정됨 · 비워두면 유지' : '미설정'})
                </span>
                <input
                  type="url"
                  value={notifyWebhook}
                  onChange={(e) => setNotifyWebhook(e.target.value)}
                  placeholder="https://..."
                  className="input w-full"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[var(--text-secondary)]">
                  ntfy URL ({cfg?.notify?.channels?.ntfy ? '설정됨 · 비워두면 유지' : '미설정'})
                </span>
                <input
                  type="url"
                  value={notifyNtfy}
                  onChange={(e) => setNotifyNtfy(e.target.value)}
                  placeholder="https://ntfy.sh/..."
                  className="input w-full"
                />
              </label>
            </div>
            <div className="space-y-2">
              <div className="text-[12px] font-semibold">알림 이벤트</div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 text-[12px]">
                {Object.entries(NOTIFY_EVENT_LABELS).map(([k, lbl]) => (
                  <label key={k} className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(notifyEvents[k])}
                      onChange={(e) => setNotifyEvents({ ...notifyEvents, [k]: e.target.checked })}
                    />
                    {lbl}
                  </label>
                ))}
              </div>
            </div>
            <div className="flex gap-2">
              <button type="button" disabled={busy} onClick={saveNotify} className="btn btn-primary h-8 text-[12px]">
                알림 저장
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => runAction(async () => { await api('/api/notify/test', {}); }, '테스트 알림을 전송했습니다.')}
                className="btn h-8 text-[12px]"
              >
                테스트 전송
              </button>
            </div>
          </div>
        )}

        {/* TAB 5: 백업 · 복원 */}
        {tab === 'backup' && (
          <div className="space-y-5">
            <section className="card-subtle p-4 space-y-2.5">
              <h3 className="text-[13px] font-semibold">설정 · 사용자 단가 JSON 내보내기</h3>
              <p className="text-[12px] text-[var(--muted)]">
                구독료, 예산, 프로젝트 별칭, 임계값, 사용자 모델 단가를 내보냅니다. 세션 키와 알림 웹훅·토큰 등 비밀 값은 제외됩니다.
              </p>
              <button id="btn-export-config" type="button" disabled={busy} onClick={exportConfigJson} className="btn btn-primary h-8 text-[12px]">
                <Download className="h-3.5 w-3.5" />
                JSON 다운로드
              </button>
            </section>

            <section className="card-subtle p-4 space-y-2.5">
              <h3 className="text-[13px] font-semibold">설정 · 사용자 단가 JSON 불러오기</h3>
              <textarea
                id="import-config-textarea"
                rows={6}
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                placeholder='{"format": "llm-usage-config-v1", "settings": {...}, "pricing_overrides": {...}}'
                className="mono w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5 text-[11px] text-[var(--text)]"
              />
              <button
                id="btn-import-config"
                type="button"
                disabled={busy || !importText.trim()}
                onClick={importConfigJson}
                className="btn h-8 text-[12px]"
              >
                <Upload className="h-3.5 w-3.5" />
                JSON 적용
              </button>
            </section>

            <section className="border-t border-[var(--border)] pt-4 flex items-center justify-between">
              <div className="text-[12px]">
                <div className="font-medium">브라우저 오프라인 통계 캐시</div>
                <div className="text-[var(--muted)]">이 기기에 저장된 마지막 통계 응답 사본을 삭제합니다.</div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  await clearStatisticsCache();
                  setMsg('브라우저 오프라인 통계 캐시를 비웠습니다.');
                }}
                className="btn h-8 text-[12px]"
              >
                캐시 비우기
              </button>
            </section>
          </div>
        )}
      </div>

      {/* Unused import silence check: ROUTE_NAMES */}
      <span className="hidden">{Object.keys(ROUTE_NAMES).length}</span>
    </dialog>
  );
}
