import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type * as vscode from 'vscode';
import {
  detectPackageManager,
  discoverProjectFromManifests,
  loadLaunchPilotConfig,
  parseComposePort,
  writeLaunchPilotConfig,
} from '../src/discovery.js';
import { getEnhancedEnv } from '../src/env.js';
import { mimeTypeForPath, resolveServedPath, StaticLiveServer } from '../src/liveServer.js';
import { getServiceStartOrder, OutputChannelLike, ServiceOrchestrator, stripAnsi } from '../src/orchestrator.js';
import { SingleFileRunner } from '../src/runner.js';
import { ServiceConfig, validateLaunchPilotConfig } from '../src/types.js';

async function reserveEphemeralPort(host: string): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'launchpilot-test-'));
  tempDirs.push(dir);
  return dir;
}

function outputFactory(logs: string[]): (name: string) => OutputChannelLike {
  return (name) => ({
    append: (value) => logs.push(`${name}: ${value}`),
    appendLine: (value) => logs.push(`${name}: ${value}`),
    show: () => {},
    dispose: () => {},
  });
}

function vscodeOutput(logs: string[]): vscode.OutputChannel {
  return {
    append: (value: string) => logs.push(value),
    appendLine: (value: string) => logs.push(value),
    show: () => {},
    dispose: () => {},
  } as unknown as vscode.OutputChannel;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('service discovery', () => {
  it('detects lockfiles and published ports in short and long Compose forms', async () => {
    const root = await makeTempDir();
    const service = path.join(root, 'apps', 'api');
    await fs.mkdir(service, { recursive: true });
    await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), '');
    assert.equal(detectPackageManager(service, root, [path.join(root, 'pnpm-lock.yaml')]), 'pnpm');
    assert.equal(parseComposePort(['127.0.0.1:5432:5432']), 5432);
    assert.equal(parseComposePort([{ target: 6379, published: '16379' }]), 16379);
  });

  it('uses the workspace virtual environment for discovered FastAPI services', async () => {
    const root = await makeTempDir();
    const api = path.join(root, 'services', 'api');
    const scripts = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
    await fs.mkdir(api, { recursive: true });
    await fs.mkdir(scripts, { recursive: true });
    const pyproject = path.join(api, 'pyproject.toml');
    await fs.writeFile(pyproject, '[project]\ndependencies = ["fastapi"]\n');
    await fs.writeFile(path.join(api, 'main.py'), 'app = None\n');
    const python = path.join(scripts, process.platform === 'win32' ? 'python.exe' : 'python');
    const uvicorn = path.join(scripts, process.platform === 'win32' ? 'uvicorn.exe' : 'uvicorn');
    await fs.writeFile(python, '');
    await fs.writeFile(uvicorn, '');
    if (process.platform !== 'win32') {
      await fs.chmod(python, 0o755);
      await fs.chmod(uvicorn, 0o755);
    }

    const { config } = await discoverProjectFromManifests(root, [pyproject]);
    assert.equal(config.services.length, 1);
    assert.equal(config.services[0]?.role, 'backend');
    assert.equal(config.services[0]?.cwd, 'services/api');
    assert.ok(config.services[0]?.command.includes(path.join('.venv', process.platform === 'win32' ? 'Scripts' : 'bin',
      process.platform === 'win32' ? 'uvicorn.exe' : 'uvicorn')));
  });

  it('preserves an existing config unless overwrite is explicitly enabled', async () => {
    const root = await makeTempDir();
    const configPath = path.join(root, '.vscode', 'launchpilot.json');
    await fs.mkdir(path.dirname(configPath));
    await fs.writeFile(configPath, 'keep');
    const config = { version: 1 as const, services: [] };
    await assert.rejects(writeLaunchPilotConfig(root, config, false), /explicit overwrite confirmation/);
    assert.equal(await fs.readFile(configPath, 'utf8'), 'keep');
    await writeLaunchPilotConfig(root, config, true);
    assert.equal(JSON.parse(await fs.readFile(configPath, 'utf8')).version, 1);
  });

  it('normalizes a legacy uvicorn main target when the only entrypoint is in a package', async () => {
    const root = await makeTempDir();
    const backend = path.join(root, 'backend');
    await fs.mkdir(path.join(backend, 'app'), { recursive: true });
    await fs.mkdir(path.join(root, '.vscode'), { recursive: true });
    await fs.writeFile(path.join(backend, 'app', 'main.py'), 'app = None\n');
    await fs.writeFile(path.join(root, '.vscode', 'launchpilot.json'), JSON.stringify({
      version: 1,
      services: [{ name: 'backend', cwd: 'backend', command: 'uvicorn main:app --port 8000', role: 'backend' }],
    }));

    const config = await loadLaunchPilotConfig(root);
    assert.equal(config?.services[0]?.command, 'uvicorn app.main:app --port 8000');
  });

  it('prepends a service or workspace virtual environment to PATH', async () => {
    const root = await makeTempDir();
    const backend = path.join(root, 'backend');
    const scripts = path.join(backend, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
    await fs.mkdir(scripts, { recursive: true });
    const env = await getEnhancedEnv(backend, root);
    assert.equal(env[process.platform === 'win32' && env['Path'] !== undefined ? 'Path' : 'PATH']
      ?.split(path.delimiter)[0], scripts);
  });

  it('detects Compose infrastructure and package services, then sorts by role', async () => {
    const root = await makeTempDir();
    const apiDir = path.join(root, 'backend');
    const webDir = path.join(root, 'frontend');
    await fs.mkdir(apiDir);
    await fs.mkdir(webDir);

    const compose = path.join(root, 'docker-compose.yml');
    await fs.writeFile(compose, [
      'services:',
      '  postgres:',
      '    image: postgres:16',
      '    ports:',
      '      - "5432:5432"',
    ].join('\n'));

    const apiPackage = path.join(apiDir, 'package.json');
    await fs.writeFile(apiPackage, JSON.stringify({
      name: 'api',
      scripts: { dev: 'node server.js' },
      dependencies: { express: '^5.0.0' },
    }));
    const webPackage = path.join(webDir, 'package.json');
    await fs.writeFile(webPackage, JSON.stringify({
      name: 'web',
      scripts: { dev: 'vite --port 5174' },
      devDependencies: { vite: '^6.0.0' },
    }));

    const { config } = await discoverProjectFromManifests(root, [apiPackage, compose, webPackage]);
    assert.deepEqual(config.services.map((service) => service.role), ['infra', 'backend', 'frontend']);
    assert.equal(config.services[0]?.command, "docker compose -f 'docker-compose.yml' up -d 'postgres'");
    assert.equal(config.services[0]?.port, 5432);
    assert.equal(config.services[1]?.cwd, 'backend');
    assert.equal(config.services[2]?.port, 5174);
    assert.equal(config.services[2]?.url, 'http://127.0.0.1:5174');
  });

  it('validates the simple service schema and rejects duplicate names', () => {
    const service: ServiceConfig = {
      name: 'api',
      cwd: '.',
      command: 'npm run dev',
      role: 'backend',
    };
    assert.equal(validateLaunchPilotConfig({ version: 1, services: [service] }).services.length, 1);
    assert.throws(() => validateLaunchPilotConfig({ version: 1, services: [service, service] }), /Duplicate service name/);
  });

  it('reports the full path of a dependency cycle', () => {
    const services: ServiceConfig[] = [
      { name: 'api', cwd: '.', command: 'node api.js', role: 'backend', dependsOn: ['worker'] },
      { name: 'worker', cwd: '.', command: 'node worker.js', role: 'worker', dependsOn: ['api'] },
    ];
    assert.throws(() => getServiceStartOrder(services), /api -> worker -> api/);
  });
});

