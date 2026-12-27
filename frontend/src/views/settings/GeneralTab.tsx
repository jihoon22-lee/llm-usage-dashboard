import { useLayoutEffect, useState } from 'react';
import { api } from '../../lib/api';
import { ACCENTS, type AccentColor, type ThemeMode } from '../../lib/theme';
import type { ConfigResponse } from '../../lib/types';

export function GeneralTab({
  cfg,
  busy,
  runAction,
  themeMode,
  accent,
  onChangeTheme,
}: {
  cfg: ConfigResponse;
  busy: boolean;
  runAction: (fn: () => Promise<void>, okText: string) => Promise<void>;
  themeMode: ThemeMode;
  accent: AccentColor;
  onChangeTheme: (mode: ThemeMode, accent: AccentColor) => void;
}) {
  const [refreshSec, setRefreshSec] = useState('300');
  const [thresholds, setThresholds] = useState<Record<string, string>>({});
  const [valueAlertUsd, setValueAlertUsd] = useState('');

  useLayoutEffect(() => {
    setRefreshSec(String(cfg.refresh_seconds || 300));
    setThresholds(Object.fromEntries(Object.entries(cfg.thresholds || {}).map(([k, v]) => [k, String(v)])));
    setValueAlertUsd(cfg.value_alert_usd != null ? String(cfg.value_alert_usd) : '');
  }, [cfg]);

  const saveGeneral = () =>
    runAction(async () => {
      if (!Number.isInteger(Number(refreshSec))) throw new Error('갱신 주기는 정수로 입력하세요.');
      const th: Record<string, number> = {};
      for (const [k, v] of Object.entries(thresholds)) {
        if (v.trim() === '' || !Number.isInteger(Number(v))) throw new Error('임계값은 정수로 입력하세요.');
        th[k] = Number(v);
      }
      if (valueAlertUsd.trim() && !Number.isFinite(Number(valueAlertUsd))) throw new Error('알림 금액을 확인하세요.');
      await api('/api/config/general', {
        refresh_seconds: Number(refreshSec),
        thresholds: th,
        value_alert_usd: valueAlertUsd.trim() !== '' ? Number(valueAlertUsd) : null,
      });
    }, '일반 · 임계값 · 월 환산 알림 설정을 저장했습니다.');

  return (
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
        <p className="text-[12px] text-[var(--text-secondary)]">자동 갱신은 화면을 다시 조회하는 주기입니다. 로컬 수집과 제공사별 수신 주기는 별도로 동작합니다.</p>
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
        <button type="button" disabled={busy} onClick={() => void saveGeneral()} className="btn btn-primary h-8 text-[12px]">
          일반 설정 저장
        </button>
      </section>
    </div>
  );
}
