import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import { PricingTab } from '../views/settings/PricingTab';
import { SubscriptionsTab } from '../views/settings/SubscriptionsTab';
import { makeConfig } from './fixtures';

vi.mock('../lib/api', () => ({ api: vi.fn() }));

const runAction = (fn: () => Promise<void>) => fn();
const edit = (placeholder: string, value: string, index = 0) =>
  fireEvent.change(screen.getAllByPlaceholderText(placeholder)[index], { target: { value } });
const press = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

describe('Settings changes sent to Flask', () => {
  beforeEach(() => vi.resetAllMocks());

  it('sends edited aliases and sparse budgets without replacing adjacent rows', async () => {
    const cfg = makeConfig();
    cfg.project_budgets = { existing: { tokens: 20 }, other: { usd: 4 } };
    render(<SubscriptionsTab cfg={cfg} busy={false} runAction={runAction} />);
    await press('별칭 추가');
    edit('원본 폴더명', '  legacy  ', 1);
    edit('통합 프로젝트명', 'new', 1);
    await press('별칭 저장');
    expect(api).toHaveBeenCalledWith('/api/config/project-aliases', {
      aliases: { 'old-dash': 'llm-usage-dashboard', legacy: 'new' },
    });
    await press('예산 추가');
    edit('프로젝트명', ' extra ', 2);
    edit('토큰', '200', 2);
    edit('USD', '2.5', 2);
    await press('예산 저장');
    expect(api).toHaveBeenCalledWith('/api/config/project-budgets', {
      budgets: { existing: { usd: null, tokens: 20 }, other: { usd: 4, tokens: null }, extra: { usd: 2.5, tokens: 200 } },
    });
  });

  it('distinguishes free from omitted subscription prices and can undo an end selection', async () => {
    const cfg = makeConfig();
    cfg.subscription_prices = { codex: 0 };
    cfg.ended_subscriptions = { codex: { since: null } };
    cfg.claude_account_names = {};
    cfg.antigravity_account_names = {};
    cfg.residual_label = null;
    render(<SubscriptionsTab cfg={cfg} busy={false} runAction={runAction} />);
    const ended = screen.getAllByRole('checkbox');
    expect(ended[1]).toBeChecked();
    fireEvent.click(ended[1]);
    fireEvent.click(ended[2]);
    edit('메인 계정', '계정 A');
    edit('AGY 기본', '계정 B');
    await press('구독 · 계정 설정 저장');
    expect(api).toHaveBeenCalledWith('/api/config/subscription-prices', expect.objectContaining({
      prices: { codex: 0 }, ended: ['antigravity'],
      names: { 'claude-code': '계정 A' }, antigravity_names: { antigravity: '계정 B' },
    }));
  });

  function renderPrices() {
    const cfg = makeConfig();
    cfg.models = [
      { model: 'metered', key: 'metered', provider: 'fixture', rate: { input: 2, output: 5, cached: 0.1, cache_write: 3 } },
      { model: 'suppressed', key: 'suppressed', provider: 'fixture', rate: null },
      { model: 'unknown', key: null, provider: 'fixture', rate: null },
    ];
    cfg.pricing_origins = { metered: 'user', suppressed: 'hidden' };
    render(<PricingTab cfg={cfg} busy={false} runAction={runAction} />);
  }

  it('clears a loaded cache rate only when explicitly erased and preserves a zero rate', async () => {
    renderPrices();
    await press('metered 수정');
    expect(screen.getByPlaceholderText('캐시읽기')).toHaveValue(0.1);
    expect(screen.getByPlaceholderText('캐시생성')).toHaveValue(3);
    edit('캐시읽기', '');
    edit('캐시생성', '0');
    await press('저장');
    expect(api).toHaveBeenLastCalledWith('/api/config/pricing', {
      model: 'metered', input: 2, output: 5, cached: null, cache_write: 0,
    });
    await press('metered 수정');
    edit('캐시생성', '');
    await press('저장');
    expect(api).toHaveBeenLastCalledWith('/api/config/pricing', {
      model: 'metered', input: 2, output: 5, cached: 0.1, cache_write: null,
    });
    edit('모델명', 'metered');
    edit('입력', '3');
    await press('저장');
    expect(api).toHaveBeenLastCalledWith('/api/config/pricing', { model: 'metered', input: 3 });
  });

  it('distinguishes hiding a price, restoring defaults, and adding prices for a new model', async () => {
    renderPrices();
    for (const [label, mutation] of [
      ['metered 숨김', { model: 'metered', hide: true }],
      ['suppressed 숨김 해제', { model: 'suppressed', unhide: true }],
      ['metered 복원', { model: 'metered', delete: true }],
    ] as const) {
      await press(label);
      expect(api).toHaveBeenLastCalledWith('/api/config/pricing', mutation);
    }
    await press('unknown 수정');
    edit('입력', '1');
    edit('출력', '2');
    await press('저장');
    expect(api).toHaveBeenLastCalledWith('/api/config/pricing', { model: 'unknown', input: 1, output: 2 });
  });
});
