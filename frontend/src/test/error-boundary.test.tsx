import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../components/ErrorBoundary';

let failing = false;

function View() {
  if (failing) throw new TypeError("Cannot read properties of null (reading 'length')");
  return <p>view content</p>;
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    failing = false;
    // React reports a caught render error through console.error; keep the test output clean.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('renders its children while nothing fails', () => {
    render(
      <ErrorBoundary label="개요">
        <View />
      </ErrorBoundary>,
    );
    expect(screen.getByText('view content')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('replaces only the failed part and keeps the rest of the page', () => {
    failing = true;
    render(
      <div>
        <nav>tabs</nav>
        <ErrorBoundary label="개요">
          <View />
        </ErrorBoundary>
      </div>,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('개요 화면을 표시하지 못했습니다.');
    expect(alert).toHaveTextContent("reading 'length'");
    expect(screen.getByText('tabs')).toBeInTheDocument();
    expect(console.error).toHaveBeenCalled();
  });

  it('asks for the data again and shows the content once the cause is gone', () => {
    failing = true;
    const reload = vi.fn(() => {
      failing = false;
    });
    render(
      <ErrorBoundary label="개요" onRetry={reload}>
        <View />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: '다시 시도' }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText('view content')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears the error when its reset key changes, such as another tab', () => {
    failing = true;
    const { rerender } = render(
      <ErrorBoundary label="개요" resetKey="overview">
        <View />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    failing = false;
    rerender(
      <ErrorBoundary label="한도" resetKey="quota">
        <View />
      </ErrorBoundary>,
    );
    expect(screen.getByText('view content')).toBeInTheDocument();
  });

  it('floats the message for drawers and dialogs', () => {
    failing = true;
    render(
      <ErrorBoundary label="세션 상세" floating>
        <View />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').className).toContain('fixed');
  });
});
