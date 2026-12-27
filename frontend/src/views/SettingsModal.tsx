import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../lib/api';
import type { AccentColor, ThemeMode } from '../lib/theme';
import type { ConfigResponse } from '../lib/types';
import { BackupTab } from './settings/BackupTab';
import { GeneralTab } from './settings/GeneralTab';
import { NotifyTab } from './settings/NotifyTab';
import { PricingTab } from './settings/PricingTab';
import { SubscriptionsTab } from './settings/SubscriptionsTab';

export type SettingsTab = 'general' | 'subscriptions' | 'pricing' | 'notify' | 'backup';

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'general', label: '일반 · 테마' },
  { id: 'subscriptions', label: '구독 · 예산 · 별칭' },
  { id: 'pricing', label: '모델 단가' },
  { id: 'notify', label: '알림' },
  { id: 'backup', label: '백업 · 복원' },
];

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
  const [edited, setEdited] = useState<string[]>([]);
  const dirty = edited.length > 0;
  const markEdited = (element: HTMLElement) => {
    if (element.closest('[data-no-edit]')) return;
    const group = element.closest<HTMLElement>('[data-edit-group]')?.dataset.editGroup || tab;
    setEdited((groups) => (groups.includes(group) ? groups : [...groups, group]));
  };
  const canLeave = () => {
    if (busy || (dirty && !window.confirm('저장하지 않은 변경사항을 버리시겠습니까?'))) return false;
    setEdited([]);
    return true;
  };
  const close = () => {
    if (canLeave()) onClose();
  };

  useEffect(() => {
    if (!open || (!busy && !dirty)) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [open, busy, dirty]);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open) {
      setEdited([]);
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
        if (!controller.signal.aborted) setCfg(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setErr(String(e?.message || e));
      });
    return () => controller.abort();
  }, [open, loadAttempt]);

  const runAction = async (fn: () => Promise<void>, okText: string, group: string = tab) => {
    setBusy(true);
    setMsg('');
    setErr('');
    try {
      await fn();
      if (group === 'test') {
        setMsg(okText);
        return;
      }
      onSaved();
      try {
        const latest = await api<ConfigResponse>('/api/config');
        setCfg(latest);
      } catch {
        setErr('설정은 저장했지만 새 값을 불러오지 못했습니다. 다시 열어 확인하세요.');
      }
      setEdited((groups) => groups.filter((key) => key !== group));
      setMsg(okText);
    } catch (e) {
      setErr(String((e as Error)?.message || e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      id="settings-dialog"
      className="app-dialog"
    >
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">대시보드 설정</h2>
        <button type="button" disabled={busy} onClick={close} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex items-center gap-1 border-b border-[var(--border)] px-4 overflow-x-auto">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            disabled={busy}
            aria-pressed={tab === t.id}
            onClick={() => {
              if (tab === t.id || !canLeave()) return;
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
        {dirty && (
          <p role="status" className="text-[12px] text-[var(--mid)]">
            저장하지 않은 변경사항이 있습니다.
          </p>
        )}
        {msg && (
          <div role="status" className="rounded-lg bg-[var(--ok-soft)] px-3 py-2 text-[12px] text-[var(--ok)]">
            {msg}
          </div>
        )}
        {err && (
          <div role="alert" className="rounded-lg bg-[var(--low-soft)] px-3 py-2 text-[12px] text-[var(--low)]">
            {err}
          </div>
        )}

        {!cfg &&
          (err ? (
            <button type="button" className="btn" onClick={() => setLoadAttempt((n) => n + 1)}>
              설정 다시 불러오기
            </button>
          ) : (
            <p role="status">설정을 불러오는 중입니다.</p>
          ))}

        <fieldset
          disabled={busy}
          className="min-w-0"
          onChangeCapture={(e) => markEdited(e.target as HTMLElement)}
          onClickCapture={(e) => {
            const target = e.target as HTMLElement;
            if (target.closest('[data-edit-action]')) markEdited(target);
          }}
        >
          {cfg && tab === 'general' && (
            <GeneralTab
              cfg={cfg}
              busy={busy}
              runAction={runAction}
              themeMode={themeMode}
              accent={accent}
              onChangeTheme={onChangeTheme}
            />
          )}
          {cfg && tab === 'subscriptions' && (
            <SubscriptionsTab edited={edited} cfg={cfg} busy={busy} runAction={runAction} />
          )}
          {cfg && tab === 'pricing' && <PricingTab cfg={cfg} busy={busy} runAction={runAction} />}
          {cfg && tab === 'notify' && (
            <NotifyTab edited={edited.includes('notify')} cfg={cfg} busy={busy} runAction={runAction} />
          )}
          {cfg && tab === 'backup' && (
            <BackupTab busy={busy} setBusy={setBusy} setMsg={setMsg} setErr={setErr} runAction={runAction} />
          )}
        </fieldset>
      </div>
    </dialog>
  );
}
