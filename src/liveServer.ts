import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { openFrontendUrl } from './browser.js';

const RELOAD_PATH = '/__live_reload_events';
const RELOAD_SCRIPT = '<script>new EventSource("/__live_reload_events").addEventListener("reload",()=>location.reload())</script>';
const RELOAD_DELAY_MS = 150;
const IGNORED_DIRECTORIES = new Set(['node_modules', '.git', 'dist']);

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function resolveServedPath(root: string, requestPath: string): string | undefined {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(requestPath);
  } catch {
    return undefined;
  }
  return resolveDecodedServedPath(root, decodedPath);
}

function resolveDecodedServedPath(root: string, decodedPath: string): string | undefined {
  const relative = decodedPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const candidate = path.resolve(root, relative || 'index.html');
  return isWithinRoot(root, candidate) ? candidate : undefined;
}

export function mimeTypeForPath(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

export class StaticLiveServer implements vscode.Disposable {
  private server: http.Server | undefined;
  private watcher: vscode.FileSystemWatcher | undefined;
  private watcherSubscriptions: vscode.Disposable[] = [];
  private readonly eventClients = new Set<http.ServerResponse>();
  private debounceTimer: NodeJS.Timeout | undefined;
  private activePort: number | undefined;
  private starting: Promise<number> | undefined;
  private closing: Promise<void> | undefined;
  private browserAbort: AbortController | undefined;
  private disposed = false;

  constructor(
    private readonly vscodeApi: typeof vscode,
    private readonly output: vscode.OutputChannel,
    private readonly onStateChange: () => void
  ) {}

  get port(): number | undefined {
    return this.activePort;
  }

  start(directory: string, entryFile = 'index.html'): Promise<number> {
    if (this.disposed || this.server || this.starting) {
      const message = this.disposed
        ? 'The static live server is shutting down.'
        : this.server
          ? 'The static live server is already running.'
          : 'The static live server is already starting.';
      const error = new Error(message);
      this.output.appendLine(`[live server] ERROR: ${message}`);
      return Promise.reject(error);
    }
    const browserAbort = new AbortController();
    this.browserAbort = browserAbort;
    const startup = this.startServer(directory, entryFile, browserAbort);
    this.starting = startup;
    return startup.finally(() => {
      if (this.starting === startup) this.starting = undefined;
      if (this.browserAbort === browserAbort) this.browserAbort = undefined;
    });
  }

  private async startServer(
    directory: string,
    entryFile: string,
    browserAbort: AbortController
  ): Promise<number> {
    try {
      const root = await fs.realpath(directory);
      const { server, port } = await this.bind(root);
      this.server = server;
      this.activePort = port;
      try {
        this.watch(root);
      } catch (error) {
        for (const subscription of this.watcherSubscriptions) subscription.dispose();
        this.watcherSubscriptions = [];
        this.watcher?.dispose();
        this.watcher = undefined;
        this.server = undefined;
        this.activePort = undefined;
        this.onStateChange();
        await new Promise<void>((resolve, reject) => {
          server.close((closeError) => closeError ? reject(closeError) : resolve());
        });
        throw error;
      }
      this.output.appendLine(`[live server] Serving ${root} at http://127.0.0.1:${port}/`);
      this.onStateChange();

      const browser = this.vscodeApi.workspace.getConfiguration('launchpilot')
        .get<'external' | 'simpleBrowser'>('browser', 'external');
      const target = `http://127.0.0.1:${port}/${entryFile.split(/[\\/]/).map(encodeURIComponent).join('/')}`;
      try {
        await openFrontendUrl(this.vscodeApi, target, browser, 5_000, browserAbort.signal);
      } catch (error) {
        if (browserAbort.signal.aborted && error instanceof Error && error.name === 'AbortError') {
          this.output.appendLine('[live server] Browser opening cancelled because the server stopped.');
          return port;
        }
        throw error;
      }
      return port;
    } catch (error) {
      const message = messageOf(error).replace(/\r?\n/g, ' ');
      this.output.appendLine(`[live server] ERROR: ${message}`);
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.closing) return this.closing;
    const closing = this.stopServer();
    this.closing = closing;
    return closing.finally(() => {
      if (this.closing === closing) this.closing = undefined;
    });
  }

  private async stopServer(): Promise<void> {
    const startup = this.starting;
    this.browserAbort?.abort();
    if (!this.server && startup) {
      try {
        await startup;
      } catch (error) {
        this.output.appendLine(`[live server] ERROR: Startup ended before stop: ${messageOf(error)}`);
        return;
      }
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    for (const subscription of this.watcherSubscriptions) subscription.dispose();
    this.watcherSubscriptions = [];
    this.watcher?.dispose();
    this.watcher = undefined;

    for (const client of this.eventClients) client.destroy();
    this.eventClients.clear();

    const server = this.server;
    this.server = undefined;
    this.activePort = undefined;
    this.onStateChange();
    if (server) {
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
      server.closeAllConnections();
      await closed;
    }
    if (startup) {
      try {
        await startup;
      } catch (error) {
        this.output.appendLine(`[live server] ERROR: Startup ended before stop: ${messageOf(error)}`);
      }
    }
    this.output.appendLine('[live server] Stopped.');
  }

  dispose(): void {
    this.disposed = true;
    void this.stop().catch((error: unknown) => {
      this.output.appendLine(`[live server] ERROR: Could not stop cleanly: ${messageOf(error)}`);
    });
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  private async bind(root: string): Promise<{ server: http.Server; port: number }> {
    for (let port = 5500; port <= 65535; port += 1) {
      const server = http.createServer((request, response) => {
        void this.handleRequest(root, request, response).catch((error: unknown) => {
          this.output.appendLine(`[live server] ERROR: ${messageOf(error).replace(/\r?\n/g, ' ')}`);
          if (!response.headersSent) response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          response.end('Internal Server Error');
        });
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: NodeJS.ErrnoException): void => reject(error);
          server.once('error', onError);
          server.listen(port, '127.0.0.1', () => {
            server.removeListener('error', onError);
            resolve();
          });
        });
        server.on('error', (error) => {
          this.output.appendLine(`[live server] ERROR: ${messageOf(error)}`);
        });
        return { server, port };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
      }
    }
    throw new Error('No available TCP port was found between 5500 and 65535.');
  }

  private watch(root: string): void {
    const watcher = this.vscodeApi.workspace.createFileSystemWatcher(
      new this.vscodeApi.RelativePattern(root, '**/*')
    );
    this.watcher = watcher;
    this.watcherSubscriptions = [
      watcher.onDidChange((uri) => this.scheduleReload(root, uri)),
      watcher.onDidCreate((uri) => this.scheduleReload(root, uri)),
      watcher.onDidDelete((uri) => this.scheduleReload(root, uri)),
    ];
  }

  private scheduleReload(root: string, uri: vscode.Uri): void {
    const relative = path.relative(root, uri.fsPath);
    if (relative.split(path.sep).some((part) => IGNORED_DIRECTORIES.has(part))) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      for (const client of this.eventClients) {
        if (!client.destroyed) client.write('event: reload\ndata: {}\n\n');
      }
    }, RELOAD_DELAY_MS);
  }

  private async handleRequest(
    root: string,
    request: http.IncomingMessage,
    response: http.ServerResponse
  ): Promise<void> {
    const rawPath = (request.url ?? '/').split('?', 1)[0] ?? '/';
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Bad Request');
      return;
    }

    if (decodedPath === RELOAD_PATH) {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      response.write(': connected\n\n');
      this.eventClients.add(response);
      response.once('close', () => this.eventClients.delete(response));
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Method Not Allowed');
      return;
    }

    const filePath = resolveDecodedServedPath(root, decodedPath);
    if (!filePath) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Forbidden');
      return;
    }

    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' ||
          (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not Found');
        return;
      }
      throw error;
    }
    const target = stat.isDirectory() ? path.join(filePath, 'index.html') : filePath;

    let canonicalTarget: string;
    try {
      canonicalTarget = await fs.realpath(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' ||
          (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end('Not Found');
        return;
      }
      throw error;
    }
    if (!isWithinRoot(root, canonicalTarget)) {
      response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Forbidden');
      return;
    }

    const content = await fs.readFile(canonicalTarget);
    const contentType = mimeTypeForPath(canonicalTarget);
    const body = contentType.startsWith('text/html')
      ? Buffer.from(this.injectReloadScript(content.toString('utf8')))
      : content;
    response.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  }

  private injectReloadScript(html: string): string {
    const closeBody = /<\/body\s*>/i.exec(html);
    if (!closeBody || closeBody.index === undefined) return `${html}${RELOAD_SCRIPT}`;
    return `${html.slice(0, closeBody.index)}${RELOAD_SCRIPT}${html.slice(closeBody.index)}`;
  }
}
