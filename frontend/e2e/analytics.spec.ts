import { expect, test, type Page, type Route } from '@playwright/test';
import type { AnalyticsData, AnalyticsPeriod } from '../src/types';
import { addDays, calendarBounds, rangeDays } from '../src/analyticsDates';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

test.use({ timezoneId: 'America/Los_Angeles' });

function statistics(period: AnalyticsPeriod = 'month', tokens = 1_500_000): AnalyticsData {
  const input = Math.round(tokens * 0.8);
  const output = tokens - input;
  const requests = tokens ? 4 : 0;
  return {
    period, start: '2026-10-31T16:00:00Z', end: '2026-11-06T08:00:00Z', timezone: 'Asia/Shanghai',
    summary: { requests, input_tokens: input, output_tokens: output, total_tokens: tokens, successes: requests ? 3 : 0, failures: requests ? 1 : 0, success_rate: requests ? 75 : null, avg_latency_ms: requests ? 1250 : null },
    daily: [
      { date: '2026-11-05', requests, input_tokens: input, output_tokens: output, total_tokens: tokens, successes: requests ? 3 : 0, failures: requests ? 1 : 0, avg_latency_ms: requests ? 1250 : null },
      { date: '2026-11-06', requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, successes: 0, failures: 0, avg_latency_ms: null }
    ],
    models: tokens ? [{ id: 'test-model', label: 'test-model', total_tokens: tokens, requests }] : []
  };
}

async function userPage(page: Page, analytics: (route: Route, period: AnalyticsPeriod) => Promise<void>, role: 'user' | 'admin' = 'user') {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ json: body });
    if (url.pathname === '/api/auth/session') return json({
      csrf_token: 'fixture-csrf',
      user: { id: 'fixture-user', email: 'fixture@example.com', display_name: '测试农场主', role, must_change_password: false, active: true, monthly_token_limit: 10_000_000, rpm_limit: 20, tpm_limit: 100_000, allowed_models: ['test-model'], created_at: '2026-11-01T00:00:00Z' }
    });
    if (url.pathname === '/api/me/usage') return json({ month: '2026-11', used_tokens: 1_500_000, remaining_tokens: 8_500_000, monthly_token_limit: 10_000_000, request_count: 4, input_tokens: 1_200_000, output_tokens: 300_000, daily: [] });
    if (url.pathname === '/api/me/keys' || url.pathname === '/api/me/models') return json([]);
    if (url.pathname === `/api/${role === 'admin' ? 'admin' : 'me'}/analytics`) return analytics(route, url.searchParams.get('period') as AnalyticsPeriod);
    if (role === 'admin' && /^\/api\/admin\/(providers|models|users|logs|audit)$/.test(url.pathname)) return json([]);
    return route.fulfill({ status: 404, json: { detail: 'Unknown fixture endpoint' } });
  });
  await page.goto('/');
}

