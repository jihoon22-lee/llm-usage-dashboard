import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

export function ShortcutModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  const rows = [
    ['1 ~ 4', '개요 / 한도 / 사용량 / 리포트 전환'],
    ['5', '진단(수집·운영 상태) 열기'],
    [',', '설정 열기'],
    ['r', '현재 화면 및 수집기 새로고침'],
    ['t', '라이트 / 다크 테마 빠른 전환'],
    ['?', '이 단축키 안내 열기'],
    ['Esc', '열린 모달·드로어 닫기'],
  ];

  return (
    <dialog ref={ref} onCancel={onClose} className="app-dialog max-w-[420px]">
      <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
        <h2 className="text-[15px] font-semibold">키보드 단축키</h2>
        <button type="button" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0" aria-label="닫기">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="p-5">
        <dl className="space-y-2 text-[13px]">
          {rows.map(([k, desc]) => (
            <div key={k} className="flex items-center justify-between gap-4">
              <dt>
                <kbd className="mono rounded border border-[var(--border-strong)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px]">
                  {k}
                </kbd>
              </dt>
              <dd className="text-[var(--text-secondary)]">{desc}</dd>
            </div>
          ))}
        </dl>
      </div>
    </dialog>
  );
}