describe('static live server helpers', () => {
  it('resolves paths within the root and rejects encoded traversal', () => {
    const root = path.resolve(path.sep, 'workspace');
    assert.equal(resolveServedPath(root, '/index.html'), path.join(root, 'index.html'));
    assert.equal(resolveServedPath(root, '/%2e%2e/secret.txt'), undefined);
    assert.equal(resolveServedPath(root, '/nested/../../secret.txt'), undefined);
  });

  it('returns the configured MIME type and a safe fallback', () => {
    assert.equal(mimeTypeForPath('page.HTML'), 'text/html; charset=utf-8');
    assert.equal(mimeTypeForPath('asset.wasm'), 'application/wasm');
    assert.equal(mimeTypeForPath('asset.unknown'), 'application/octet-stream');
  });

  it('serves HTML with reload support, rejects traversal, and closes cleanly', async () => {
    const parent = await makeTempDir();
    const root = path.join(parent, 'site');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'index.html'), '<html><body>served</body></html>');
    await fs.writeFile(path.join(parent, 'secret.txt'), 'private');
    let fileChanged: ((uri: vscode.Uri) => void) | undefined;
    const watcher = {
      onDidChange: (listener: (uri: vscode.Uri) => void) => {
        fileChanged = listener;
        return { dispose: () => {} };
      },
      onDidCreate: () => ({ dispose: () => {} }),
      onDidDelete: () => ({ dispose: () => {} }),
      dispose: () => {},
    };
    let openedUrl = '';
    const api = {
      RelativePattern: class {
        constructor(_root: string, _pattern: string) {}
      },
      workspace: {
        createFileSystemWatcher: () => watcher,
        getConfiguration: () => ({ get: (_key: string, fallback: string) => fallback }),
      },
      Uri: { parse: (value: string) => ({ toString: () => value }) },
      env: {
        openExternal: async (uri: { toString(): string }) => {
          openedUrl = uri.toString();
        },
      },
    } as unknown as typeof vscode;
    const server = new StaticLiveServer(api, vscodeOutput([]), () => {});

    const get = async (port: number, requestPath: string) => new Promise<{
      status: number;
      contentType: string | undefined;
      body: string;
    }>((resolve, reject) => {
      const request = http.get({ host: '127.0.0.1', port, path: requestPath }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.once('end', () => resolve({
          status: response.statusCode ?? 0,
          contentType: response.headers['content-type'],
          body,
        }));
      });
      request.once('error', reject);
    });
    let reloadReceived = false;
    let resolveConnected: (() => void) | undefined;
    let rejectConnected: ((error: Error) => void) | undefined;
    let resolveReload: (() => void) | undefined;
    let rejectReload: ((error: Error) => void) | undefined;
    const connected = new Promise<void>((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });
    const reloaded = new Promise<void>((resolve, reject) => {
      resolveReload = resolve;
      rejectReload = reject;
    });
    let eventRequest: http.ClientRequest | undefined;

    try {
      const port = await server.start(root);
      assert.equal(openedUrl, `http://127.0.0.1:${port}/index.html`);
      const html = await get(port, '/index.html');
      assert.equal(html.status, 200);
      assert.equal(html.contentType, 'text/html; charset=utf-8');
      assert.ok(html.body.includes('EventSource("/__live_reload_events")'));
      assert.ok(html.body.indexOf('EventSource') < html.body.indexOf('</body>'));
      const traversal = await get(port, '/%2e%2e/secret.txt');
      assert.equal(traversal.status, 403);
      assert.equal(traversal.body, 'Forbidden');
      eventRequest = http.get({ host: '127.0.0.1', port, path: '/__live_reload_events' }, (response) => {
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          resolveConnected?.();
          if (chunk.includes('event: reload')) {
            reloadReceived = true;
            resolveReload?.();
          }
        });
      });
      eventRequest.once('error', (error) => {
        if (!reloadReceived) {
          rejectConnected?.(error);
          rejectReload?.(error);
        }
      });
      await connected;
      fileChanged?.({ fsPath: path.join(root, 'index.html') } as vscode.Uri);
      const reloadTimeout = setTimeout(() => {
        rejectReload?.(new Error('The live-reload event was not broadcast.'));
      }, 1_000);
      try {
        await reloaded;
      } finally {
        clearTimeout(reloadTimeout);
      }
      assert.equal(reloadReceived, true);
    } finally {
      eventRequest?.destroy();
      await server.stop();
    }
    assert.equal(server.port, undefined);
    const startup = server.start(root);
    const stopDuringStartup = server.stop();
    await Promise.all([startup, stopDuringStartup]);
    assert.equal(server.port, undefined);
  });
});

