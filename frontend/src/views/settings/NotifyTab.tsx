import { useLayoutEffect, useState } from 'react';
import { api } from '../../lib/api';
import type { ConfigResponse } from '../../lib/types';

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

interface NotifyFormState {
  webhook: string;
  ntfy: string;
  telegramToken: string;
  telegramChat: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
}

export function NotifyTab({
  edited,
  cfg,
  busy,
  runAction,
}: {
  cfg: ConfigResponse;
  edited?: boolean;
  busy: boolean;
  runAction: (fn: () => Promise<void>, okText: string, group?: string) => Promise<void>;
}) {
  const [form, setForm] = useState<NotifyFormState>({
    webhook: '',
    ntfy: '',
    telegramToken: '',
    telegramChat: '',
    quietEnabled: false,
    quietStart: '23',
    quietEnd: '8',
  });
  const [notifyEvents, setNotifyEvents] = useState<Record<string, boolean>>({});

  useLayoutEffect(() => {
    if (edited) return;
    setNotifyEvents(cfg.notify?.events || {});
    if (Array.isArray(cfg.notify?.quiet) && cfg.notify.quiet.length === 2) {
      setForm((cur) => ({
        ...cur,
        quietEnabled: true,
        quietStart: String(cfg.notify!.quiet![0]),
        quietEnd: String(cfg.notify!.quiet![1]),
      }));
    } else {
      setForm((cur) => ({ ...cur, quietEnabled: false }));
    }
  }, [cfg, edited]);

  const patch = (next: Partial<NotifyFormState>) => setForm((cur) => ({ ...cur, ...next }));

  const saveNotify = () =>
    runAction(async () => {
      const payload: Record<string, unknown> = {
        events: notifyEvents,
        quiet: form.quietEnabled ? [Number(form.quietStart), Number(form.quietEnd)] : null,
      };
      if (form.webhook.trim()) payload.webhook_url = form.webhook.trim();
      if (form.ntfy.trim()) payload.ntfy_url = form.ntfy.trim();
      if (form.telegramToken.trim()) payload.telegram_token = form.telegramToken.trim();
      if (form.telegramChat.trim()) payload.telegram_chat = form.telegramChat.trim();
      await api('/api/config/notify', payload);
      patch({ webhook: '', ntfy: '', telegramToken: '', telegramChat: '' });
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
    }, `${channel} 채널 설정을 해제했습니다.`, 'channels');

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-[12px]">
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[var(--text-secondary)]">
              Webhook URL ({cfg.notify?.channels?.webhook ? `설정됨: ${cfg.notify.channels.webhook}` : '미설정'})
            </span>
            {cfg.notify?.channels?.webhook && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void clearNotifyChannel('webhook')}
                className="text-[11px] text-[var(--low)] hover:underline cursor-pointer bg-transparent border-0 p-0"
              >
                해제
              </button>
            )}
          </div>
          <input
            type="url"
            value={form.webhook}
            onChange={(e) => patch({ webhook: e.target.value })}
            placeholder="https://... (비워두면 유지)"
            className="input w-full"
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[var(--text-secondary)]">
              ntfy URL ({cfg.notify?.channels?.ntfy ? `설정됨: ${cfg.notify.channels.ntfy}` : '미설정'})
            </span>
            {cfg.notify?.channels?.ntfy && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void clearNotifyChannel('ntfy')}
                className="text-[11px] text-[var(--low)] hover:underline cursor-pointer bg-transparent border-0 p-0"
              >
                해제
              </button>
            )}
          </div>
          <input
            type="url"
            value={form.ntfy}
            onChange={(e) => patch({ ntfy: e.target.value })}
            placeholder="https://ntfy.sh/... (비워두면 유지)"
            className="input w-full"
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[var(--text-secondary)]">
              Telegram 봇 토큰 ({cfg.notify?.channels?.telegram ? '설정됨' : '미설정'})
            </span>
            {cfg.notify?.channels?.telegram && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void clearNotifyChannel('telegram')}
                className="text-[11px] text-[var(--low)] hover:underline cursor-pointer bg-transparent border-0 p-0"
              >
                해제
              </button>
            )}
          </div>
          <input
            type="password"
            value={form.telegramToken}
            onChange={(e) => patch({ telegramToken: e.target.value })}
            placeholder="123456:ABC... (비워두면 유지)"
            className="input w-full"
          />
        </div>

        <label className="space-y-1">
          <span className="text-[var(--text-secondary)]">Telegram 채팅 ID</span>
          <input
            value={form.telegramChat}
            onChange={(e) => patch({ telegramChat: e.target.value })}
            placeholder="예: 123456789 (비워두면 유지)"
            className="input w-full tabular"
          />
        </label>
      </div>

      <div className="card-subtle p-3 space-y-2 text-[12px]">
        <label className="inline-flex items-center gap-2 font-medium cursor-pointer">
          <input
            type="checkbox"
            checked={form.quietEnabled}
            onChange={(e) => patch({ quietEnabled: e.target.checked })}
          />
          방해 금지 시간 사용 (KST, 해당 시간 알림은 보류 후 요약 전송)
        </label>
        {form.quietEnabled && (
          <div className="flex items-center gap-2 pl-5">
            <select
              aria-label="방해 금지 시작 시"
              value={form.quietStart}
              onChange={(e) => patch({ quietStart: e.target.value })}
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
              value={form.quietEnd}
              onChange={(e) => patch({ quietEnd: e.target.value })}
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
        <button type="button" disabled={busy} onClick={() => void saveNotify()} className="btn btn-primary h-8 text-[12px]">
          알림 저장
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void runAction(async () => {
              await api('/api/notify/test', {});
            }, '테스트 알림을 전송했습니다.', 'test')
          }
          className="btn h-8 text-[12px]"
        >
          테스트 전송
        </button>
      </div>
    </div>
  );
}
