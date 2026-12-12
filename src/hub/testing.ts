import { createHub, type Hub } from './hub.ts';

export interface TestHubOptions {
  dataDir: string;
  serverUrl?: string;
  email?: string;
  password?: string;
  mode: 'connect' | 'restore' | 'existing';
  syncIntervalMs?: number;
}

/**
 * Start a hub in this process on a free local port, for tests.
 * Rejects with the cloud's message when Connect this PC is refused.
 */
export function startTestHub(o: TestHubOptions): Promise<Hub> {
  return createHub({ ...o, port: 0, host: '127.0.0.1' });
}
