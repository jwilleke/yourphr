import { expect, test } from '@playwright/test';
import { BASE, adminPassword, login } from './helpers.js';

// yourphr#782: a click that cannot complete must say so. On 2026-09-26 every button on /admin looked
// dead while the server was stuck: the route guard's GET /api/secure/account/me stayed pending, the
// navigation never finished, and nothing appeared on screen. Here the same call is made to hang, and
// to fail, in the middle of a click, and the person must see a plain message within a few seconds.

const ME = '**/api/secure/account/me';
const NOT_ANSWERING = /server isn't answering/i;

test('a click whose sign-in check hangs says the server is not answering, within seconds', async ({ page }) => {
  await login(page, 'admin', adminPassword());
  await page.goto(`${BASE}/dashboard`);
  const nav = page.locator('.az-header-menu');
  await expect(nav).toBeVisible({ timeout: 15_000 });

  // From now on the server never answers who is signed in.
  await page.route(ME, () => { /* held open: never fulfilled, never continued */ });
  await nav.getByRole('link', { name: /sources/i }).first().click();

  await expect(page.getByText(NOT_ANSWERING)).toBeVisible({ timeout: 15_000 });
  // The person stays where they were; they are not bounced to sign-in as if signed out.
  await expect(page).toHaveURL(/\/dashboard/);
});

test('an admin door whose check cannot reach the server says so, and does not look like "not allowed"', async ({ page }) => {
  await login(page, 'admin', adminPassword());
  await page.goto(`${BASE}/admin`);
  await expect(page.getByRole('link', { name: /manage users/i })).toBeVisible({ timeout: 15_000 });

  await page.route(ME, (route) => route.abort('connectionrefused'));
  await page.getByRole('link', { name: /manage users/i }).click();

  await expect(page.getByText(NOT_ANSWERING)).toBeVisible({ timeout: 15_000 });
  // An admin who cannot be checked is not redirected to the dashboard as a non-admin would be.
  await expect(page).toHaveURL(/\/admin$/);
});
