import * as http from 'node:http';
import * as https from 'node:https';
import type * as vscode from 'vscode';

const REQUEST_TIMEOUT_MS = 1_500;
const RETRY_INTERVAL_MS = 500;

function abortError(): Error {
  const error = new Error('HTTP readiness check cancelled.');
  error.name = 'AbortError';
  return error;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function probe(url: URL, timeoutMs: number, signal?: AbortSignal): Promise<number | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const client = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (status: number | undefined): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(status);
    };
    const request = client.get(url, { timeout: timeoutMs }, (response) => {
      response.resume();
      finish(response.statusCode);
    });
    const onAbort = (): void => {
      request.destroy(abortError());
      finish(undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    request.once('timeout', () => request.destroy(new Error('HTTP probe timed out')));
    request.once('error', () => finish(undefined));
  });
}

async function probeWithRootFallback(
  candidate: URL,
  deadline: number,
  signal?: AbortSignal
): Promise<{ readyUrl?: URL; lastStatus?: number; errorText: string }> {
  const remaining = Math.max(1, deadline - Date.now());
  const status = await probe(candidate, Math.min(REQUEST_TIMEOUT_MS, remaining), signal);
  if (status !== undefined && status >= 200 && status < 400) {
    return { readyUrl: candidate, lastStatus: status, errorText: '' };
  }
  if (status === 404 && candidate.pathname !== '/') {
    const root = new URL('/', candidate);
    const rootStatus = await probe(root, Math.min(REQUEST_TIMEOUT_MS, Math.max(1, deadline - Date.now())), signal);
    if (rootStatus !== undefined && rootStatus >= 200 && rootStatus < 400) {
      return { readyUrl: root, lastStatus: rootStatus, errorText: '' };
    }
    return {
      lastStatus: rootStatus ?? status,
      errorText: `HTTP ${status} at ${candidate.toString()}; root returned ${rootStatus ?? 'no response'}.`,
    };
  }
  return {
    lastStatus: status,
    errorText: status !== undefined
      ? `HTTP ${status} from ${candidate.toString()}.`
      : `No HTTP response from ${candidate.toString()}.`,
  };
}

async function waitUntilHttpReady(url: URL, timeoutMs: number, signal?: AbortSignal): Promise<URL> {
  const deadline = Date.now() + timeoutMs;
  const host = url.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' ||
    host === '0.0.0.0' || host === '[::]' || host === '::' || host === '[::1]' || host === '::1';

  let lastError = 'No HTTP response received.';
  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError();
    if (isLoopback) {
      const ipv4 = new URL(url.toString());
      ipv4.hostname = '127.0.0.1';
      const ipv4Check = await probeWithRootFallback(ipv4, deadline, signal);
      if (ipv4Check.readyUrl) return ipv4Check.readyUrl;
      lastError = ipv4Check.errorText;

      if (ipv4Check.lastStatus === undefined && !signal?.aborted) {
        const ipv6 = new URL(url.toString());
        ipv6.hostname = '[::1]';
        const ipv6Check = await probeWithRootFallback(ipv6, deadline, signal);
        if (ipv6Check.readyUrl) {
          if (host === 'localhost') {
            const preferred = new URL(url.toString());
            preferred.pathname = ipv6Check.readyUrl.pathname;
            return preferred;
          }
          return ipv6Check.readyUrl;
        }
      }
    } else {
      const direct = await probeWithRootFallback(url, deadline, signal);
      if (direct.readyUrl) return direct.readyUrl;
      lastError = direct.errorText;
    }

    if (signal?.aborted) throw abortError();
    await wait(Math.min(RETRY_INTERVAL_MS, Math.max(0, deadline - Date.now())), signal);
  }
  if (signal?.aborted) throw abortError();
  throw new Error(`Frontend did not become HTTP-ready within ${timeoutMs}ms: ${lastError}`);
}

export async function openFrontendUrl(
  vscodeApi: typeof vscode,
  url: string,
  browser: 'external' | 'simpleBrowser' = 'external',
  timeoutMs = 30_000,
  signal?: AbortSignal
): Promise<void> {
  const target = new URL(url);
  const readyUrl = await waitUntilHttpReady(target, timeoutMs, signal);
  if (signal?.aborted) throw abortError();
  if (browser === 'simpleBrowser') {
    await vscodeApi.commands.executeCommand('simpleBrowser.show', readyUrl.toString());
    return;
  }
  await vscodeApi.env.openExternal(vscodeApi.Uri.parse(readyUrl.toString()));
}
