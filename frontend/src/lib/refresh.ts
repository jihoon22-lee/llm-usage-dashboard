import { api, type ApiError } from './api';
import type { CollectionStatusResponse, RefreshFollowUp } from './types';

export const COLLECTION_TIMEOUT_MS = 10_000;
const WAIT_MS = 90_000;
const POLL_MS = 1_200;

export const FOLLOW_UP_LABELS: Record<RefreshFollowUp['status'], string> = {
  pending: '후속 조회 중',
  completed: '후속 조회 종료',
  partial: '일부 원본 확인 필요',
  failed: '후속 조회 실패',
  interrupted: '후속 조회 중단',
};

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      window.clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = window.setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** The request ID acknowledges the first pass. It cannot prove every provider succeeded. */
export async function waitForRefresh(requestId: number, signal: AbortSignal, onFast: () => void): Promise<string> {
  const deadline = Date.now() + WAIT_MS;
  let acknowledged = false;
  while (!signal.aborted && Date.now() < deadline) {
    await pause(Math.min(POLL_MS, deadline - Date.now()), signal);
    if (signal.aborted || Date.now() >= deadline) break;
    let result: CollectionStatusResponse;
    try {
      result = await api<CollectionStatusResponse>('/api/collection', undefined, {
        signal,
        deadline: Math.min(deadline, Date.now() + COLLECTION_TIMEOUT_MS),
      });
    } catch (error) {
      const status = (error as ApiError)?.status;
      if (status && status >= 400 && status < 500) break;
      continue;
    }
    if (signal.aborted) break;
    if (!Number.isSafeInteger(result?.completed_id) || result.completed_id < requestId) continue;
    const followUp = result.follow_up;
    if (!followUp || followUp.request_id !== requestId) {
      return '기본 갱신 요청을 처리했습니다. 수집원별 결과는 진단에서 확인하세요.';
    }
    if (followUp.status !== 'pending') {
      return `기본 갱신 처리 · ${FOLLOW_UP_LABELS[followUp.status] ?? '후속 상태 미확인'}. 수집원별 결과는 진단에서 확인하세요.`;
    }
    if (!acknowledged) onFast();
    acknowledged = true;
  }
  return acknowledged
    ? '기본 갱신은 처리됐습니다. 후속 조회 결과는 진단에서 확인하세요.'
    : '갱신 요청을 접수했지만 완료 여부를 확인하지 못했습니다. 진단에서 진행 상태를 확인하세요.';
}
