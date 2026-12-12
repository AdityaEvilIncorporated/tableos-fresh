import { mkdir, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import path from 'node:path';
import { renderEscpos } from './render.ts';

/** Thrown for any delivery failure; message is shown to staff next to Retry. */
export class PrintError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'PrintError';
  }
}

export interface NetworkTarget {
  host: string;
  port?: number;
  timeoutMs?: number;
}

const secs = (ms: number) => {
  const n = Math.max(1, Math.round(ms / 1000));
  return `${n} second${n === 1 ? '' : 's'}`;
};

/** Send raw bytes to a network ESC/POS printer over TCP (default port 9100). */
export function sendNetwork(target: NetworkTarget, bytes: Uint8Array): Promise<void> {
  const port = target.port ?? 9100;
  const timeoutMs = target.timeoutMs ?? 5000;
  const where = `${target.host}:${port}`;
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (e: PrintError) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(e);
    };
    const socket = connect({ host: target.host, port });
    socket.setTimeout(timeoutMs, () =>
      fail(new PrintError(`Printer at ${where} did not respond within ${secs(timeoutMs)}. Check that it is switched on and connected to the network, then press Retry.`, 'printer_timeout')),
    );
    socket.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') {
        fail(new PrintError(`Printer at ${where} refused the connection. Check the printer's IP address in Settings > Printer, then press Retry.`, 'printer_refused'));
      } else {
        fail(new PrintError(`Printer at ${where} could not be reached (${err.code ?? 'network error'}). Check that it is on the same network as this PC, then press Retry.`, 'printer_unreachable'));
      }
    });
    const done = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve();
    };
    // Printers send no acknowledgement. Success is the printer closing its side after our data,
    // or, for printers that keep the connection open, a short quiet moment after the data left.
    // A printer that stops reading stalls the write, so the inactivity timeout above still fires.
    socket.on('close', done);
    socket.on('connect', () => {
      socket.end(Buffer.from(bytes), () => {
        setTimeout(done, Math.min(1000, timeoutMs * 2)).unref();
      });
    });
  });
}

/** Virtual printer: keep <id>.bin (exact bytes) and <id>.txt (decoded lines) in dir. */
export async function sendVirtual(target: { dir: string; id: string }, bytes: Uint8Array): Promise<{ bin: string; txt: string }> {
  await mkdir(target.dir, { recursive: true });
  const bin = path.join(target.dir, `${target.id}.bin`);
  const txt = path.join(target.dir, `${target.id}.txt`);
  await writeFile(bin, bytes);
  await writeFile(txt, `${renderEscpos(bytes).join('\n')}\n`);
  return { bin, txt };
}

export const CLOUD_NETWORK_MESSAGE =
  "Network printing works only from the TableOS Windows app on the outlet's network. Switch Settings > Printer to Virtual, or install the Windows app.";

export type PrinterSettings = { mode: 'virtual' } | { mode: 'network'; host: string; port?: number };

export interface Transport {
  deliver(job: { id: string; bytes: Uint8Array }, settings: PrinterSettings): Promise<void>;
}

/**
 * The single delivery path. The bytes are the same in both modes; only where they go differs.
 * - virtualDir: where virtual jobs are saved as files (the hub); omit in the cloud (bytes stay in the database).
 * - allowNetwork: only the hub on the outlet's network may open printer sockets.
 */
export function createTransport(opts: { virtualDir?: string; allowNetwork: boolean; timeoutMs?: number }): Transport {
  return {
    async deliver(job, settings) {
      if (settings.mode === 'virtual') {
        if (opts.virtualDir) await sendVirtual({ dir: opts.virtualDir, id: job.id }, job.bytes);
        return;
      }
      if (!opts.allowNetwork) throw new PrintError(CLOUD_NETWORK_MESSAGE, 'network_printing_unavailable');
      await sendNetwork({ host: settings.host, port: settings.port, timeoutMs: opts.timeoutMs }, job.bytes);
    },
  };
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
export const isIPv4 = (s: string) => IPV4.test(s);
export const IPV4_MESSAGE = 'Enter an IPv4 address like 192.168.1.50.';
