import { useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { api, clearStatisticsCache } from '../../lib/api';

export function BackupTab({
  busy,
  setBusy,
  setMsg,
  setErr,
  runAction,
}: {
  busy: boolean;
  setBusy: (b: boolean) => void;
  setMsg: (m: string) => void;
  setErr: (e: string) => void;
  runAction: (fn: () => Promise<void>, okText: string) => Promise<void>;
}) {
  const [importText, setImportText] = useState('');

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

  return (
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
          onClick={() => void exportConfigJson()}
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
          onClick={() => void importConfigJson()}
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
  );
}
