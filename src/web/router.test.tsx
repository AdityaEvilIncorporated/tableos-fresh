// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppRoutes } from './router.tsx';

afterEach(cleanup);
const at = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
    </MemoryRouter>,
  );

describe('SPA shell', () => {
  it('shows the POS nav with the current page marked, and the status bar', () => {
    at('/tables');
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toContain('Tables');
    expect(screen.getByRole('status').textContent).toContain('All changes synced');
  });
  it('serves the control center page to an admin', async () => {
    vi.stubGlobal('fetch', async (url: string) => {
      const body = url === '/api/me' ? { kind: 'user', role: 'admin', permissions: [] } : { restaurants: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      at('/restaurants');
      expect(await screen.findByRole('heading', { name: 'Restaurants' })).toBeTruthy();
      expect(await screen.findByText('No restaurants yet. Add the first one.')).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('shows a helpful not found page', () => {
    at('/nope');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to TableOS' })).toBeTruthy();
  });
});
