import {expect, test} from '@playwright/test';
import {BASE, login, trackPageErrors} from './helpers.js';
import {E2E_PASS, E2E_USER} from './constants.js';

// The Date Format preference on /account-profile (like ngdpbase /profile), kept on the account.
// Default ISO yyyy-MM-dd = dates exactly as the source sent them. A chosen pattern reformats only a
// full date, from its own digits; year-only and month-only values stay as sent. The journey puts the
// default back, so no other spec sees the choice.
test('a person picks a Date Format on Account Profile; it is kept on the account and cards follow it at the precision sent', async ({page}) => {
  const errors = trackPageErrors(page);
  await login(page, E2E_USER, E2E_PASS);

  const me = async () => (await (await page.request.get(`${BASE}/api/secure/account/me`)).json()).data;
  expect(['', 'yyyy-MM-dd']).toContain((await me()).preferences.date_format);

  // An implant placed on a full date, so a Device card has a date to show.
  await page.goto(`${BASE}/resource/add`);
  await page.selectOption('#entry-kind', 'implant');
  await page.fill('#entry-name', 'Synthetic date-format stent');
  await page.fill('#implant-insertion-date', '2019-02-03');
  const saving = page.waitForResponse(response => response.url().endsWith('/api/secure/resource/patient-entry')
    && response.request().method() === 'POST');
  await page.getByRole('button', {name: 'Save record', exact: true}).click();
  const saved = (await (await saving).json() as {data: {source_id: string; source_resource_id: string}}).data;
  const deviceUrl = `${BASE}/explore/${saved.source_id}/resource/${saved.source_resource_id}`;
  await page.goto(deviceUrl);
  await expect(page.locator('fhir-device')).toContainText('2019-02-03', {timeout: 20_000});

  await page.goto(`${BASE}/account-profile`);
  const select = page.locator('#dateFormat');
  await expect(select).toHaveValue('yyyy-MM-dd', {timeout: 20_000});
  const preview = page.locator('#dateFormatPreview .date-preview');
  await expect(preview).toHaveText(['2026-11-29', '2026-11-29T09:56:00-05:00', '2026-11', '2026']);

  await select.selectOption('MM/dd/yyyy');
  await expect(preview).toHaveText(['11/29/2026', '11/29/2026 09:56:00-05:00', '2026-11', '2026']);
  await page.locator('#saveDateFormat').click();
  await expect(page.getByText('Date format saved.')).toBeVisible();
  expect((await me()).preferences.date_format).toBe('MM/dd/yyyy');

  // It is the account's, not the page's: a reload reads it back.
  await page.reload();
  await expect(page.locator('#dateFormat')).toHaveValue('MM/dd/yyyy', {timeout: 20_000});

  await page.goto(deviceUrl);
  await expect(page.locator('fhir-device')).toContainText('02/03/2019', {timeout: 20_000});
  await expect(page.locator('fhir-device')).not.toContainText('2019-02-03');

  // Back to the default: ISO, exactly as sent.
  await page.goto(`${BASE}/account-profile`);
  await page.locator('#dateFormat').selectOption('yyyy-MM-dd');
  await page.locator('#saveDateFormat').click();
  await expect(page.getByText('Date format saved.')).toBeVisible();
  await page.goto(deviceUrl);
  await expect(page.locator('fhir-device')).toContainText('2019-02-03', {timeout: 20_000});
  expect(errors).toEqual([]);
});