describe('single-file runner', () => {
  it('runs the active file and terminates an active process on request', async () => {
    const root = await makeTempDir();
    const file = path.join(root, 'active.js');
    const logs: string[] = [];
    const output = vscodeOutput(logs);
    const makeRunner = (contents: string): SingleFileRunner => {
      const document = {
        uri: { scheme: 'file', fsPath: file },
        isDirty: false,
        save: async () => true,
        getText: () => contents,
      };
      const editor = { document, selection: { isEmpty: true } };
      const api = {
        window: { activeTextEditor: editor },
        workspace: {
          getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
          getWorkspaceFolder: () => ({ uri: { fsPath: root } }),
        },
      } as unknown as typeof vscode;
      return new SingleFileRunner(api, output);
    };

    await fs.writeFile(file, "process.stdout.write('runner-ok')\n");
    const completed = makeRunner('');
    await completed.runActiveFile();
    await completed.shutdown();
    assert.ok(logs.join('').includes('runner-ok'));
    assert.ok(logs.some((line) => line.includes('EXIT code=0')));

    logs.length = 0;
    await fs.writeFile(file, 'setInterval(() => {}, 1000)\n');
    const running = makeRunner('');
    const runPromise = running.runActiveFile();
    try {
      const deadline = Date.now() + 3_000;
      while (!logs.some((line) => line.includes('[runner] $')) && Date.now() < deadline) {
        await delay(10);
      }
      assert.ok(logs.some((line) => line.includes('[runner] $')));
      await running.stopActiveRun();
      await runPromise;
      assert.ok(logs.some((line) => line.includes('Run stopped')));
    } finally {
      await running.shutdown();
    }
  });
});

