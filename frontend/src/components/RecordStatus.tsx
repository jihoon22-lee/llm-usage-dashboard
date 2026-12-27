import { when } from '../lib/format';
import type { RecordHealth } from '../lib/types';

const messages: Record<string, string> = {
  new: '아직 사용 기록을 수집하지 않았습니다. 진단에서 수집원을 확인하고 로컬 기록을 갱신하세요.',
  collecting: '수집 중입니다. 완료된 기록부터 표시합니다.',
  unavailable: '읽을 수 있는 사용 기록이 없습니다. 수집 경로와 도구의 기록 설정을 확인하세요.',
  partial: '일부 기록만 확인했습니다. 수집원별 누락 사유는 진단에서 볼 수 있습니다.',
  stale: '수집이 늦어지고 있습니다. 마지막 확인 이후의 기록은 빠질 수 있습니다.',
  error: '사용 기록을 읽지 못했습니다. 진단에서 실패한 수집원을 확인하세요.',
};
const verification: Record<string, string> = {
  ok: '원본 일치',
  partial: '원본 일부만 대조',
  error: '원본 대조 오류',
  stale: '원본 대조 오래됨',
};

export function uncertainEmpty(health: RecordHealth | undefined, tokens: number) {
  return tokens === 0 && health != null && health.status !== 'ok';
}

export function RecordStatus({
  health,
  empty,
  onOpen,
}: {
  health: RecordHealth | undefined;
  empty: boolean;
  onOpen?: (() => void) | undefined;
}) {
  if (!health) return null;
  const complete = health.status === 'ok';
  const progress = health.status === 'collecting' ? '수집 중' : health.status === 'new' ? '첫 수집 대기' : '';
  const warning = messages[health.status];
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--text-secondary)]">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
        <span className={complete ? 'badge badge-ok' : progress ? 'badge badge-neutral' : 'badge badge-mid'}>
          {complete ? '기록 확인' : progress || '기록 확인 필요'}
        </span>
        <span className="tabular">최근 수집 성공 {when(health.last_success)}</span>
        <span title={health.verified_at ? when(health.verified_at) : undefined}>
          {verification[health.verification] || '원본 대조 미확인'}
        </span>
        {(warning || empty) && (
          <p role="status" className="basis-full leading-relaxed text-[var(--text)]">
            {warning || '이 기간에 확인된 사용 기록이 없습니다.'}
          </p>
        )}
      </div>
      {onOpen && (!complete || health.verification !== 'ok') && (
        <button type="button" className="btn min-h-8" onClick={onOpen}>
          수집 진단
        </button>
      )}
    </div>
  );
}
