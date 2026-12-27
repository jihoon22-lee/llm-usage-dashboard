import {
  Activity,
  BarChart3,
  FileText,
  Gauge,
  Keyboard,
  LayoutDashboard,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from 'lucide-react';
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
  expiringCount: number;
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  resolvedTheme: 'light' | 'dark';
  themeMode: ThemeMode;
  onToggleTheme: () => void;
}

const MAIN_TABS: { id: ViewId; label: string; Icon: typeof LayoutDashboard }[] = [
  { id: 'overview', label: '개요', Icon: LayoutDashboard },
  { id: 'quota', label: '한도', Icon: Gauge },
  { id: 'usage', label: '사용량', Icon: BarChart3 },
  { id: 'reports', label: '리포트', Icon: FileText },
];

export function Header({
  view,
  onSelectView,
  collectedAt,
  offlineSince,
  refreshing,
  onRefresh,
  problemCount,
  expiringCount,
  onOpenSettings,
  onOpenShortcuts,
  resolvedTheme,
  themeMode,
  onToggleTheme,
}: HeaderProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-[var(--border)]">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[var(--bg)]/90 backdrop-blur-md"
      />
      <div className="mx-auto flex flex-wrap max-w-[1280px] items-center justify-between gap-2 px-4 py-2.5 sm:gap-3 sm:px-6">
        <div className="contents lg:flex lg:items-center lg:gap-3 min-w-0">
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
            className="inline-flex order-last basis-full lg:order-none lg:basis-auto items-center gap-1.5 rounded-full lg:border border-[var(--border)] bg-[var(--surface)] px-2.5 py-0.5 text-[11px] text-[var(--muted)] tabular"
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                offlineSince ? 'bg-[var(--mid)]' : 'bg-[var(--muted)]'
              }`}
            />
            {offlineSince
              ? `오프라인 사본 · ${when(offlineSince / 1000)}`
              : collectedAt ? `마지막 갱신 ${when(collectedAt)}` : '수집 시각 미확인'}
          </span>
        </div>

        {/* Single responsive tab bar: fixed bottom bar on mobile, inline pill bar on sm+ */}
        <nav
          id="tabs"
          role="tablist"
          aria-label="대시보드 메뉴"
          className="fixed bottom-0 inset-x-0 z-30 grid grid-cols-4 border-t border-[var(--border)] bg-[var(--surface)]/95 px-2 py-1 backdrop-blur-md sm:static sm:flex sm:w-auto sm:items-center sm:gap-1 sm:rounded-lg sm:border sm:bg-[var(--surface)] sm:p-1"
        >
          {MAIN_TABS.map(({ id, label, Icon }) => {
            const active = view === id;
            return (
              <button
                key={id}
                id={`tab-${id}`}
                type="button"
                role="tab"
                data-view={id}
                aria-selected={active}
                onClick={() => onSelectView(id)}
                className={`relative flex flex-col items-center justify-center gap-0.5 rounded-md py-1.5 text-[11px] font-medium transition-colors cursor-pointer border-0 sm:flex-row sm:gap-1.5 sm:px-3 sm:py-1 sm:text-[13px] ${
                  active
                    ? 'text-[var(--accent)] sm:bg-[var(--accent)] sm:text-[var(--accent-fg)] sm:shadow-xs'
                    : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]'
                }`}
              >
                <Icon className="h-4 w-4 sm:hidden" aria-hidden="true" />
                <span>{label}</span>
                {id === 'quota' && expiringCount > 0 && (
                  <span
                    className="h-1.5 w-1.5 rounded-full bg-[var(--low)]"
                    aria-hidden="true"
                    title={`24시간 이내 만료 자원 ${expiringCount}건`}
                  />
                )}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-1.5">
          <button
            id="btn-status"
            aria-label={problemCount ? `진단 · 확인 필요 ${problemCount}건` : '진단'}
            type="button"
            onClick={() => onSelectView('status')}
            aria-current={view === 'status' ? 'page' : undefined}
            className={`btn h-8 px-2 sm:px-2.5 text-[12px] ${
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
            aria-label="설정"
            type="button"
            onClick={onOpenSettings}
            className="btn h-8 px-2 sm:px-2.5 text-[12px]"
            title="설정 (,)"
          >
            <Settings className="h-3.5 w-3.5" />
            <span className="hidden md:inline">설정</span>
          </button>

          <button
            id="btn-theme-toggle"
            type="button"
            onClick={onToggleTheme}
            className="btn btn-icon h-8 w-8"
            aria-label={resolvedTheme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환'}
            title={`테마 전환 (현재: ${themeMode === 'system' ? `시스템·${resolvedTheme}` : resolvedTheme})`}
          >
            {resolvedTheme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>

          <button
            id="btn-shortcuts"
            type="button"
            onClick={onOpenShortcuts}
            className="btn btn-icon hidden sm:inline-flex h-8 w-8"
            aria-label="단축키 안내"
            title="단축키 안내 (?)"
          >
            <Keyboard className="h-4 w-4" />
          </button>

          <button
            id="refresh"
            aria-label={refreshing ? '갱신 중' : '새로고침'}
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="btn btn-primary h-8 px-2 sm:px-2.5 text-[12px]"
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
