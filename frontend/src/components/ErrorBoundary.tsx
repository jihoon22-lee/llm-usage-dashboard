import { Component, type ErrorInfo, type ReactNode } from 'react';

type Props = {
  children: ReactNode;
  /** What could not be shown, e.g. '사용량' (as '사용량 화면을 표시하지 못했습니다.'). */
  label?: string;
  /** A change (another tab, another selected session) clears a shown error. */
  resetKey?: unknown;
  /** Drawers and dialogs: the message floats over the page instead of sitting in its flow. */
  floating?: boolean;
  /** Fetch the data again: a view that failed on what it was given would fail again on it. */
  onRetry?: () => void;
};

type State = { error: Error | null };

/**
 * A render error in one part of the page (an unexpected API shape, a failed chunk load)
 * shows a message in that part instead of unmounting the whole dashboard.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('화면 표시 실패', error, info.componentStack);
  }

  componentDidUpdate(previous: Props) {
    if (this.state.error && !Object.is(previous.resetKey, this.props.resetKey)) {
      this.setState({ error: null });
    }
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { label, floating } = this.props;
    const place = floating
      ? 'fixed inset-x-4 bottom-4 z-50 mx-auto max-w-md shadow-lg'
      : 'mb-4';
    return (
      <div
        role="alert"
        className={`${place} rounded-lg border border-[var(--low)]/40 bg-[var(--low-soft)] px-4 py-3 text-[13px] text-[var(--low)]`}
      >
        <p className="font-medium">{label ? `${label} 화면을` : '이 부분을'} 표시하지 못했습니다.</p>
        <p className="mt-1 break-words text-[12px] opacity-80">{(error.message || error.name).slice(0, 200)}</p>
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            className="btn btn-ghost h-7 px-2 text-[12px]"
            onClick={() => {
              this.props.onRetry?.();
              this.setState({ error: null });
            }}
          >
            다시 시도
          </button>
          <button type="button" className="btn btn-ghost h-7 px-2 text-[12px]" onClick={() => window.location.reload()}>
            새로고침
          </button>
        </div>
      </div>
    );
  }
}