test('a slower prior period cannot overwrite the latest selection', async ({ page }) => {
  let releaseSeven!: () => void;
  let markSevenRequested!: () => void;
  let markSevenSettled!: () => void;
  const sevenRequested = new Promise<void>((resolve) => { markSevenRequested = resolve; });
  const sevenSettled = new Promise<void>((resolve) => { markSevenSettled = resolve; });
  const sevenGate = new Promise<void>((resolve) => { releaseSeven = resolve; });
  await userPage(page, async (route, period) => {
    if (period === '7d') {
      markSevenRequested();
      await sevenGate;
      try { await route.fulfill({ json: statistics(period, 7_000_000) }); }
      catch { /* The component intentionally aborts an obsolete request. */ }
      finally { markSevenSettled(); }
      return;
    }
    return route.fulfill({ json: statistics(period, period === '30d' ? 3_000_000 : 1_000_000) });
  });
  const total = page.locator('.analytics-summary .stat-card').first().locator('strong');
  await expect(total).toHaveText('1 M');
  await expect(page.getByRole('button', { name: '全部历史', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '管理员日期查询' })).toHaveCount(0);
  await page.getByRole('button', { name: '近 7 天', exact: true }).click();
  await sevenRequested;
  await page.getByRole('button', { name: '近 30 天', exact: true }).click();
  await expect(total).toHaveText('3 M');
  releaseSeven();
  await sevenSettled;
  await expect(total).toHaveText('3 M');
  await expect(page.locator('.analytics-status')).toContainText('近 30 天');
  await expect(page.getByRole('button', { name: '近 30 天', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.usage-hero')).toContainText('1.5 M');
});

test('empty analytics does not invent success or latency measurements', async ({ page }) => {
  await userPage(page, (route, period) => route.fulfill({ json: statistics(period, 0) }));
  const cards = page.locator('.analytics-summary .stat-card');
  await expect(cards.nth(0).locator('strong')).toHaveText('0 M');
  await expect(cards.nth(1).locator('strong')).toHaveText('0');
  await expect(cards.nth(2).locator('strong')).toHaveText('—');
  await expect(cards.nth(3).locator('strong')).toHaveText('—');
  await expect(page.getByText('暂无 Token 消耗')).toBeVisible();
  await expect(page.locator('.chart-svg')).toHaveCount(0);
});

test('failed period preserves truthfully labelled prior data and can retry', async ({ page }) => {
  let failSeven = true;
  await userPage(page, (route, period) => {
    if (period === '7d' && failSeven) return route.fulfill({ status: 500, json: { detail: '统计暂时不可用' } });
    return route.fulfill({ json: statistics(period, period === '7d' ? 2_000_000 : 1_000_000) });
  });
  const total = page.locator('.analytics-summary .stat-card').first().locator('strong');
  await expect(total).toHaveText('1 M');
  await page.getByRole('button', { name: '近 7 天', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('下方仍显示上次成功加载的本月数据');
  await expect(total).toHaveText('1 M');
  await expect(page.locator('.analytics-status')).toContainText('本月');
  failSeven = false;
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(total).toHaveText('2 M');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.locator('.analytics-status')).toContainText('近 7 天');
});

test('keyboard navigation exposes exact chart values and zero-call days', async ({ page }) => {
  await userPage(page, (route, period) => route.fulfill({ json: statistics(period) }));
  const days = page.locator('.chart-day');
  await expect(days).toHaveCount(2);
  await days.first().focus();
  await expect(days.first()).toBeFocused();
  await expect(page.locator('.chart-tooltip')).toHaveText('2026-11-05 · 输入 1,200,000 Token · 输出 300,000 Token');
  await page.keyboard.press('Tab');
  await expect(days.nth(1)).toBeFocused();
  await expect(page.locator('.chart-tooltip')).toHaveText('2026-11-06 · 输入 0 Token · 输出 0 Token');
});

function selectedStatistics(url: URL): AnalyticsData {
  const period = url.searchParams.get('period') as AnalyticsPeriod;
  const anchor = url.searchParams.get('anchor') ?? '2026-11-06';
  const [first, last] = period === 'calendar_month' || period === 'week' ? calendarBounds(period, anchor)
    : period === 'custom' ? [url.searchParams.get('start_date')!, url.searchParams.get('end_date')!]
    : period === '7d' ? ['2026-10-31', '2026-11-06']
    : period === '30d' ? ['2026-10-08', '2026-11-06'] : ['2026-11-01', '2026-11-06'];
  const daily = Array.from({ length: rangeDays(first, last) }, (_, index) => {
    const input = 90_000 + ((index * 71_333) % 650_000);
    const output = 25_000 + ((index * 31_127) % 180_000);
    const successes = 12 + ((index * 11) % 37), failures = index % 4;
    return { date: addDays(first, index), input_tokens: input, output_tokens: output,
      total_tokens: input + output, successes, failures, requests: successes + failures, avg_latency_ms: 1250 };
  });
  const sum = (key: 'input_tokens' | 'output_tokens' | 'total_tokens' | 'successes' | 'failures' | 'requests') => daily.reduce((total, row) => total + row[key], 0);
  const data = statistics(period);
  data.daily = daily;
  data.start = first + 'T00:00:00+08:00';
  data.end = addDays(last, 1) + 'T00:00:00+08:00';
  data.summary = { input_tokens: sum('input_tokens'), output_tokens: sum('output_tokens'),
    total_tokens: sum('total_tokens'), requests: sum('requests'), successes: sum('successes'), failures: sum('failures'),
    success_rate: sum('successes') / sum('requests') * 100, avg_latency_ms: 1250 };
  data.models = [{ id: 'test-model', label: 'test-model', total_tokens: data.summary.total_tokens, requests: data.summary.requests }];
  data.users = [{ id: 'fixture-user', label: '测试农场主', total_tokens: data.summary.total_tokens, requests: data.summary.requests }];
  return data;
}

for (const viewport of [{ width: 1440, height: 1100 }, { width: 390, height: 844 }]) {
  test(`admin month, week and bounded custom calendars at ${viewport.width}px (fixture data)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await userPage(page, route => route.fulfill({ json: selectedStatistics(new URL(route.request().url())) }), 'admin');
    const tokens = page.getByRole('group', { name: '每日输入与输出 Token 柱状图', exact: true });
    const status = page.locator('.analytics-status[role="status"]');
    const artifact = (name: string) => resolve(process.cwd(), `../artifacts/admin-usage-${name}-${viewport.width}-fixture.png`);
    mkdirSync(resolve(process.cwd(), '../artifacts'), { recursive: true });
    const capture = async (name: string) => {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: artifact(name), fullPage: true, animations: 'disabled' });
    };
    const day = (date: string) => page.locator(`.rdp-day[data-day="${date}"]:not(.rdp-outside) button`);
    await expect(tokens).toBeVisible();
    await page.locator('.usage-range-trigger').click();
    await page.getByRole('combobox', { name: '日历年份', exact: true }).selectOption('2026');
    await page.getByRole('combobox', { name: '日历月份', exact: true }).selectOption('10');
    await day('2026-11-06').click();
    await expect(tokens.locator('.chart-day')).toHaveCount(30);
    await expect(page.getByRole('button', { name: '全部历史', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '上一月', exact: true }).click();
    await expect(status).toHaveText('按月 · 2026-10-01 至 2026-10-31');
    await expect(tokens.locator('.chart-day')).toHaveCount(31);
    expect(await tokens.evaluate(svg => svg.scrollWidth <= svg.clientWidth + 1)).toBe(true);
    await capture('month');
    await page.getByRole('button', { name: '下一月', exact: true }).click();
    await expect(status).toHaveText('按月 · 2026-11-01 至 2026-11-30');
    await page.getByRole('button', { name: '按周', exact: true }).click();
    await page.getByRole('button', { name: '下一周', exact: true }).click();
    await expect(status).toHaveText('按周 · 2026-11-02 至 2026-11-08');
    await expect(tokens.locator('.chart-day')).toHaveCount(7);
    await expect(tokens.locator('.chart-day text')).toHaveCount(7);
    await capture('week');
    await page.getByRole('button', { name: '上一周', exact: true }).click();
    await expect(status).toHaveText('按周 · 2026-10-26 至 2026-11-01');
    await page.getByRole('button', { name: '2026-10-26 至 2026-11-01', exact: true }).click();
    await expect(page.locator('.usage-calendar-period')).toHaveCount(7);
    await day('2026-11-04').click();
    await expect(status).toHaveText('按周 · 2026-11-02 至 2026-11-08');

    await page.getByRole('button', { name: '自定义', exact: true }).click();
    await day('2026-11-01').click();
    await expect(page.getByRole('button', { name: '查询区间', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '日历下一月', exact: true }).click();
    await expect(day('2026-12-01')).toBeEnabled();
    await expect(day('2026-12-02')).toBeDisabled();
    await page.getByRole('button', { name: '日历上一月', exact: true }).click();
    await day('2026-11-01').click();
    await expect(page.getByText('已选 1 天 / 最多 31 天', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '重新选择', exact: true }).click();
    await day('2026-11-01').click();
    await day('2026-11-06').click();
    await page.getByRole('button', { name: '查询区间', exact: true }).click();
    await expect(status).toHaveText('自定义 · 2026-11-01 至 2026-11-06');
    await expect(tokens.locator('.chart-day')).toHaveCount(6);
    await page.getByRole('button', { name: '2026-11-01 至 2026-11-06', exact: true }).click();
    await page.getByRole('button', { name: '重新选择', exact: true }).click();
    await day('2026-11-01').click();
    await capture('custom-limit');
    if (viewport.width === 390) {
      await page.locator('.analytics-toolbar').evaluate(element => window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY - 16));
      await page.screenshot({ path: artifact('custom-controls'), animations: 'disabled' });
    }
    await page.getByRole('button', { name: '日历下一月', exact: true }).click();
    await day('2026-12-01').click();
    await expect(page.getByText('已选 31 天 / 最多 31 天', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '查询区间', exact: true }).click();
    await expect(status).toHaveText('自定义 · 2026-11-01 至 2026-12-01');
    await expect(tokens.locator('.chart-day')).toHaveCount(31);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const label of ['本月', '近 7 天', '近 30 天']) {
      await page.getByRole('button', { name: label, exact: true }).click();
      await expect(status).toContainText(label);
    }
  });
}
