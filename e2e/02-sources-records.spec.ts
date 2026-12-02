import { expect, test } from '@playwright/test';
import { BASE, login, trackPageErrors } from './helpers.js';
import { E2E_PASS, E2E_USER } from './constants.js';

test('the Sources page lists the connected provider and Explore opens its records', async ({ page }) => {
  const errors = trackPageErrors(page);
  await login(page, E2E_USER, E2E_PASS);
  await page.goto(`${BASE}/sources`);
  await expect(page.getByText('Fake Regional Health').first()).toBeVisible({ timeout: 20_000 });
  await page.goto(`${BASE}/explore`);
  const tile = page.locator('app-medical-sources-card', { hasText: 'Fake Regional Health' }).locator('.card-body').first();
  await expect(tile).toBeVisible({ timeout: 20_000 });
  await tile.click();
  await expect(page).toHaveURL(/\/explore\/source-\d+/, { timeout: 20_000 });
  // The source page counts what the fake provider sent: 3 Conditions, 1 "Medication taken".
  const conditionRow = page.locator('.list-group-item, li, a, tr').filter({ hasText: /^\s*Condition\s*3\s*$/ }).first();
  await expect(conditionRow).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Medication taken')).toBeVisible();
  await conditionRow.click();
  await expect(page.getByText(/synthetic Condition/i).first()).toBeVisible({ timeout: 20_000 });
  expect(errors, errors.join('\n')).toEqual([]);
});

// yourphr#916. "Sync now" is set-and-walk-away: the page is told it started, not made to wait for
// the whole sync, and a notice says how it ended.
test('Sync now starts the sync, returns at once, and a notice says it finished', async ({ page }) => {
  const errors = trackPageErrors(page);
  await login(page, E2E_USER, E2E_PASS);
  await page.goto(`${BASE}/sources`);
  const tile = page.locator('app-medical-sources-card', { hasText: 'Fake Regional Health' }).locator('.card-body').first();
  await expect(tile).toBeVisible({ timeout: 20_000 });
  await tile.click();
  const syncResponse = page.waitForResponse((r) => r.url().endsWith('/secure/source/source-1/sync') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Actions' }).click();
  await page.getByRole('button', { name: 'Sync', exact: true }).click();
  expect((await syncResponse).status()).toBe(202);
  await expect(page.getByText(/Syncing Fake Regional Health/)).toBeVisible({ timeout: 20_000 });
  // The outcome arrives as a notice, on its own.
  const banner = page.getByTestId('notification-banner');
  await expect(banner).toContainText('Sync of Fake Regional Health finished', { timeout: 30_000 });
  await banner.getByRole('button', { name: 'Dismiss' }).first().click();
  expect(errors, errors.join('\n')).toEqual([]);
});
