import { Activity, Moon, RefreshCw, Settings, Sun, Keyboard } from 'lucide-react';
import { when } from '../lib/format';
import type { ThemeMode } from '../lib/theme';

export type ViewId = 'overview' | 'quota' | 'usage' | 'reports' | 'status';

interface HeaderProps {
  view: ViewId;
  onSelectView: (v: ViewId) => void;
  collectedAt: number | null;
  offlineSince: number;
  refreshing: boolean;
  onRefresh: () => void;
  problemCount: number;
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  resolvedTheme: 'light' | 'dark';
  themeMode: ThemeMode;
  onToggleTheme: () => void;
}

const MAIN_TABS: { id: ViewId; label: string }[] = [
  { id: 'overview', label: '개요' },
  { id: 'quota', label: '한도' },
  { id: 'usage', label: '사용량' },
  { id: 'reports', label: '리포트' },
];

export function Header({
  view,
  onSelectView,
  collectedAt,
  offlineSince,
  refreshing,
  onRefresh,
  problemCount,
  onOpenSettings,
  onOpenShortcuts,
  resolvedTheme,
  themeMode,
  onToggleTheme,
}: HeaderProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--bg)]/90 backdrop-blur-md">
      <div className="mx-auto flex max-w-[1280px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => onSelectView('overview')}
            className="flex items-center gap-2 text-left font-semibold tracking-tight text-[var(--text)] cursor-pointer bg-transparent border-0 p-0"
          >
            <span className="inline-flex h-6 w-6 items-center justify-center rounded-md bg-[var(--accent)] text-[11px] font-bold text-[var(--accent-fg)]">
              LU
            </span>
            <span className="text-[15px]">LLM Usage</span>
          </button>
          <span
            id="updated"
            className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-0.5 text-[11px] text-[var(--muted)] tabular"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                offlineSince ? 'bg-[var(--mid)]' : collectedAt ? 'bg-[var(--ok)]' : 'bg-[var(--muted)]'
              }`}
            />
            {offlineSince
              ? `오프라인 사본 · ${when(offlineSince / 1000)}`
              : `마지막 갱신 ${when(collectedAt)}`}
          </span>
        </div>

        <nav
          id="tabs"
          role="tablist"
          aria-label="대시보드 메뉴"
          className="order-3 flex w-full items-center gap-1 overflow-x-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] p-1 sm:order-2 sm:w-auto"
        >
          {MAIN_TABS.map((tab) => {
            const active = view === tab.id;
            return (
              <button
                key={tab.id}
                id={`tab-${tab.id}`}
                type="button"
                role="tab"
                data-view={tab.id}
                aria-selected={active}
                onClick={() => onSelectView(tab.id)}
                className={`flex-1 sm:flex-none rounded-md px-3 py-1 text-[13px] font-medium transition-colors cursor-pointer border-0 ${
                  active
                    ? 'bg-[var(--accent)] text-[var(--accent-fg)] shadow-xs'
                    : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>

        <div className="order-2 flex items-center gap-1.5 sm:order-3">
          <button
            id="btn-status"
            type="button"
            onClick={() => onSelectView('status')}
            aria-current={view === 'status' ? 'page' : undefined}
            className={`btn h-8 px-2.5 text-[12px] ${
              view === 'status' ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]' : ''
            }`}
            title="수집·운영 진단 (5)"
          >
            <Activity className="h-3.5 w-3.5" />
            <span className="hidden md:inline">진단</span>
            {problemCount > 0 && (
              <span className="rounded-full bg-[var(--low)] px-1.5 text-[10px] font-semibold text-white tabular">
                {problemCount}
              </span>
            )}
          </button>

          <button
            id="btn-settings"
            type="button"
            onClick={onOpenSettings}
            className="btn h-8 px-2.5 text-[12px]"
            title="설정 (,)"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden md:inline">설정</span>
          </button>

          <button
            id="btn-theme-toggle"
            type="button"
            onClick={onToggleTheme}
            className="btn h-8 w-8 p-0"
            aria-label={resolvedTheme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환'}
            title={`테마 전환 (현재: ${themeMode === 'system' ? `시스템·${resolvedTheme}` : resolvedTheme})`}
          >
            {resolvedTheme === 'dark' ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>

          <button
            id="btn-shortcuts"
            type="button"
            onClick={onOpenShortcuts}
            className="btn hidden sm:inline-flex h-8 w-8 p-0"
            aria-label="단축키 안내"
            title="단축키 안내 (?)"
          >
            <Keyboard className="h-3.5 w-3.5" />
          </button>

          <button
            id="refresh"
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="btn btn-primary h-8 px-2.5 text-[12px]"
            title="지금 새로고침 (r)"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">{refreshing ? '갱신 중' : '새로고침'}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
