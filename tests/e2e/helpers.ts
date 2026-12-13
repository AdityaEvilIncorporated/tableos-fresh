import { expect, type Page } from '@playwright/test';

/** Sign in as the Demo Dhaba owner through the UI; lands on the tables screen as Priya. */
export async function ownerSignIn(page: Page) {
  await page.goto('/login');
  await page.getByLabel('Email').fill('owner@demo.test');
  await page.getByLabel('Password').fill('demo-owner-pass');
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL(/\/tables/);
  await expect(page.getByRole('status')).toContainText('Priya (Owner)');
}

import AxeBuilder from '@axe-core/playwright';
import { base32Decode, totp } from '../../src/core/totp.ts';
import { ADMIN_TOTP_BASE32 } from '../../src/db/seed-data.ts';

/** WCAG 2.1 AA violations on the page, as readable lines. */
export async function axeViolations(page: Page) {
  const r = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  return r.violations.map((v) => `${v.id}: ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
}
export const sidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** Sign in to the control center (seeded admins share one authenticator key). Defaults to the onboarding agent. */
export async function adminSignIn(page: Page, email = 'agent@tableos.test', password = 'demo-agent-pass') {
  await page.goto('/admin/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authentication code').fill(totp(base32Decode(ADMIN_TOTP_BASE32), Date.now()));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL(/\/restaurants$/);
}
