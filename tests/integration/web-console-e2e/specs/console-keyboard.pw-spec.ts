import { expect, test, type Page } from '@playwright/test';
import { installPortfolioUiMock } from '../harness/portfolioUiMock.js';

const LOGS_TAB = '.console-tab[data-tab="logs"]';
const HELP = '#shortcut-help';
const LOG_DETAIL = '#log-detail-modal';
const PORTFOLIO_DETAIL = '#pf-modal';
const CURRENT = '.log-entry[tabindex="0"]';

// Keep the hosted shell, versioned assets, CSP and native browser dialogs real.
async function keyboardFixtures(page: Page) {
  const mock = await installPortfolioUiMock(page);
  mock.elements.push({ ...mock.elements[0], name: 'second-persona' });
  const routes = [
    { method: 'GET', path: '/me/logs' },
    { method: 'GET', path: '/me/portfolio/elements' },
    { method: 'PATCH', path: '/me/portfolio/elements/:type/:name' },
    { method: 'GET', path: '/me/security/factors' },
  ];
  const items = Array.from({ length: 140 }, (_, index) => ({
    id: String(index), ts: new Date(1700000000000 + index).toISOString(), category: 'application',
    level: 'info', source: 'console', message: `Entry ${index} <img src=x>`, session_id: 'local',
  })).reverse();
  await page.route('**/api/v1/auth/me', route => route.fulfill({ json: { username: 'Test' } }));
  await page.route('**/api/v1/me/profile', route => route.fulfill({ json: {} }));
  await page.route('**/api/v1/me/security/factors', route => route.fulfill({ json: {} }));
  await page.route('**/api/v1/me/manifest', route => route.fulfill({ json: { routes } }));
  await page.route('**/api/v1/me/role-catalog', route => route.fulfill({ json: { roles: [], capabilities: [], grants: {} } }));
  await page.route('**/api/v1/me/logs**', route => {
    const params = new URL(route.request().url()).searchParams;
    const message = params.get('message')?.trim().toLowerCase() ?? '';
    // Keep the keyboard range on one page. Polls at its static tail add no rows.
    const matches = params.has('cursor') ? [] : items.filter(item => item.message.toLowerCase().includes(message));
    return route.fulfill({ json: { items: matches, page: { tail_cursor: matches[0]?.id ?? null } } });
  });
}

async function checkLogs(page: Page) {
  const row = page.locator(CURRENT);
  const press = (key: string) => page.keyboard.press(key);
  await expect(row).toHaveCount(1);
  await row.focus();
  await press('Home');
  await expect(row).toHaveAttribute('data-entry-id', '0');
  await expect(row).toBeInViewport();
  await press('j');
  await press('ArrowDown');
  await press('k');
  await expect(row).toHaveAttribute('data-entry-id', '1');
  await press('PageDown');
  await expect(row).not.toHaveAttribute('data-entry-id', '1');
  await press('PageUp');
  await expect(row).toHaveAttribute('data-entry-id', '1');
  await press('End');
  await expect(row).toHaveAttribute('data-entry-id', '139');
  await expect(row).toBeInViewport();
  await press('ArrowUp');
  await expect(row).toHaveAttribute('data-entry-id', '138');
  const checkDetail = async (open: string, close: string) => {
    await press(open);
    await expect(row).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator(LOG_DETAIL)).toContainText('Entry 138 <img src=x>');
    await expect(page.locator('#log-detail-close')).toBeFocused();
    await press('?');
    await expect(page.locator(HELP)).toBeHidden();
    await press(close);
    await expect(row).toHaveAttribute('aria-expanded', 'false');
    await expect(row).toBeFocused();
  };
  await checkDetail('Enter', 'Space');
  await checkDetail('Space', 'Enter');
  await checkDetail('ArrowRight', 'ArrowLeft');
  await checkDetail('Enter', 'Escape');
  await press('/');
  await expect(page.locator('#log-search')).toBeFocused();
  await page.keyboard.type('jk/?');
  await expect(page.locator('#log-search')).toHaveValue('jk/?');
  await expect(row).toHaveCount(0);
  await expect(page.locator('#log-entry-count')).toHaveText('0 loaded · End of history');
  await page.locator('#log-search').fill('');
  await press('Escape');
  await expect(row).toHaveAttribute('data-entry-id', '138');
  await expect(row).toBeFocused();
}

async function checkPortfolio(page: Page) {
  await page.locator(LOGS_TAB).press('ArrowLeft');
  const cards = page.locator('.element-card');
  await expect(cards).toHaveCount(2);
  await page.locator('#pf-type-filters button').first().press('ArrowRight');
  await expect(page.locator('.type-filter[data-key="personas"]')).toBeFocused();
  const sort = page.locator('#pf-sort');
  await sort.press('b'); // Native select type-ahead for “By type”.
  await expect(sort).toBeFocused();
  await expect(sort).toHaveValue('type-asc');
  await cards.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(cards.last()).toBeFocused();
  await page.keyboard.press('k');
  await expect(cards.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(cards.last()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator(PORTFOLIO_DETAIL)).toBeVisible();
  await page.locator('[data-act="prev"]').click();
  await page.keyboard.press('Escape');
  await expect(cards.last()).toBeFocused();
  await page.keyboard.press('/');
  await expect(page.locator('#pf-search')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(cards.last()).toBeFocused();
  await page.keyboard.press('Tab');
  const edit = cards.last().locator('[data-action="edit"]');
  await expect(edit).toBeFocused();
  await page.keyboard.press('Enter');
  const workspace = page.locator('[data-portfolio-authoring]');
  await expect(workspace).toBeVisible();
  const description = workspace.locator('[name="description"]');
  const original = await description.inputValue();
  await description.fill('Unsaved changes');
  await page.keyboard.press('Escape');
  await expect(page.locator('#portfolio-confirm [data-confirm="0"]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(description).toBeFocused();
  await expect(description).toHaveValue('Unsaved changes');
  await description.fill(original);
  await page.keyboard.press('Escape');
  await expect(edit).toBeFocused();
}

test('keyboard access across hosted Logs, Portfolio, shortcut help and account dialogs', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' || /content security policy/iu.test(message.text())) errors.push(message.text());
  });
  await keyboardFixtures(page);
  await page.goto('/ui/?tab=logs');
  await expect(page.locator(LOGS_TAB)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Tab');
  await expect(page.locator('.skip-link')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#console-main')).toBeFocused();
  await checkLogs(page);
  await checkPortfolio(page);
  await page.keyboard.press('Shift+Slash');
  const close = page.locator(`${HELP} button`);
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.element-card').last().locator('[data-action="edit"]')).toBeFocused();
  const trigger = page.locator('#shortcut-trigger');
  await trigger.press('Enter');
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(trigger).toBeFocused();
  await page.locator('#site-account').click();
  await page.locator('#account-security').click();
  await expect(page.locator('.security-close')).toBeFocused();
  await page.keyboard.press('?');
  await expect(page.locator(HELP)).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#site-account')).toBeFocused();
  expect(errors).toEqual([]);
});
