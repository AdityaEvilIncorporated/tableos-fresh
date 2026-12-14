// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UpdateStatusView } from '../../shared/updates.ts';
import { UpdatesPage, WhatsNewPage } from './UpdatesPage.tsx';

/** The Windows app's Updates screen and the "What's new" page after an update (Wave 0 task 0.6). */
const base: UpdateStatusView = {
  current: '1.2.0', stage: 'waiting', message: 'Version 1.3.0 is ready. It installs by itself when the outlet is quiet.', available: '1.3.0',
  progress: null, lastCheckAt: null, blockers: ['A shift is open. The update installs after the shift is closed.'],
  notes: [{ version: '1.2.0', text: '## 1.2.0\n- Faster bills\n- Tips on the bill' }], showNotesFor: '1.2.0', rolledBack: null,
};

function serve(s: UpdateStatusView) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const body = url === '/api/hub/update' ? s : { message: 'Checked for updates.' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Windows app updates screens', () => {
  it('shows the version, what the update waits for, and the notes', async () => {
    const calls = serve(base);
    render(<MemoryRouter><UpdatesPage /></MemoryRouter>);
    expect(await screen.findByText('This PC runs TableOS 1.2.0')).toBeTruthy();
    expect(screen.getByText('A shift is open. The update installs after the shift is closed.')).toBeTruthy();
    expect(screen.getByText('Tips on the bill')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('Checked for updates.')).toBeTruthy();
    expect(calls).toContain('POST /api/hub/update/check');
  });

  it('says plainly when a version rolled back', async () => {
    serve({ ...base, stage: 'up_to_date', blockers: [], rolledBack: { from: '1.3.0', to: '1.2.0', at: '2027-01-05T03:00:00Z', reason: 'Version 1.3.0 could not start.' } });
    render(<MemoryRouter><UpdatesPage /></MemoryRouter>);
    expect(await screen.findByText(/Version 1.3.0 did not start on this PC, so TableOS went back to 1.2.0/)).toBeTruthy();
  });

  it('shows what is new once, then goes to the tables', async () => {
    const calls = serve(base);
    render(
      <MemoryRouter initialEntries={['/whats-new']}>
        <Routes>
          <Route path="/whats-new" element={<WhatsNewPage />} />
          <Route path="/tables" element={<h1>Tables</h1>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: "What's new in TableOS 1.2.0" })).toBeTruthy();
    expect(await screen.findByText('Faster bills')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to tables' }));
    expect(await screen.findByRole('heading', { name: 'Tables' })).toBeTruthy();
    expect(calls).toContain('POST /api/hub/update/notes-seen');
  });
});
