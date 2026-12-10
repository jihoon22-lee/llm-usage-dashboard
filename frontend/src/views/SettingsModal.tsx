import { useEffect, useRef, useState } from 'react';
import { Download, Eye, EyeOff, Pencil, Plus, RotateCcw, Trash2, Upload, X } from 'lucide-react';
import { api, clearStatisticsCache } from '../lib/api';
import { compact, formatDateTimeKst, serviceFull, usd } from '../lib/format';
import { ACCENTS, type AccentColor, type ThemeMode } from '../lib/theme';
import type { ConfigResponse } from '../lib/types';

export type SettingsTab = 'general' | 'subscriptions' | 'pricing' | 'notify' | 'backup';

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
  daily: '일일 요약',
};

export function SettingsModal({
  open,
  initialTab,
  onClose,
  onSaved,
  themeMode,
  accent,
  onChangeTheme,
}: {
  open: boolean;
  initialTab?: SettingsTab;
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
  const [loadAttempt, setLoadAttempt] = useState(0);

  // General & thresholds
  const [refreshSec, setRefreshSec] = useState('300');
  const [thresholds, setThresholds] = useState<Record<string, string>>({});
  const [valueAlertUsd, setValueAlertUsd] = useState('');

  // Subscriptions, account names, price effective mode
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [effectiveMode, setEffectiveMode] = useState<'now' | 'at' | 'correct' | 'all'>('now');
  const [effectiveAt, setEffectiveAt] = useState('');
  const [claudeNames, setClaudeNames] = useState<Record<string, string>>({});
  const [antigravityNames, setAntigravityNames] = useState<Record<string, string>>({});
  const [ended, setEnded] = useState<Set<string>>(new Set());
  const [residualLabel, setResidualLabel] = useState('');
  const [aliases, setAliases] = useState<{ src: string; dst: string }[]>([]);
  const [budgets, setBudgets] = useState<{ project: string; usd: string; tokens: string }[]>([]);

  // Pricing
  const [pricingQuery, setPricingQuery] = useState('');
  const [pricingFilter, setPricingFilter] = useState<'all' | 'custom' | 'unpriced'>('all');
  const [newModel, setNewModel] = useState({ model: '', input: '', cached: '', cache_write: '', output: '' });

  // Notify (Webhook, ntfy, Telegram, Quiet hours)
  const [notifyWebhook, setNotifyWebhook] = useState('');
  const [notifyNtfy, setNotifyNtfy] = useState('');
  const [notifyTelegramToken, setNotifyTelegramToken] = useState('');
  const [notifyTelegramChat, setNotifyTelegramChat] = useState('');
  const [notifyEvents, setNotifyEvents] = useState<Record<string, boolean>>({});
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState('23');
  const [quietEnd, setQuietEnd] = useState('8');

  // Backup / Import
  const [importText, setImportText] = useState('');

  const hydrate = (c: ConfigResponse) => {
    setCfg(c);
    setRefreshSec(String(c.refresh_seconds || 300));
    setThresholds(Object.fromEntries(Object.entries(c.thresholds || {}).map(([k, v]) => [k, String(v)])));
    setValueAlertUsd(c.value_alert_usd != null ? String(c.value_alert_usd) : '');
    setPrices(
      Object.fromEntries(
        c.subscription_routes.map((r) => [r, c.subscription_prices[r] != null ? String(c.subscription_prices[r]) : ''])
      )
    );
    setClaudeNames(
      Object.fromEntries(
        (c.claude_accounts || []).map((a) => [a.route, c.claude_account_names?.[a.route] || ''])
      )
    );
    setAntigravityNames(
      Object.fromEntries(
        (c.antigravity_accounts || []).map((a) => [a.route, c.antigravity_account_names?.[a.route] || ''])
      )
    );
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
    if (Array.isArray(c.notify?.quiet) && c.notify.quiet.length === 2) {
      setQuietEnabled(true);
      setQuietStart(String(c.notify.quiet[0]));
      setQuietEnd(String(c.notify.quiet[1]));
    } else {
      setQuietEnabled(false);
    }
  };

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      if (initialTab) setTab(initialTab);
      if (!dialog.open) dialog.showModal();
      setMsg('');
      setErr('');
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setCfg(null);
    setErr('');
    api<ConfigResponse>('/api/config', undefined, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) hydrate(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setErr(String(e?.message || e));
      });
    return () => controller.abort();
  }, [open, loadAttempt]);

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
      await api('/api/config/value-alert', {
        value_alert_usd: valueAlertUsd.trim() !== '' ? Number(valueAlertUsd) : null,
      });
    }, '일반 · 임계값 · 월 환산 알림 설정을 저장했습니다.');

  const saveSubscriptions = () =>
    runAction(async () => {
      const cleanPrices: Record<string, number> = {};
      for (const [r, v] of Object.entries(prices)) {
        if (v.trim() !== '') cleanPrices[r] = Number(v);
      }
      const body: Record<string, unknown> = {
        prices: cleanPrices,
        ended: [...ended],
        residual_label: residualLabel,
        effective: effectiveMode,
        names: claudeNames,
        antigravity_names: antigravityNames,
      };
      if (effectiveMode === 'at' && effectiveAt) {
        body.effective_at = new Date(effectiveAt).getTime() / 1000;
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
      const model = newModel.model.trim();
      const existing = cfg?.models.find((m) => m.model === model)?.rate || cfg?.pricing[model];
      if (!existing && (!newModel.input.trim() || !newModel.output.trim())) {
        throw new Error('새 모델은 입력·출력 단가를 모두 입력하세요.');
      }
      await api('/api/config/pricing', {
        model,
        ...(newModel.input.trim() ? { input: Number(newModel.input) } : {}),
        ...(newModel.output.trim() ? { output: Number(newModel.output) } : {}),
        ...(newModel.cached.trim() ? { cached: Number(newModel.cached) } : {}),
        ...(newModel.cache_write.trim() ? { cache_write: Number(newModel.cache_write) } : {}),
      });
      setNewModel({ model: '', input: '', cached: '', cache_write: '', output: '' });
    }, '모델 단가를 저장했습니다.');

  const resetModelPrice = (model: string) =>
    runAction(async () => {
      await api('/api/config/pricing', { model, delete: true });
    }, `${model} 단가를 기본값으로 복원했습니다.`);

  const toggleHideModelPrice = (model: string, hide: boolean) =>
    runAction(async () => {
      await api('/api/config/pricing', hide ? { model, hide: true } : { model, unhide: true });
    }, hide ? `${model} 단가를 숨겼습니다.` : `${model} 단가 숨김을 해제했습니다.`);

  const saveNotify = () =>
    runAction(async () => {
      const payload: Record<string, unknown> = {
        events: notifyEvents,
        quiet: quietEnabled ? [Number(quietStart), Number(quietEnd)] : null,
      };
      if (notifyWebhook.trim()) payload.webhook_url = notifyWebhook.trim();
      if (notifyNtfy.trim()) payload.ntfy_url = notifyNtfy.trim();
      if (notifyTelegramToken.trim()) payload.telegram_token = notifyTelegramToken.trim();
      if (notifyTelegramChat.trim()) payload.telegram_chat = notifyTelegramChat.trim();
      await api('/api/config/notify', payload);
      setNotifyWebhook('');
      setNotifyNtfy('');
      setNotifyTelegramToken('');
      setNotifyTelegramChat('');
    }, '알림 설정을 저장했습니다.');

  const clearNotifyChannel = (channel: 'webhook' | 'ntfy' | 'telegram') =>
    runAction(async () => {
      const payload: Record<string, string> =
        channel === 'webhook'
          ? { webhook_url: '' }
          : channel === 'ntfy'
            ? { ntfy_url: '' }
            : { telegram_token: '', telegram_chat: '' };
      await api('/api/config/notify', payload);
    }, `${channel} 채널 설정을 해제했습니다.`);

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

  const priceHistoryEntries = Object.entries(cfg?.subscription_price_history || {}).filter(
    ([, v]) => Array.isArray(v) && v.length > 0
  );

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
              if (cfg) setErr('');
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

        {!cfg && (err ? (
          <button type="button" className="btn" onClick={() => setLoadAttempt((n) => n + 1)}>설정 다시 불러오기</button>
        ) : <p role="status">설정을 불러오는 중입니다.</p>)}
        {/* TAB 1: 일반 · 테마 */}
        {cfg && tab === 'general' && (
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
              <h3 className="text-[13px] font-semibold">갱신 주기 · 임계값 · 월 환산 경고</h3>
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
                <label className="space-y-1">
                  <span className="text-[var(--text-secondary)]">미관측 숨김 기간 (일)</span>
                  <input
                    type="number"
                    min={1}
                    max={90}
                    value={thresholds.quota_hide_days ?? '7'}
                    onChange={(e) => setThresholds({ ...thresholds, quota_hide_days: e.target.value })}
                    className="input w-full tabular"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[var(--text-secondary)]">한도 이력 보관 (일)</span>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={thresholds.retention_days ?? '30'}
                    onChange={(e) => setThresholds({ ...thresholds, retention_days: e.target.value })}
                    className="input w-full tabular"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[var(--text-secondary)]">월 환산 가치 경고 (USD)</span>
                  <input
                    type="number"
                    min={0}
                    step="any"
                    placeholder="비워두면 꺼짐"
                    value={valueAlertUsd}
                    onChange={(e) => setValueAlertUsd(e.target.value)}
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

        {/* TAB 2: 구독 · 계정 · 예산 */}
        {cfg && tab === 'subscriptions' && (
          <div className="space-y-6">
            <section className="space-y-3">
              <h3 className="text-[13px] font-semibold">월 구독료 · 종료 상태 · 적용 시점</h3>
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

              {/* Price Effective Mode */}
              <div className="flex flex-wrap items-center gap-2 pt-1 text-[12px]">
                <span className="text-[var(--text-secondary)]">가격 변경 적용 시점:</span>
                <select
                  aria-label="가격 변경 적용 시점"
                  value={effectiveMode}
                  onChange={(e) => setEffectiveMode(e.target.value as 'now' | 'at' | 'correct' | 'all')}
                  className="select h-8 text-[12px]"
                >
                  <option value="now">지금부터 (플랜 변경)</option>
                  <option value="at">지정 시각부터</option>
                  <option value="correct">현재 가격 오타 수정</option>
                  <option value="all">전체 기간에 적용</option>
                </select>
                {effectiveMode === 'at' && (
                  <input
                    type="datetime-local"
                    value={effectiveAt}
                    onChange={(e) => setEffectiveAt(e.target.value)}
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

              {/* Claude Account Display Names */}
              {(cfg?.claude_accounts || []).length > 0 && (
                <div className="space-y-2 border-t border-[var(--border)] pt-3">
                  <h4 className="text-[12px] font-semibold">Claude 계정 표시 이름</h4>
                  <div className="space-y-1.5">
                    {(cfg?.claude_accounts || []).map((a) => (
                      <div key={a.route} className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="w-44 truncate mono text-[11px] text-[var(--muted)]">{a.route}</span>
                        <input
                          value={claudeNames[a.route] ?? ''}
                          onChange={(e) => setClaudeNames({ ...claudeNames, [a.route]: e.target.value })}
                          placeholder={a.label || '표시 이름 (최대 40자)'}
                          maxLength={40}
                          className="input h-8 w-52"
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Antigravity Account Display Names */}
              {(cfg?.antigravity_accounts || []).length > 0 && (
                <div className="space-y-2 border-t border-[var(--border)] pt-3">
                  <h4 className="text-[12px] font-semibold">Antigravity 계정 표시 이름</h4>
                  <div className="space-y-1.5">
                    {(cfg?.antigravity_accounts || []).map((a) => (
                      <div key={a.route} className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="w-44 truncate mono text-[11px] text-[var(--muted)]">{a.route}</span>
                        <input
                          value={antigravityNames[a.route] ?? ''}
                          onChange={(e) => setAntigravityNames({ ...antigravityNames, [a.route]: e.target.value })}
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
                  value={residualLabel}
                  onChange={(e) => setResidualLabel(e.target.value)}
                  placeholder="로컬 미기록"
                  maxLength={20}
                  className="input w-56"
                />
              </label>
              <button type="button" disabled={busy} onClick={saveSubscriptions} className="btn btn-primary h-8 text-[12px]">
                구독 · 계정 설정 저장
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
                      onChange={(e) =>
                        setAliases(aliases.map((a, i) => (i === idx ? { ...a, src: e.target.value } : a)))
                      }
                      className="input h-8 flex-1"
                    />
                    <span className="text-[var(--muted)]">→</span>
                    <input
                      placeholder="통합 프로젝트명"
                      value={row.dst}
                      onChange={(e) =>
                        setAliases(aliases.map((a, i) => (i === idx ? { ...a, dst: e.target.value } : a)))
                      }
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
                      onChange={(e) =>
                        setBudgets(budgets.map((b, i) => (i === idx ? { ...b, project: e.target.value } : b)))
                      }
                      className="input h-8 flex-1 min-w-[140px]"
                    />
                    <input
                      type="number"
                      step="any"
                      placeholder="USD"
                      value={row.usd}
                      onChange={(e) =>
                        setBudgets(budgets.map((b, i) => (i === idx ? { ...b, usd: e.target.value } : b)))
                      }
                      className="input h-8 w-24 tabular"
                    />
                    <input
                      type="number"
                      placeholder="토큰"
                      value={row.tokens}
                      onChange={(e) =>
                        setBudgets(budgets.map((b, i) => (i === idx ? { ...b, tokens: e.target.value } : b)))
                      }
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

        {/* TAB 3: 모델 단가 (with per-row edit / reset / hide-unhide) */}
        {cfg && tab === 'pricing' && (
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
                    <th className="num">작업</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredModels.slice(0, 50).map((m) => {
                    const origin = cfg?.pricing_origins?.[m.model];
                    const isUser = origin === 'user';
                    const isHidden = origin === 'hidden' || (!m.rate && cfg?.pricing_builtin?.includes(m.model));
                    return (
                      <tr key={m.model}>
                        <td className="font-medium">{m.model}</td>
                        <td className="num text-[var(--muted)]">{compact(cfg?.model_usage_30d?.[m.model] || 0)}</td>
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
                                onClick={() => resetModelPrice(m.model)}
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
                              onClick={() => toggleHideModelPrice(m.model, !isHidden)}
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
        )}

        {/* TAB 4: 알림 (Webhook + ntfy + Telegram + Quiet hours + Channel clear) */}
        {cfg && tab === 'notify' && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-[12px]">
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--text-secondary)]">
                    Webhook URL ({cfg?.notify?.channels?.webhook ? `설정됨: ${cfg.notify.channels.webhook}` : '미설정'})
                  </span>
                  {cfg?.notify?.channels?.webhook && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => clearNotifyChannel('webhook')}
                      className="text-[11px] text-[var(--low)] hover:underline cursor-pointer bg-transparent border-0 p-0"
                    >
                      해제
                    </button>
                  )}
                </div>
                <input
                  type="url"
                  value={notifyWebhook}
                  onChange={(e) => setNotifyWebhook(e.target.value)}
                  placeholder="https://... (비워두면 유지)"
                  className="input w-full"
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--text-secondary)]">
                    ntfy URL ({cfg?.notify?.channels?.ntfy ? `설정됨: ${cfg.notify.channels.ntfy}` : '미설정'})
                  </span>
                  {cfg?.notify?.channels?.ntfy && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => clearNotifyChannel('ntfy')}
                      className="text-[11px] text-[var(--low)] hover:underline cursor-pointer bg-transparent border-0 p-0"
                    >
                      해제
                    </button>
                  )}
                </div>
                <input
                  type="url"
                  value={notifyNtfy}
                  onChange={(e) => setNotifyNtfy(e.target.value)}
                  placeholder="https://ntfy.sh/... (비워두면 유지)"
                  className="input w-full"
                />
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--text-secondary)]">
                    Telegram 봇 토큰 ({cfg?.notify?.channels?.telegram ? '설정됨' : '미설정'})
                  </span>
                  {cfg?.notify?.channels?.telegram && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => clearNotifyChannel('telegram')}
                      className="text-[11px] text-[var(--low)] hover:underline cursor-pointer bg-transparent border-0 p-0"
                    >
                      해제
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  value={notifyTelegramToken}
                  onChange={(e) => setNotifyTelegramToken(e.target.value)}
                  placeholder="123456:ABC... (비워두면 유지)"
                  className="input w-full"
                />
              </div>

              <label className="space-y-1">
                <span className="text-[var(--text-secondary)]">Telegram 채팅 ID</span>
                <input
                  value={notifyTelegramChat}
                  onChange={(e) => setNotifyTelegramChat(e.target.value)}
                  placeholder="예: 123456789 (비워두면 유지)"
                  className="input w-full tabular"
                />
              </label>
            </div>

            {/* Quiet hours */}
            <div className="card-subtle p-3 space-y-2 text-[12px]">
              <label className="inline-flex items-center gap-2 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={quietEnabled}
                  onChange={(e) => setQuietEnabled(e.target.checked)}
                />
                방해 금지 시간 사용 (KST, 해당 시간 알림은 보류 후 요약 전송)
              </label>
              {quietEnabled && (
                <div className="flex items-center gap-2 pl-5">
                  <select
                    aria-label="방해 금지 시작 시"
                    value={quietStart}
                    onChange={(e) => setQuietStart(e.target.value)}
                    className="select h-8 text-[12px]"
                  >
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h} value={String(h)}>
                        {String(h).padStart(2, '0')}시
                      </option>
                    ))}
                  </select>
                  <span className="text-[var(--muted)]">~</span>
                  <select
                    aria-label="방해 금지 종료 시"
                    value={quietEnd}
                    onChange={(e) => setQuietEnd(e.target.value)}
                    className="select h-8 text-[12px]"
                  >
                    {Array.from({ length: 24 }, (_, h) => (
                      <option key={h} value={String(h)}>
                        {String(h).padStart(2, '0')}시
                      </option>
                    ))}
                  </select>
                </div>
              )}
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
                onClick={() =>
                  runAction(async () => {
                    await api('/api/notify/test', {});
                  }, '테스트 알림을 전송했습니다.')
                }
                className="btn h-8 text-[12px]"
              >
                테스트 전송
              </button>
            </div>
          </div>
        )}

        {/* TAB 5: 백업 · 복원 */}
        {cfg && tab === 'backup' && (
          <div className="space-y-5">
            <section className="card-subtle p-4 space-y-2.5">
              <h3 className="text-[13px] font-semibold">설정 · 사용자 단가 JSON 내보내기</h3>
              <p className="text-[12px] text-[var(--muted)]">
                구독료, 예산, 프로젝트 별칭, 임계값, 사용자 모델 단가를 내보냅니다. 세션 키와 알림 웹훅·토큰 등 비밀 값은 제외됩니다.
              </p>
              <button
                id="btn-export-config"
                type="button"
                disabled={busy}
                onClick={exportConfigJson}
                className="btn btn-primary h-8 text-[12px]"
              >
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
    </dialog>
  );
}
