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
