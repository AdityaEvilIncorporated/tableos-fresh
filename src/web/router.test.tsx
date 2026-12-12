// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { AppRoutes } from './router.tsx';

afterEach(cleanup);

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppRoutes />
    </MemoryRouter>,
  );
}

describe('SPA shell', () => {
  it('shows the POS nav with the current page marked and the status bar', () => {
    renderAt('/tables');
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const current = nav.querySelector('[aria-current="page"]');
    expect(current?.textContent).toContain('Tables');
    expect(screen.getByRole('status').textContent).toContain('All changes synced');
  });

  it('serves the control center restaurants page', () => {
    renderAt('/restaurants');
    expect(screen.getByRole('heading', { name: 'Restaurants' })).toBeTruthy();
  });

  it('shows a helpful not found page', () => {
    renderAt('/nope');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to TableOS' })).toBeTruthy();
  });
});