describe('service orchestration', () => {
  it('skips Compose services when Docker is unavailable and continues with app services', async () => {
    const root = await makeTempDir();
    const logs: string[] = [];
    let checks = 0;
    const orchestrator = new ServiceOrchestrator(
      root,
      outputFactory(logs),
      async () => {
        checks += 1;
        return {
          available: false,
          detail: 'daemon is stopped',
          diagnostics: [
            'Resolved Docker CLI: /test/docker',
            'docker info exit code=1, signal=none.',
            'docker info stderr: daemon is stopped',
          ],
        };
      }
    );
    orchestrator.setConfig({
      version: 1,
      services: [
        { name: 'redis', cwd: '.', command: 'docker compose up -d redis', role: 'infra', port: 6379 },
        { name: 'postgres', cwd: '.', command: 'docker compose up -d postgres', role: 'infra', port: 5432 },
        { name: 'worker', cwd: '.', command: 'node -e "setInterval(() => {}, 1000)"', role: 'worker' },
      ],
    });

    try {
      assert.equal(await orchestrator.startAll(), false);
      assert.equal(checks, 1);
      assert.deepEqual(orchestrator.getAllStates().map((state) => state.status), [
        'Failed',
        'Failed',
        'Running',
      ]);
      assert.ok(logs.some((line) => line.includes('Docker daemon unavailable — skipping redis')));
      assert.ok(logs.some((line) => line.includes('Docker daemon unavailable — skipping postgres')));
      assert.ok(logs.some((line) => line.includes('Resolved Docker CLI: /test/docker')));
      assert.ok(logs.some((line) => line.includes('docker info exit code=1')));
      assert.ok(logs.some((line) => line.includes('docker info stderr: daemon is stopped')));
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
    assert.ok(orchestrator.getAllStates().every((state) => state.status === 'Idle'));
  });

  it('starts Docker when Compose infrastructure is configured and the daemon is unavailable', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir();
    const runner = path.join(root, 'fake-compose.cjs');
    await fs.writeFile(runner, [
      '#!/usr/bin/env node',
      'process.exit(0);',
    ].join('\n'));
    await fs.chmod(runner, 0o755);
    const logs: string[] = [];
    let checks = 0;
    let launches = 0;
    const orchestrator = new ServiceOrchestrator(
      root,
      outputFactory(logs),
      async () => {
        checks += 1;
        return checks === 1
          ? { available: false, detail: 'daemon stopped', diagnostics: ['docker info exitCode=1.'] }
          : { available: true, executable: runner, composeCommand: 'docker', diagnostics: [] };
      },
      {
        mainOutput: outputFactory(logs)('LaunchPilot'),
        autoStartDocker: () => true,
        dockerEngineStarter: async (_env, _signal, report) => {
          launches += 1;
          report('Launcher started.');
          return 'Started test Docker launcher.';
        },
      }
    );
    orchestrator.setConfig({
      version: 1,
      services: [{
        name: 'infra-store',
        cwd: '.',
        command: 'docker compose up -d infra-store',
        role: 'infra',
        healthCheck: { type: 'process' },
        required: true,
      }],
    });

    try {
      assert.equal(await orchestrator.startAll(), true);
      assert.equal(checks, 2);
      assert.equal(launches, 1);
      assert.equal(orchestrator.getAllStates()[0]?.status, 'Running');
      assert.ok(logs.some((line) => line.includes('Started test Docker launcher.')));
      assert.ok(logs.some((line) => line.includes('Docker daemon is ready.')));
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('cancels Docker startup polling when Stop All is requested', async () => {
    const root = await makeTempDir();
    const logs: string[] = [];
    let launchRequested: (() => void) | undefined;
    const requested = new Promise<void>((resolve) => {
      launchRequested = resolve;
    });
    const orchestrator = new ServiceOrchestrator(
      root,
      outputFactory(logs),
      async () => ({
        available: false,
        detail: 'daemon stopped',
        diagnostics: ['docker info exitCode=1.'],
      }),
      {
        mainOutput: outputFactory(logs)('LaunchPilot'),
        autoStartDocker: () => true,
        dockerEngineStarter: async () => {
          launchRequested?.();
          return 'Started test Docker launcher.';
        },
      }
    );
    orchestrator.setConfig({
      version: 1,
      services: [{
        name: 'infra-store',
        cwd: '.',
        command: 'docker compose up -d infra-store',
        role: 'infra',
        required: true,
      }],
    });

    try {
      const start = orchestrator.startAll();
      await requested;
      await orchestrator.stopAll();
      assert.equal(await start, false);
      assert.equal(orchestrator.getAllStates()[0]?.status, 'Idle');
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('does not open a primary frontend until required backends settle and its HTTP URL is ready', async () => {
    const root = await makeTempDir();
    const server = http.createServer((_request, response) => {
      response.statusCode = 200;
      response.end('ready');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const dynamicPort = address.port;
    const configuredPort = await reserveEphemeralPort('127.0.0.1');
    const serverScript = path.join(root, 'frontend.cjs');
    await fs.writeFile(serverScript, [
      `console.log('Listening at http://127.0.0.1:${dynamicPort}/');`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const logs: string[] = [];
    const mainLogs: string[] = [];
    const orchestrator = new ServiceOrchestrator(root, outputFactory(logs), undefined, {
      mainOutput: outputFactory(mainLogs)('LaunchPilot'),
    });
    orchestrator.setConfig({
      version: 1,
      services: [
        {
          name: 'backend-service',
          cwd: '.',
          command: 'node -e "process.exit(1)"',
          role: 'backend',
          required: true,
        },
        {
          name: 'frontend-service',
          cwd: '.',
          command: 'node frontend.cjs',
          role: 'frontend',
          port: configuredPort,
          url: `http://127.0.0.1:${configuredPort}`,
        },
      ],
    });
    const openedUrls: string[] = [];
    orchestrator.onDidFrontendBecomeReady((service, url) => {
      assert.equal(service.name, 'frontend-service');
      assert.equal(orchestrator.isStarting(), true);
      assert.equal(orchestrator.getAllStates().find((state) => state.name === 'backend-service')?.status, 'Failed');
      assert.equal(orchestrator.getAllStates().find((state) => state.name === 'frontend-service')?.status, 'Running');
      openedUrls.push(url);
    });

    try {
      assert.equal(await orchestrator.startAll(), false);
      assert.equal(openedUrls.length, 1);
      assert.equal(openedUrls[0], `http://127.0.0.1:${dynamicPort}/`);
      assert.equal(orchestrator.getAllStates().find((state) => state.name === 'frontend-service')?.activePort, dynamicPort);
      assert.ok(mainLogs.some((line) => line.includes('Proceeding with failed backend service(s)')));
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('continues past failed infrastructure and starts a worker that remains alive', async () => {
    const root = await makeTempDir();
    const logs: string[] = [];
    const services: ServiceConfig[] = [
      { name: 'redis', cwd: '.', command: 'node -e "process.exit(1)"', role: 'infra' },
      {
        name: 'worker',
        cwd: '.',
        command: 'node -e "setInterval(() => {}, 1000)"',
        role: 'worker',
        dependsOn: ['redis'],
      },
    ];
    const orchestrator = new ServiceOrchestrator(root, outputFactory(logs));
    orchestrator.setConfig({ version: 1, services });

    try {
      assert.equal(await orchestrator.startAll(), false);
      assert.equal(orchestrator.getAllStates()[0]?.status, 'Failed');
      assert.equal(orchestrator.getAllStates()[1]?.status, 'Running');
      assert.ok(logs.some((line) => line.includes('redis') && line.includes('ERROR')));
      assert.ok(logs.some((line) =>
        line.includes('[WARN] Optional dependency "redis" failed; continuing startup')
      ));
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
    assert.ok(orchestrator.getAllStates().every((state) => state.status === 'Idle'));
  });

  it('runs legacy Compose commands without -d as detached Compose services', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir();
    const runner = path.join(root, 'fake-docker.cjs');
    const marker = path.join(root, 'compose-args.log');
    await fs.writeFile(runner, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    ].join('\n'));
    await fs.chmod(runner, 0o755);
    const service: ServiceConfig = {
      name: 'postgres',
      cwd: '.',
      command: 'docker compose -f docker-compose.yml up postgres',
      role: 'infra',
      healthCheck: { type: 'process' },
    };
    const orchestrator = new ServiceOrchestrator(root, outputFactory([]), async () => ({
      available: true,
      executable: runner,
      composeCommand: 'docker',
      diagnostics: [],
    }));
    orchestrator.setConfig({ version: 1, services: [service] });

    try {
      assert.equal(await orchestrator.startService(service), true);
      await orchestrator.stopAll();
      const invocations = (await fs.readFile(marker, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(invocations, [
        ['compose', '-f', 'docker-compose.yml', 'up', '-d', 'postgres'],
        ['compose', '-f', 'docker-compose.yml', 'stop', 'postgres'],
      ]);
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('warns about missing environment keys without logging secret values', async () => {
    const root = await makeTempDir();
    await fs.writeFile(path.join(root, '.env.example'), 'API_KEY=example-secret\nMISSING_KEY=template-secret\n');
    await fs.writeFile(path.join(root, '.env'), 'API_KEY=private-secret\n');
    const logs: string[] = [];
    const orchestrator = new ServiceOrchestrator(root, outputFactory(logs));
    orchestrator.setConfig({
      version: 1,
      services: [{ name: 'worker', cwd: '.', command: 'node -e "setInterval(() => {}, 1000)"', role: 'worker' }],
    });

    try {
      await orchestrator.startAll();
      assert.ok(logs.some((line) => line.includes('MISSING_KEY')));
      assert.ok(logs.every((line) =>
        !line.includes('example-secret') && !line.includes('template-secret') && !line.includes('private-secret')
      ));
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('cancels readiness waits when Stop All is requested', async () => {
    const root = await makeTempDir();
    const orchestrator = new ServiceOrchestrator(root, outputFactory([]));
    orchestrator.setConfig({
      version: 1,
      services: [
        { name: 'worker', cwd: '.', command: 'node -e "setInterval(() => {}, 1000)"', role: 'worker' },
        { name: 'api', cwd: '.', command: 'node -e "setInterval(() => {}, 1000)"', role: 'backend', port: 4000 },
      ],
    });

    try {
      const start = orchestrator.startAll();
      await orchestrator.stopAll();
      await start;
      assert.ok(orchestrator.getAllStates().every((state) => state.status === 'Idle'));
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('stops a Compose command that is still starting when Stop All is requested', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir();
    const runner = path.join(root, 'fake-docker.cjs');
    const marker = path.join(root, 'compose-actions.log');
    await fs.writeFile(runner, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      `const marker = ${JSON.stringify(marker)};`,
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(marker, args.join(' ') + '\\n');",
      "if (args.includes('up')) { process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); }",
    ].join('\n'));
    await fs.chmod(runner, 0o755);
    const service: ServiceConfig = {
      name: 'database',
      cwd: '.',
      command: "docker compose -f 'compose.yml' up -d 'database'",
      role: 'infra',
      compose: { file: 'compose.yml', service: 'database' },
      healthCheck: { type: 'process' },
    };
    const orchestrator = new ServiceOrchestrator(root, outputFactory([]), async () => ({
      available: true,
      executable: runner,
      composeCommand: 'docker',
      diagnostics: [],
    }));
    orchestrator.setConfig({ version: 1, services: [service] });

    try {
      const start = orchestrator.startAll();
      const deadline = Date.now() + 5_000;
      while (!orchestrator.getAllStates()[0]?.pid && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(orchestrator.getAllStates()[0]?.pid);
      await orchestrator.stopAll();
      await start;
      const actions = await fs.readFile(marker, 'utf8');
      assert.match(actions, /compose -f compose\.yml stop database/);
      assert.equal(orchestrator.getAllStates()[0]?.status, 'Idle');
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('learns a service port from output and probes IPv4 loopback before running', async () => {
    const root = await makeTempDir();
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));

    const serverScript = path.join(root, 'server.cjs');
    await fs.writeFile(serverScript, [
      "const net = require('node:net');",
      `const server = net.createServer();`,
      `server.listen(${port}, '127.0.0.1', () => console.log('Listening at http://localhost:${port}/'));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const logs: string[] = [];
    const orchestrator = new ServiceOrchestrator(root, outputFactory(logs));
    const service: ServiceConfig = {
      name: 'web',
      cwd: '.',
      command: 'node server.cjs',
      role: 'frontend',
    };
    orchestrator.setConfig({ version: 1, services: [service] });
    let openedUrl: string | undefined;
    orchestrator.onDidFrontendBecomeReady((_frontend, url) => {
      openedUrl = url;
    });

    try {
      assert.equal(await orchestrator.startService(service), true);
      assert.equal(orchestrator.getAllStates()[0]?.status, 'Running');
      assert.equal(orchestrator.getAllStates()[0]?.activePort, port);
      assert.equal(openedUrl, `http://127.0.0.1:${port}/`);
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('strips ANSI sequences from URLs/ports and ignores proxy URLs', async () => {
    const root = await makeTempDir();
    const port = await reserveEphemeralPort('127.0.0.1');
    const proxyPort = await reserveEphemeralPort('127.0.0.1');
    const serverScript = path.join(root, 'vite-mock.cjs');
    await fs.writeFile(serverScript, [
      "const http = require('node:http');",
      'const server = http.createServer((_req, res) => { res.statusCode = 200; res.end("ok"); });',
      `server.listen(${port}, '127.0.0.1', () => {`,
      `  console.log('\\x1b[32m  ➜  \\x1b[39m\\x1b[1mLocal:\\x1b[22m   \\x1b[36mhttp://localhost:\\x1b[1m${port}\\x1b[22m/\\x1b[39m');`,
      `  console.log('Proxying /api -> http://localhost:${proxyPort}');`,
      '});',
    ].join('\n'));
    const logs: string[] = [];
    const orchestrator = new ServiceOrchestrator(root, outputFactory(logs));
    const service: ServiceConfig = {
      name: 'frontend',
      cwd: '.',
      command: 'node vite-mock.cjs',
      role: 'frontend',
      healthCheck: { type: 'http' },
    };
    orchestrator.setConfig({ version: 1, services: [service] });
    let openedUrl: string | undefined;
    orchestrator.onDidFrontendBecomeReady((_frontend, url) => {
      openedUrl = url;
    });

    try {
      assert.equal(stripAnsi('\x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m'), 'http://localhost:5173/');
      assert.equal(await orchestrator.startService(service), true);
      assert.equal(orchestrator.getAllStates()[0]?.activePort, port);
      assert.equal(openedUrl, `http://127.0.0.1:${port}/`);
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('does not allow logged dependency URLs to override a configured port', async () => {
    const root = await makeTempDir();
    const backendPort = await reserveEphemeralPort('127.0.0.1');
    const otherPort = await reserveEphemeralPort('127.0.0.1');
    await fs.writeFile(path.join(root, 'api.cjs'), [
      "const net = require('node:net');",
      'const server = net.createServer();',
      `server.listen(${backendPort}, '127.0.0.1', () => {`,
      `  console.log('Object store endpoint: http://127.0.0.1:${otherPort}');`,
      '});',
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const orchestrator = new ServiceOrchestrator(root, outputFactory([]));
    const service: ServiceConfig = {
      name: 'api',
      cwd: '.',
      command: 'node api.cjs',
      role: 'backend',
      port: backendPort,
      healthCheck: { type: 'tcp', port: backendPort },
    };
    orchestrator.setConfig({ version: 1, services: [service] });

    try {
      assert.equal(await orchestrator.startService(service), true);
      assert.equal(orchestrator.getAllStates()[0]?.status, 'Running');
      assert.equal(orchestrator.getAllStates()[0]?.activePort, backendPort);
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('starts frontends concurrently, treats native mobile as portless, and tracks isStarting()', async () => {
    const root = await makeTempDir();
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: 'mobile-client',
      scripts: { start: 'expo start' },
      dependencies: { expo: '^51.0.0', react: '^18.0.0', 'react-native': '^0.74.0' },
    }));
    await fs.writeFile(path.join(root, 'mobile.cjs'), [
      "console.log('Metro waiting on exp://127.0.0.1:19000');",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const logs: string[] = [];
    const orchestrator = new ServiceOrchestrator(root, outputFactory(logs));
    orchestrator.setConfig({
      version: 1,
      services: [
        { name: 'opt-infra', cwd: '.', command: 'node -e "process.exit(1)"', role: 'infra', required: false },
        {
          name: 'a-web-broken',
          cwd: '.',
          command: 'node -e "setInterval(() => {}, 1000)"',
          role: 'frontend',
          bootTimeoutMs: 3_500,
        },
        {
          name: 'b-mobile-client',
          cwd: '.',
          command: 'node mobile.cjs --expo',
          role: 'frontend',
        },
      ],
    });
    const openedUrls: string[] = [];
    orchestrator.onDidFrontendBecomeReady((_svc, url) => openedUrls.push(url));

    let sawStartingWithFailedInfra = false;
    let mobileFinishedBeforeSlowWeb = false;
    const sub = orchestrator.onDidStateChange((states) => {
      const infraFailed = states.find((s) => s.name === 'opt-infra')?.status === 'Failed';
      const mobileRunning = states.find((s) => s.name === 'b-mobile-client')?.status === 'Running';
      const webStillWaiting = ['Starting', 'Waiting'].includes(
        states.find((s) => s.name === 'a-web-broken')?.status ?? ''
      );
      if (infraFailed && orchestrator.isStarting()) {
        sawStartingWithFailedInfra = true;
      }
      if (mobileRunning && webStillWaiting) {
        mobileFinishedBeforeSlowWeb = true;
      }
    });

    try {
      const ok = await orchestrator.startAll();
      assert.equal(ok, false);
      assert.equal(orchestrator.isStarting(), false);
      assert.equal(sawStartingWithFailedInfra, true);
      assert.equal(mobileFinishedBeforeSlowWeb, true);
      assert.equal(orchestrator.getAllStates().find((s) => s.name === 'b-mobile-client')?.status, 'Running');
      assert.equal(orchestrator.getAllStates().find((s) => s.name === 'a-web-broken')?.status, 'Failed');
      assert.equal(openedUrls.length, 0);
    } finally {
      sub.dispose();
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('fails fast with container logs when a Compose container exits after up -d', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir();
    const port = await reserveEphemeralPort('127.0.0.1');
    const runner = path.join(root, 'fake-compose.cjs');
    await fs.writeFile(runner, [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      "if (args.includes('ps')) {",
      "  console.log(JSON.stringify({ State: 'exited', Status: 'Exited (1) 1 second ago', ExitCode: 1 }));",
      '  process.exit(0);',
      '}',
      "if (args.includes('logs')) {",
      "  console.error('FATAL: data directory not writable');",
      '  process.exit(0);',
      '}',
      'process.exit(0);',
    ].join('\n'));
    await fs.chmod(runner, 0o755);

    const logs: string[] = [];
    const orchestrator = new ServiceOrchestrator(root, outputFactory(logs), async () => ({
      available: true,
      executable: runner,
      composeCommand: 'docker',
      diagnostics: [],
    }));
    const service: ServiceConfig = {
      name: 'object-store',
      cwd: '.',
      command: "docker compose -f 'compose.yml' up -d 'object-store'",
      role: 'infra',
      compose: { file: 'compose.yml', service: 'object-store' },
      port,
      healthCheck: { type: 'tcp', port },
      bootTimeoutMs: 20_000,
      required: false,
    };
    orchestrator.setConfig({ version: 1, services: [service] });

    const startedAt = Date.now();
    try {
      const ok = await orchestrator.startService(service);
      const elapsed = Date.now() - startedAt;
      assert.equal(ok, false);
      assert.ok(elapsed < 10_000, `Expected fast failure on exited container, took ${elapsed}ms`);
      const state = orchestrator.getAllStates()[0];
      assert.equal(state?.status, 'Failed');
      assert.match(state?.lastError ?? '', /exitCode=1/);
      assert.match(state?.lastError ?? '', /FATAL: data directory not writable/);
      assert.ok(logs.some((line) => line.includes('FATAL: data directory not writable')));
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
    }
  });

  it('falls back to IPv6 loopback after probing 127.0.0.1 when a server listens only on ::1', async () => {
    const root = await makeTempDir();
    let port: number;
    try {
      port = await reserveEphemeralPort('::1');
    } catch {
      return; // IPv6 loopback disabled on host.
    }

    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('ipv6-ok');
    });
    await new Promise<void>((resolve) => server.listen(port, '::1', resolve));

    const orchestrator = new ServiceOrchestrator(root, outputFactory([]));
    const service: ServiceConfig = {
      name: 'ipv6-web',
      cwd: '.',
      command: 'node -e "setInterval(() => {}, 1000)"',
      role: 'frontend',
      port,
      url: `http://localhost:${port}`,
      healthCheck: { type: 'http', port },
    };
    orchestrator.setConfig({ version: 1, services: [service] });
    let openedUrl: string | undefined;
    orchestrator.onDidFrontendBecomeReady((_svc, url) => {
      openedUrl = url;
    });

    try {
      assert.equal(await orchestrator.startService(service), true);
      assert.equal(orchestrator.getAllStates()[0]?.status, 'Running');
      assert.equal(openedUrl, `http://localhost:${port}/`);
    } finally {
      await orchestrator.stopAll();
      orchestrator.dispose();
      await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    }
  });

  it('handles Compose env-var port defaults, skips non-runnable scripts, and normalizes manage.py idempotently', async () => {
    assert.equal(parseComposePort(['${STORAGE_PORT:-19000}:19000']), 19000);

    const root = await makeTempDir();
    const sharedDir = path.join(root, 'packages', 'shared');
    const webDir = path.join(root, 'apps', 'web');
    const mobileDir = path.join(root, 'apps', 'mobile');
    const backendDir = path.join(root, 'apps', 'backend', 'src');
    await fs.mkdir(sharedDir, { recursive: true });
    await fs.mkdir(webDir, { recursive: true });
    await fs.mkdir(mobileDir, { recursive: true });
    await fs.mkdir(backendDir, { recursive: true });

    const rootPkg = path.join(root, 'package.json');
    await fs.writeFile(rootPkg, JSON.stringify({
      name: 'mono',
      workspaces: ['apps/*', 'packages/*'],
      scripts: { dev: 'turbo run dev' },
    }));
    const sharedPkg = path.join(sharedDir, 'package.json');
    await fs.writeFile(sharedPkg, JSON.stringify({
      name: 'shared',
      scripts: { dev: 'tsc --watch' },
    }));
    const webPkg = path.join(webDir, 'package.json');
    await fs.writeFile(webPkg, JSON.stringify({
      name: 'web-app',
      scripts: { dev: 'vite' },
      devDependencies: { vite: '^6.0.0' },
    }));
    const mobilePkg = path.join(mobileDir, 'package.json');
    await fs.writeFile(mobilePkg, JSON.stringify({
      name: 'native-app',
      scripts: { start: 'expo start' },
      dependencies: { expo: '^51.0.0', react: '^18.0.0', 'react-native': '^0.74.0' },
    }));

    const { config } = await discoverProjectFromManifests(root, [rootPkg, sharedPkg, webPkg, mobilePkg]);
    assert.deepEqual(config.services.map((s) => s.name), ['web-app']);
    assert.equal(config.services[0]?.healthCheck?.type, 'http');

    await fs.writeFile(path.join(backendDir, 'manage.py'), '#!/usr/bin/env python\n');
    await fs.mkdir(path.join(root, '.vscode'), { recursive: true });
    await fs.writeFile(path.join(root, '.vscode', 'launchpilot.json'), JSON.stringify({
      version: 1,
      services: [{
        name: 'django',
        cwd: 'apps/backend',
        command: `python '${path.join('src', 'manage.py')}' runserver`,
        role: 'backend',
      }],
    }));
    const loaded = await loadLaunchPilotConfig(root);
    assert.equal(loaded?.services[0]?.command, `python '${path.join('src', 'manage.py')}' runserver`);
  });

  it('deduplicates PATH, prioritizes venv ahead of inherited PATH, and preserves DOCKER_HOST/HOME', async () => {
    const root = await makeTempDir();
    const svc = path.join(root, 'api');
    const venvBin = path.join(svc, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
    await fs.mkdir(venvBin, { recursive: true });

    const pathKey = process.platform === 'win32' && process.env['Path'] !== undefined ? 'Path' : 'PATH';
    const prevPath = process.env[pathKey];
    const prevDockerHost = process.env['DOCKER_HOST'];
    const prevDockerCtx = process.env['DOCKER_CONTEXT'];
    try {
      process.env[pathKey] = ['/usr/bin', venvBin, '/usr/bin'].join(path.delimiter);
      process.env['DOCKER_HOST'] = 'unix:///tmp/custom-docker.sock';
      process.env['DOCKER_CONTEXT'] = 'custom-ctx';
      const env = await getEnhancedEnv(svc, root);
      const entries = (env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
      assert.equal(entries[0], venvBin);
      assert.equal(entries.filter((item) => item === venvBin).length, 1);
      assert.equal(entries.filter((item) => item === '/usr/bin').length, 1);
      assert.equal(env['DOCKER_HOST'], 'unix:///tmp/custom-docker.sock');
      assert.equal(env['DOCKER_CONTEXT'], 'custom-ctx');
      assert.equal(env['HOME'], prevPath !== undefined ? process.env['HOME'] : env['HOME']);
    } finally {
      process.env[pathKey] = prevPath;
      if (prevDockerHost === undefined) delete process.env['DOCKER_HOST'];
      else process.env['DOCKER_HOST'] = prevDockerHost;
      if (prevDockerCtx === undefined) delete process.env['DOCKER_CONTEXT'];
      else process.env['DOCKER_CONTEXT'] = prevDockerCtx;
    }
  });
});
