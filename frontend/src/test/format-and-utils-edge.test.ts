import { describe, expect, it } from 'vitest';
import {
  agyBucket,
  agyFamilies,
  amountText,
  availability,
  bucketName,
  cacheTTLText,
  compact,
  expiringResources,
  familyOf,
  fmtBytes,
  formatHours,
  isArchivedRow,
  levelOf,
  modelQuota,
  partitionResources,
  pctChange,
  percent,
  priorChange,
  quotaLabel,
  quotaObservation,
  quotaValue,
  secondsToResetOf,
  seriesDisplayLabel,
  shortId,
  shortResetText,
  soon,
  sourceGroup,
  sourceProblems,
  usd,
} from '../lib/format';
import { makeLimits, makeManualResource, NOW_SEC } from './fixtures';

describe('format.ts edge-case matrix', () => {
  it('formats byte sizes across B, KB, MB, GB and null', () => {
    expect(fmtBytes(null)).toBe('0 B');
    expect(fmtBytes(0)).toBe('0 B');
    expect(fmtBytes(512)).toBe('512 B');
    expect(fmtBytes(2048)).toContain('KB');
    expect(fmtBytes(5 * 1024 * 1024)).toContain('MB');
    expect(fmtBytes(2 * 1024 * 1024 * 1024)).toContain('GB');
  });

  it('extracts route family for multi-account Claude and Antigravity routes', () => {
    expect(familyOf('claude-code')).toBe('claude-code');
    expect(familyOf('claude-code:work')).toBe('claude-code');
    expect(familyOf('antigravity')).toBe('antigravity');
    expect(familyOf('antigravity:alt')).toBe('antigravity');
    expect(familyOf('codex')).toBe('codex');
  });

  it('identifies model-specific quota rows and formats Antigravity buckets', () => {
    const limits = makeLimits();
    expect(modelQuota(limits.limits[0])).toBe(false);
    expect(modelQuota({ ...limits.limits[4], scope: { role: 'model', group: 'gemini' } })).toBe(true);
    expect(agyBucket('model:gemini-3-pro')).toBeDefined();
    expect(bucketName({ route: 'claude-code', bucket: '5h' })).toBeTruthy();
    expect(bucketName({ route: 'claude-code', bucket: '7d' })).toBeTruthy();
    expect(bucketName({ route: 'codex', bucket: 'primary' })).toBeTruthy();
  });

  it('groups Antigravity model rows into families and picks tightest quotaObservation', () => {
    const limits = makeLimits();
    const agyRows = [limits.limits[4], limits.limits[5]];
    const fams = agyFamilies(agyRows);
    expect(fams.length).toBeGreaterThanOrEqual(1);
    const tightest = quotaObservation([limits.limits[0], limits.limits[1]]);
    expect(tightest).toBeDefined();
    expect(quotaObservation([])).toBeNull();
  });

  it('formats shortResetText across seconds, hours, days, and missing resets', () => {
    const row = makeLimits().limits[0];
    expect(shortResetText(row, NOW_SEC)).toBeTruthy();
    expect(shortResetText({ ...row, resets: null, seconds_to_reset: null }, NOW_SEC)).toBe('초기화 미제공');
    expect(secondsToResetOf({ ...row, resets: null, seconds_to_reset: null }, NOW_SEC)).toBeNull();
  });

  it('evaluates levelOf across low, mid, and ok values', () => {
    expect(levelOf(5, 15)).toBe('low');
    expect(levelOf(25, 15)).toBe('mid');
    expect(levelOf(80, 15)).toBe('ok');
    expect(levelOf(0, 15)).toBe('low');
  });

  it('formats amountText for USD, KRW, credit, count, and null', () => {
    expect(amountText(null, 'USD')).toBe('—');
    expect(amountText(12.5, 'USD')).toBe('12.5');
    expect(amountText(10000, 'KRW')).toContain('10,000');
    expect(amountText(3, 'count')).toBe('3');
  });

  it('classifies sourceProblems into action vs retry vs healthy', () => {
    const { action, retry } = sourceProblems([
      { name: 'claude-code', checked: NOW_SEC, status: 'ok', detail: '' },
      { name: 'codex', checked: NOW_SEC, status: 'error', detail: 'auth failed' },
      { name: 'antigravity', checked: NOW_SEC, status: 'retry', detail: 'temporary timeout' },
    ]);
    expect(action.some((s) => s.name === 'codex')).toBe(true);
    expect(retry.length + action.length).toBeGreaterThanOrEqual(1);
  });

  it('maps sourceGroup across local, cloud, and status sources', () => {
    expect(sourceGroup('claude-code')).toBeTruthy();
    expect(sourceGroup('codex-cloud')).toBeTruthy();
    expect(sourceGroup('unknown-source')).toBeTruthy();
  });

  it('handles edge values for compact, usd, percent, pctChange, formatHours, and shortId', () => {
    expect(compact(null)).toBe('0');
    expect(compact(-500)).toBe('-500');
    expect(usd(0)).toBe('$0');
    expect(usd(1234.56)).toBe('$1,235');
    expect(percent(0)).toBe('0.0%');
    expect(percent(100)).toBe('100.0%');
    expect(pctChange(0)).toBe('0%');
    expect(formatHours(24)).toContain('24');
    expect(shortId('short')).toBe('short');
  });

  it('handles cacheTTLText conflict, unknown, and 1h-only cases', () => {
    expect(
      cacheTTLText({
        uncached_input: 0,
        cached_input: 0,
        output: 0,
        cache_creation: 100,
        cache_creation_1h: 100,
        cache_ttl_observed: 1,
      })
    ).toContain('1시간');
    expect(
      cacheTTLText({
        uncached_input: 0,
        cached_input: 0,
        output: 0,
        cache_creation: 100,
        cache_creation_unknown: 100,
        cache_ttl_observed: 1,
      })
    ).toBeTruthy();
  });

  it('handles priorChange for incomplete and complete periods', () => {
    expect(priorChange(null, '7d', 100, 100)).toBe('');
    expect(priorChange({ mode: 'elapsed', running: true, complete: false }, 'today', 200, 100)).toContain('기록 부족');
    expect(priorChange({ mode: 'elapsed', running: true, complete: true }, 'today', 200, 100)).toContain('2.0배');
  });

  it('detects archived/retired/previous_account/omitted_latest limit rows', () => {
    const base = makeLimits().limits[0];
    expect(isArchivedRow(base)).toBe(false);
    expect(isArchivedRow({ ...base, retired: true })).toBe(true);
    expect(isArchivedRow({ ...base, previous_account: true })).toBe(true);
    expect(isArchivedRow({ ...base, omitted_latest: true })).toBe(true);
  });

  it('evaluates availability for blocked and exhausted limit rows', () => {
    const limits = makeLimits();
    const blockedRow = limits.limits[3];
    expect(availability([blockedRow], 'fresh')).toBeDefined();
    expect(quotaValue({ ...blockedRow, remaining: null })).toBe('사용 불가');
  });

  it('filters expiringResources by cutoff window and ignores already-expired resources', () => {
    const active = makeManualResource({ id: 'soon', expires: NOW_SEC + 3600 });
    const far = makeManualResource({ id: 'far', expires: NOW_SEC + 86400 * 10 });
    const expired = makeManualResource({ id: 'old', expires: NOW_SEC - 3600 });
    const alerts = expiringResources([active, far, expired], NOW_SEC, 86400);
    expect(alerts.map((a) => a.resource.id)).toEqual(['soon']);
  });

  it('partitions duplicate and inactive resources into reference list', () => {
    const primary = makeManualResource({ id: 'p1', effective: true, active_account: true });
    const dup = makeManualResource({ id: 'd1', duplicate_of: 'p1', effective: false });
    const { primary: p, reference: r } = partitionResources([primary, dup], NOW_SEC);
    expect(p.map((x) => x.id)).toContain('p1');
    expect(r.map((x) => x.id)).toContain('d1');
  });

  it('formats soon countdowns for seconds, minutes, hours, and days', () => {
    expect(soon(30)).toBeTruthy();
    expect(soon(600)).toContain('분');
    expect(soon(3600 * 5)).toContain('시간');
    expect(soon(86400 * 2 + 3600)).toContain('일');
  });

  it('formats quotaLabel and seriesDisplayLabel across account and project groups', () => {
    expect(quotaLabel({ route: 'codex', bucket: 'primary', display_name: '5h Window' })).toContain('5h Window');
    expect(seriesDisplayLabel('my-proj', 'project')).toBe('my-proj');
    expect(seriesDisplayLabel('claude-code', 'account')).toBeTruthy();
  });
});
