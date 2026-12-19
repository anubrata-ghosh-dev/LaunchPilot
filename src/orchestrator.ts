import { ChildProcess, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { getEnhancedEnv, resolveExecutable, readEnvKeys, startDockerEngine } from './env.js';
import {
  HealthCheckConfig,
  LaunchPilotConfig,
  ServiceConfig,
  ServiceRuntimeState,
  SERVICE_ROLE_ORDER,
} from './types.js';

const TCP_TIMEOUT_MS = 1_500;
const POLL_INTERVAL_MS = 500;
const WORKER_GRACE_MS = 2_500;
const DEFAULT_TIMEOUT_MS = 30_000;
const BACKEND_TIMEOUT_MS = 60_000;
const COMPOSE_UP_MIN_TIMEOUT_MS = 60_000;
const COMPOSE_INSPECT_INTERVAL_MS = 2_000;
const OUTPUT_LINES = 15;

// Matches ANSI CSI, OSC, and 2-byte ESC sequences.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_PATTERN = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, '');
}

export interface OutputChannelLike {
  append(value: string): void;
  appendLine(value: string): void;
  show(preserveFocus?: boolean): void;
  dispose(): void;
}

export interface DockerRuntime {
  available: boolean;
  executable?: string;
  composeCommand?: 'docker' | 'docker-compose';
  detail?: string;
  diagnostics: string[];
}

export type DockerRuntimeCheck = (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<DockerRuntime>;
export type DockerEngineStarter = (
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  report: (message: string) => void
) => Promise<string>;
type OutputChannelFactory = (serviceName: string) => OutputChannelLike;

export interface OrchestratorOptions {
  mainOutput?: OutputChannelLike;
  autoStartDocker?: () => boolean;
  dockerEngineStarter?: DockerEngineStarter;
}

interface ManagedService {
  child?: ChildProcess;
  abort: AbortController;
  output: string[];
  stderr: string[];
  stdoutRemainder: string;
  stderrRemainder: string;
  exited?: { code: number | null; signal: NodeJS.Signals | null };
  error?: string;
  dynamicPort?: number;
  dynamicUrl?: string;
  lastProbe?: string;
  httpFallbackNoted?: boolean;
  external: boolean;
  nativeMobile?: boolean;
  compose?: ComposeRunner;
}

interface ComposeRunner {
  executable: string;
  prefixArgs: string[];
}

interface ComposeContainerInfo {
  state: string;
  status: string;
  health?: string;
  exitCode?: number;
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: string;
}

interface ProbeResult {
  ready: boolean;
  detail: string;
  host?: string;
  resolvedUrl?: string;
  connectionError?: boolean;
}

function timeoutFor(service: ServiceConfig): number {
  return service.bootTimeoutMs ??
    (service.role === 'backend' ? BACKEND_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
}

function isComposeService(service: ServiceConfig): boolean {
  return service.compose !== undefined ||
    (/^(?:docker\s+compose|docker-compose)\b/.test(service.command.trim()) && /\bup\b/.test(service.command));
}

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoteChar: '"' | "'" | undefined;
  let hasToken = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quoteChar) {
      if (ch === '\\' && quoteChar === '"' && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
      } else if (ch === quoteChar) {
        quoteChar = undefined;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || current.length > 0) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken || current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

export function getServiceStartOrder(services: ServiceConfig[]): ServiceConfig[] {
  const byName = new Map(services.map((service) => [service.name, service]));
  const sorted = [...services].sort(
    (a, b) => SERVICE_ROLE_ORDER[a.role] - SERVICE_ROLE_ORDER[b.role] ||
      a.name.localeCompare(b.name)
  );
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const result: ServiceConfig[] = [];

  const visit = (service: ServiceConfig): void => {
    const current = state.get(service.name) ?? 0;
    if (current === 2) return;
    if (current === 1) {
      const start = stack.indexOf(service.name);
      throw new Error(`Dependency cycle: ${[...stack.slice(start), service.name].join(' -> ')}`);
    }
    state.set(service.name, 1);
    stack.push(service.name);
    const dependencies = [...(service.dependsOn ?? [])]
      .map((name) => {
        const dependency = byName.get(name);
        if (!dependency) {
          throw new Error(`Service "${service.name}" depends on unknown service "${name}".`);
        }
        return dependency;
      })
      .sort((a, b) => SERVICE_ROLE_ORDER[a.role] - SERVICE_ROLE_ORDER[b.role] ||
        a.name.localeCompare(b.name));
    for (const dependency of dependencies) visit(dependency);
    stack.pop();
    state.set(service.name, 2);
    result.push(service);
  };

  for (const service of sorted) visit(service);
  return result;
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

function probeTcpHost(port: number, host: string, signal?: AbortSignal): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (ready: boolean, detail: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve({ ready, detail, host });
    };
    const onAbort = (): void => finish(false, 'cancelled');
    const timer = setTimeout(() => finish(false, `timed out after ${TCP_TIMEOUT_MS}ms`), TCP_TIMEOUT_MS);
    socket.once('connect', () => finish(true, 'connected'));
    socket.once('timeout', () => finish(false, `timed out after ${TCP_TIMEOUT_MS}ms`));
    socket.once('error', (error: NodeJS.ErrnoException) =>
      finish(false, error.code ?? error.message)
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      socket.connect(port, host);
    } catch (error) {
      finish(false, error instanceof Error ? error.message : String(error));
    }
  });
}

async function probeTcp(port: number, signal?: AbortSignal): Promise<ProbeResult> {
  const ipv4 = await probeTcpHost(port, '127.0.0.1', signal);
  if (ipv4.ready || signal?.aborted) return ipv4;
  const ipv6 = await probeTcpHost(port, '::1', signal);
  if (ipv6.ready) {
    return { ready: true, detail: 'connected (::1)', host: '::1' };
  }
  return ipv4;
}

async function probeHttpUrl(url: string, signal?: AbortSignal): Promise<ProbeResult> {
  try {
    const response = await fetch(url, {
      redirect: 'manual',
      signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(TCP_TIMEOUT_MS)]),
    });
    const { status, statusText } = response;
    await response.body?.cancel();
    return {
      ready: status >= 200 && status < 400,
      detail: `HTTP ${status} ${statusText}`.trim(),
      resolvedUrl: url,
      connectionError: false,
    };
  } catch (error) {
    return {
      ready: false,
      detail: error instanceof Error ? error.message : String(error),
      resolvedUrl: url,
      connectionError: true,
    };
  }
}

async function probeHttp(url: string, signal?: AbortSignal): Promise<ProbeResult> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    return { ready: false, detail: error instanceof Error ? error.message : String(error) };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' ||
    host === '0.0.0.0' || host === '[::]' || host === '::' || host === '[::1]' || host === '::1';
  if (!isLoopback) {
    return probeHttpUrl(parsed.toString(), signal);
  }

  const ipv4 = new URL(parsed.toString());
  ipv4.hostname = '127.0.0.1';
  const ipv4Result = await probeHttpUrl(ipv4.toString(), signal);
  if (ipv4Result.ready || !ipv4Result.connectionError || signal?.aborted) {
    return ipv4Result;
  }

  const ipv6 = new URL(parsed.toString());
  ipv6.hostname = '[::1]';
  const ipv6Result = await probeHttpUrl(ipv6.toString(), signal);
  if (ipv6Result.ready || !ipv6Result.connectionError) {
    const preferred = host === 'localhost' ? parsed.toString() : ipv6.toString();
    return { ...ipv6Result, resolvedUrl: preferred };
  }
  return ipv4Result;
}

function killChildTreeSyncOrAsync(child: ChildProcess, report?: (message: string) => void): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      report?.(`taskkill ${child.pid}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      report?.(`SIGTERM process group ${child.pid}: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      child.kill('SIGTERM');
    } catch (killError) {
      report?.(`SIGTERM child ${child.pid}: ${killError instanceof Error ? killError.message : String(killError)}`);
    }
  }
  const escalateTimer = setTimeout(() => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        report?.(`SIGKILL process group ${child.pid}: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        child.kill('SIGKILL');
      } catch (killError) {
        if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') {
          report?.(`SIGKILL child ${child.pid}: ${killError instanceof Error ? killError.message : String(killError)}`);
        }
      }
    }
  }, 1_500);
  escalateTimer.unref();
}

async function runProcess(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
  onOutput?: (chunk: Buffer, stderr: boolean) => void,
  onSpawn?: (child: ChildProcess) => void
): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return { code: null, signal: null, stdout: '', stderr: '', error: 'cancelled' };
  }
  return new Promise((resolve) => {
    let child: ChildProcess;
    let timer: NodeJS.Timeout | undefined;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const onAbort = (): void => {
      aborted = true;
      killChildTreeSyncOrAsync(child);
    };
    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    try {
      child = spawn(executable, args, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish({ code: null, signal: null, stdout, stderr, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    onSpawn?.(child);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      killChildTreeSyncOrAsync(child);
    }, options.timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = `${stdout}${chunk.toString()}`.slice(-4_000);
      onOutput?.(chunk, false);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-4_000);
      onOutput?.(chunk, true);
    });
    child.once('error', (error) => finish({
      code: null,
      signal: null,
      stdout,
      stderr,
      error: error.message,
    }));
    child.once('close', (code, signal) => finish({
      code,
      signal,
      stdout,
      stderr,
      ...(timedOut
        ? { error: `Command timed out after ${options.timeoutMs}ms.` }
        : aborted
          ? { error: 'cancelled' }
          : {}),
    }));
  });
}

export async function detectDockerRuntime(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<DockerRuntime> {
  const diagnostics: string[] = [];
  const docker = resolveExecutable('docker', env);
  if (!docker) {
    return {
      available: false,
      detail: 'Docker CLI was not found on PATH or standard install locations.',
      diagnostics: ['Docker executable resolution failed.'],
    };
  }
  diagnostics.push(`Docker executable: ${docker}`);
  const info = await runProcess(docker, ['info', '--format', '{{.ServerVersion}}'], {
    cwd: process.cwd(), env, timeoutMs: 5_000, signal,
  });
  diagnostics.push(`docker info exitCode=${info.code ?? 'null'}, signal=${info.signal ?? 'none'}.`);
  if (info.stderr.trim()) diagnostics.push(`docker info stderr: ${info.stderr.trim()}`);
  if (info.error) diagnostics.push(`docker info error: ${info.error}`);
  if (info.code !== 0) {
    return {
      available: false,
      executable: docker,
      detail: info.stderr.trim() || info.error || `docker info exited with code ${info.code ?? 'null'}.`,
      diagnostics,
    };
  }

  const compose = await runProcess(docker, ['compose', 'version'], {
    cwd: process.cwd(), env, timeoutMs: 5_000, signal,
  });
  diagnostics.push(`docker compose version exitCode=${compose.code ?? 'null'}.`);
  if (compose.code === 0) {
    return { available: true, executable: docker, composeCommand: 'docker', diagnostics };
  }
  if (compose.stderr.trim()) diagnostics.push(`docker compose version stderr: ${compose.stderr.trim()}`);

  const legacy = resolveExecutable('docker-compose', env);
  if (legacy) {
    const version = await runProcess(legacy, ['version'], {
      cwd: process.cwd(), env, timeoutMs: 5_000, signal,
    });
    diagnostics.push(`docker-compose version exitCode=${version.code ?? 'null'}.`);
    if (version.code === 0) {
      return { available: true, executable: legacy, composeCommand: 'docker-compose', diagnostics };
    }
    if (version.stderr.trim()) diagnostics.push(`docker-compose version stderr: ${version.stderr.trim()}`);
  } else {
    diagnostics.push('Legacy docker-compose executable not found.');
  }
  return {
    available: false,
    executable: docker,
    detail: 'Neither Docker Compose v2 nor the legacy docker-compose command is available.',
    diagnostics,
  };
}

export class ServiceOrchestrator implements vscode.Disposable {
  private config: LaunchPilotConfig = { version: 1, services: [] };
  private readonly states = new Map<string, ServiceRuntimeState>();
  private readonly services = new Map<string, ManagedService>();
  private readonly channels = new Map<string, OutputChannelLike>();
  private readonly stateListeners = new Set<(states: ServiceRuntimeState[]) => void>();
  private readonly frontendListeners = new Set<(service: ServiceConfig, url: string) => void>();
  private readonly startedCompose = new Set<string>();
  private operationId = 0;
  private activeStartOperationId: number | undefined;
  private activeStartAbort: AbortController | undefined;
  private dockerRuntime: Promise<DockerRuntime> | undefined;
  private dockerAutoStartFailed = false;
  private readonly mainOutput: OutputChannelLike | undefined;
  private readonly autoStartDocker: () => boolean;
  private readonly dockerEngineStarter: DockerEngineStarter;

  constructor(
    private readonly workspaceRoot: string,
    private readonly outputChannelFactory: OutputChannelFactory,
    private readonly dockerCheck: DockerRuntimeCheck = detectDockerRuntime,
    options: OrchestratorOptions = {}
  ) {
    this.mainOutput = options.mainOutput;
    this.autoStartDocker = options.autoStartDocker ?? (() => false);
    this.dockerEngineStarter = options.dockerEngineStarter ?? startDockerEngine;
  }

  isStarting(): boolean {
    return this.activeStartOperationId !== undefined;
  }

  setConfig(config: LaunchPilotConfig): void {
    this.config = config;
    const validNames = new Set(config.services.map((service) => service.name));
    for (const key of [...this.states.keys()]) {
      if (!validNames.has(key)) {
        this.states.delete(key);
      }
    }
    for (const service of config.services) {
      const existing = this.states.get(service.name);
      if (!existing || existing.status === 'Idle' || existing.status === 'Failed') {
        this.states.set(service.name, {
          name: service.name,
          status: existing?.status ?? 'Idle',
          activePort: service.port,
          url: service.url,
          ...(existing?.lastError ? { lastError: existing.lastError } : {}),
        });
      }
    }
    this.notify();
  }

  getConfig(): LaunchPilotConfig {
    return this.config;
  }

  getAllStates(): ServiceRuntimeState[] {
    return this.config.services.map((service) => this.states.get(service.name) ??
      { name: service.name, status: 'Idle', activePort: service.port, url: service.url });
  }

  showLogs(serviceName: string): void {
    this.channel(serviceName).show(true);
  }

  onDidStateChange(listener: (states: ServiceRuntimeState[]) => void): { dispose(): void } {
    this.stateListeners.add(listener);
    return { dispose: () => this.stateListeners.delete(listener) };
  }

  onDidFrontendBecomeReady(listener: (service: ServiceConfig, url: string) => void): { dispose(): void } {
    this.frontendListeners.add(listener);
    return { dispose: () => this.frontendListeners.delete(listener) };
  }

  async startAll(): Promise<boolean> {
    const operationId = ++this.operationId;
    const operationAbort = new AbortController();
    this.activeStartAbort?.abort();
    this.activeStartAbort = operationAbort;
    this.activeStartOperationId = operationId;
    this.dockerRuntime = undefined;
    this.dockerAutoStartFailed = false;
    this.notify();
    let order: ServiceConfig[];
    try {
      order = getServiceStartOrder(this.config.services);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.channel('LaunchPilot').appendLine(`[LaunchPilot] ERROR: ${message}`);
      if (this.activeStartOperationId === operationId) {
        this.activeStartOperationId = undefined;
        this.activeStartAbort = undefined;
        operationAbort.abort();
        this.notify();
      }
      return false;
    }

    try {
      await this.checkEnvExamples(order);
      const startSingle = async (service: ServiceConfig): Promise<boolean> => {
        if (operationId !== this.operationId) return false;
        const cwd = path.resolve(this.workspaceRoot, service.cwd);
        const failedDependencies = (service.dependsOn ?? [])
          .filter((dependency) => this.states.get(dependency)?.status === 'Failed');
        if (failedDependencies.length > 0) {
          if (service.required) {
            this.fail(
              service,
              `command="${service.command}" cwd="${cwd}" exitCode=null signal=none ` +
              `probed="none" error="Required dependencies failed before startup: ${failedDependencies.join(', ')}."`
            );
            return false;
          }
          for (const dependency of failedDependencies) {
            this.channel(service.name).appendLine(
              `[WARN] Optional dependency "${dependency}" failed; continuing startup`
            );
          }
        }
        return this.startService(service, operationId);
      };

      let lastNonFrontendIndex = -1;
      for (let i = 0; i < order.length; i += 1) {
        if (order[i]!.role !== 'frontend') lastNonFrontendIndex = i;
      }
      for (let i = 0; i <= lastNonFrontendIndex; i += 1) {
        if (operationId !== this.operationId) return false;
        const service = order[i]!;
        const started = await startSingle(service);
        if (!started && service.required &&
            !(service.role === 'backend' || (service.role === 'infra' && this.dockerAutoStartFailed))) {
          this.channel(service.name).appendLine('[LaunchPilot] Required service failed; stopping startup.');
          return false;
        }
      }

      await this.waitForBackends(operationId, operationAbort.signal);
      if (operationId !== this.operationId) return false;
      this.logFailedBackends();

      const remainingFrontends = order.slice(lastNonFrontendIndex + 1);

      while (remainingFrontends.length > 0) {
        if (operationId !== this.operationId) return false;
        const pendingNames = new Set(remainingFrontends.map((item) => item.name));
        const readyWave = remainingFrontends.filter((service) =>
          (service.dependsOn ?? []).every((dep) => !pendingNames.has(dep))
        );
        const batch = readyWave.length > 0 ? readyWave : [remainingFrontends[0]!];
        const batchNames = new Set(batch.map((item) => item.name));
        const results = await Promise.all(
          batch.map(async (service) => ({ service, started: await startSingle(service) }))
        );
        for (let i = remainingFrontends.length - 1; i >= 0; i -= 1) {
          if (batchNames.has(remainingFrontends[i]!.name)) {
            remainingFrontends.splice(i, 1);
          }
        }
        const requiredFailure = results.find((entry) => !entry.started && entry.service.required);
        if (requiredFailure) {
          this.channel(requiredFailure.service.name).appendLine(
            '[LaunchPilot] Required service failed; stopping startup.'
          );
          return false;
        }
      }
      await this.notifyPrimaryFrontendWhenReady(operationId, operationAbort.signal);
      return this.getAllStates().every((state) => state.status === 'Running');
    } finally {
      if (this.activeStartOperationId === operationId) {
        this.activeStartOperationId = undefined;
        this.activeStartAbort = undefined;
        this.notify();
      }
    }
  }

  async startService(service: ServiceConfig, operationId = this.operationId): Promise<boolean> {
    const channel = this.channel(service.name);
    const cwd = path.resolve(this.workspaceRoot, service.cwd);
    let env: NodeJS.ProcessEnv;
    try {
      env = await getEnhancedEnv(cwd, this.workspaceRoot);
    } catch (error) {
      this.fail(
        service,
        `command="${service.command}" cwd="${cwd}" exitCode=null signal=none ` +
        `probed="none" error="Could not prepare process environment: ${this.message(error)}"`
      );
      return false;
    }
    if (operationId !== this.operationId) return false;

    const existing = this.services.get(service.name);
    if (existing) await this.stopService(service);
    if (operationId !== this.operationId) return false;

    const nativeMobile = await this.isNativeMobileService(service, cwd);
    const active: ManagedService = {
      abort: new AbortController(),
      output: [],
      stderr: [],
      stdoutRemainder: '',
      stderrRemainder: '',
      external: false,
      nativeMobile,
    };
    this.services.set(service.name, active);
    channel.appendLine(`[LaunchPilot] Starting command="${service.command}" cwd="${cwd}"`);
    this.update(service.name, { status: 'Starting', pid: undefined, activePort: service.port, url: service.url, lastError: undefined });

    const configuredPort = service.healthCheck?.port ?? service.port;

    try {
      if (isComposeService(service)) {
        const docker = await (this.dockerRuntime ??= this.checkDockerRuntime(env, active.abort.signal));
        for (const line of docker.diagnostics) channel.appendLine(`[LaunchPilot] ${line}`);
        if (active.abort.signal.aborted || operationId !== this.operationId) {
          this.services.delete(service.name);
          return false;
        }
        if (!docker.available || !docker.executable || !docker.composeCommand) {
          const detail = docker.detail ?? 'Docker Compose is unavailable.';
          this.fail(
            service,
            `Docker daemon unavailable — skipping ${service.name}: ${detail}; ` +
            `command="${service.command}" cwd="${cwd}" exitCode=null signal=none ` +
            `probed="${configuredPort ? `127.0.0.1:${configuredPort}` : 'none'}"`,
            active
          );
          this.services.delete(service.name);
          return false;
        }
        active.compose = {
          executable: docker.executable,
          prefixArgs: docker.composeCommand === 'docker' ? ['compose'] : [],
        };
        const args = this.composeArgs(service, 'up');
        this.startedCompose.add(service.name);
        const result = await runProcess(active.compose.executable, [...active.compose.prefixArgs, ...args], {
          cwd,
          env,
          timeoutMs: service.bootTimeoutMs ?? Math.max(timeoutFor(service), COMPOSE_UP_MIN_TIMEOUT_MS),
          signal: active.abort.signal,
        }, (chunk, stderr) => this.captureOutput(service, active, channel, chunk, stderr), (child) => {
          active.child = child;
          this.update(service.name, { pid: child.pid });
        });
        active.child = undefined;
        if (active.abort.signal.aborted || operationId !== this.operationId) {
          this.services.delete(service.name);
          return false;
        }
        if (result.code !== 0) {
          this.startedCompose.delete(service.name);
          this.fail(service, this.processFailure(service, cwd, result, active), active);
          this.services.delete(service.name);
          return false;
        }
        this.update(service.name, { status: 'Waiting' });
        const ready = await this.waitUntilReady(service, active, operationId, cwd, env);
        if (!ready) {
          if (active.abort.signal.aborted || operationId !== this.operationId) {
            this.services.delete(service.name);
            return false;
          }
          this.fail(service, this.readinessFailure(service, active, cwd), active);
          await this.stopCompose(service, active.compose, cwd, env);
          this.startedCompose.delete(service.name);
          this.services.delete(service.name);
          return false;
        }
      } else {
        const socket = configuredPort
          ? await probeTcp(configuredPort, active.abort.signal)
          : { ready: false, detail: 'No static port configured.' };
        const preflight = socket.ready
          ? await this.probe(service.healthCheck, service.port, service.url, active.abort.signal)
          : socket;
        if (active.abort.signal.aborted || operationId !== this.operationId) {
          this.services.delete(service.name);
          return false;
        }
        if (preflight.ready) {
          active.external = true;
          if (preflight.resolvedUrl) {
            active.dynamicUrl = preflight.resolvedUrl;
          }
          channel.appendLine(`[LaunchPilot] Port/service is already healthy externally (${preflight.detail}); reusing it.`);
          this.update(service.name, {
            status: 'Running',
            pid: undefined,
            activePort: configuredPort,
            url: active.dynamicUrl ?? service.url,
          });
          this.notifyFrontend(service, active);
          return true;
        }
        if (socket.ready && configuredPort) {
          this.fail(
            service,
            `Port ${socket.host ?? '127.0.0.1'}:${configuredPort} is already occupied by an unhealthy or unrelated process ` +
            `(${preflight.detail}); refusing to spawn command="${service.command}" cwd="${cwd}" exitCode=null signal=none ` +
            `probed="${socket.host ?? '127.0.0.1'}:${configuredPort}"`,
            active
          );
          this.services.delete(service.name);
          return false;
        }

        const child = spawn(service.command, {
          cwd,
          env,
          shell: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        active.child = child;
        this.update(service.name, { status: 'Waiting', pid: child.pid });
        child.stdout?.on('data', (chunk: Buffer) => this.captureOutput(service, active, channel, chunk, false));
        child.stderr?.on('data', (chunk: Buffer) => this.captureOutput(service, active, channel, chunk, true));
        child.once('error', (error) => {
          active.error = error.message;
          channel.appendLine(`[LaunchPilot] ERROR spawn: ${error.message}`);
        });
        child.once('exit', (code, signal) => {
          this.flushOutput(service.name, active, channel);
          active.exited = { code, signal };
          if (!active.abort.signal.aborted && this.states.get(service.name)?.status === 'Running') {
            this.fail(service, this.processFailure(service, cwd, {
              code, signal, stdout: '', stderr: active.stderr.join('\n'), error: active.error,
            }, active), active);
          }
        });

        const ready = await this.waitUntilReady(service, active, operationId, cwd, env);
        if (!ready) {
          if (active.abort.signal.aborted || operationId !== this.operationId) {
            await this.stopManaged(service.name, active);
            this.services.delete(service.name);
            return false;
          }
          this.fail(service, this.readinessFailure(service, active, cwd), active);
          await this.stopManaged(service.name, active);
          this.services.delete(service.name);
          return false;
        }
      }

      if (operationId !== this.operationId || active.abort.signal.aborted) {
        this.services.delete(service.name);
        return false;
      }
      const port = service.role === 'frontend'
        ? active.dynamicPort ?? configuredPort
        : configuredPort ?? active.dynamicPort;
      const url = active.dynamicUrl ?? service.url ?? service.healthCheck?.url;
      this.update(service.name, {
        status: 'Running',
        pid: active.child?.pid,
        activePort: port,
        url,
      });
      channel.appendLine(`[LaunchPilot] ${service.name} is Running${port ? ` on port ${port}` : ''}.`);
      this.notifyFrontend(service, active);
      return true;
    } catch (error) {
      if (active.abort.signal.aborted || operationId !== this.operationId) {
        this.services.delete(service.name);
        return false;
      }
      this.fail(
        service,
        `command="${service.command}" cwd="${cwd}" exitCode=${active.exited?.code ?? 'null'} ` +
        `signal=${active.exited?.signal ?? 'none'} probed="${active.lastProbe ?? (configuredPort ? `127.0.0.1:${configuredPort}` : 'none')}" ` +
        `error="${this.message(error)}"` + this.outputSummary(active),
        active
      );
      if (active.child) await this.stopManaged(service.name, active);
      if (active.compose && this.startedCompose.has(service.name)) {
        try {
          const cleanupEnv = await getEnhancedEnv(cwd, this.workspaceRoot);
          await this.stopCompose(service, active.compose, cwd, cleanupEnv);
        } catch (cleanupError) {
          channel.appendLine(`[LaunchPilot] ERROR Compose cleanup: ${this.message(cleanupError)}`);
        } finally {
          this.startedCompose.delete(service.name);
        }
      }
      this.services.delete(service.name);
      return false;
    }
  }

  async stopService(service: ServiceConfig): Promise<void> {
    const active = this.services.get(service.name);
    let stopError: unknown;
    try {
      if (active) {
        active.abort.abort();
        if (active.child) await this.stopManaged(service.name, active);
        if (this.startedCompose.has(service.name) && active.compose) {
          const cwd = path.resolve(this.workspaceRoot, service.cwd);
          const env = await getEnhancedEnv(cwd, this.workspaceRoot);
          await this.stopCompose(service, active.compose, cwd, env);
          this.startedCompose.delete(service.name);
        }
      }
    } catch (error) {
      stopError = error;
      this.channel(service.name).appendLine(`[LaunchPilot] ERROR Stop failed: ${this.message(error)}`);
    } finally {
      this.services.delete(service.name);
      this.startedCompose.delete(service.name);
      this.update(service.name, {
        status: 'Idle',
        pid: undefined,
        activePort: service.port,
        url: service.url,
        lastError: undefined,
        recentOutput: undefined,
      });
      this.channel(service.name).appendLine(`[LaunchPilot] Stopped ${service.name}.`);
    }
    if (stopError !== undefined) throw stopError;
  }

  async stopAll(): Promise<void> {
    this.operationId += 1;
    this.activeStartAbort?.abort();
    this.activeStartAbort = undefined;
    this.activeStartOperationId = undefined;
    for (const active of this.services.values()) active.abort.abort();
    const reversed = [...this.config.services].reverse();
    const nonCompose = reversed.filter((service) => !isComposeService(service));
    const compose = reversed.filter((service) => isComposeService(service));

    const safeStop = async (service: ServiceConfig): Promise<void> => {
      try {
        await this.stopService(service);
      } catch (error) {
        this.channel(service.name).appendLine(`[LaunchPilot] ERROR Stop failed: ${this.message(error)}`);
        this.update(service.name, {
          status: 'Idle',
          pid: undefined,
          activePort: service.port,
          url: service.url,
          lastError: undefined,
          recentOutput: undefined,
        });
      }
    };

    await Promise.all(nonCompose.map((service) => safeStop(service)));
    for (const service of compose) {
      await safeStop(service);
    }
    this.notify();
  }

  dispose(): void {
    this.operationId += 1;
    this.activeStartAbort?.abort();
    this.activeStartAbort = undefined;
    this.activeStartOperationId = undefined;
    for (const [name, active] of this.services) {
      active.abort.abort();
      if (active.child) {
        void this.stopManaged(name, active).catch((error: unknown) =>
          this.channel(name).appendLine(`[LaunchPilot] ERROR cleanup: ${this.message(error)}`)
        );
      }
    }
    this.services.clear();
    for (const channel of this.channels.values()) channel.dispose();
    this.channels.clear();
    this.stateListeners.clear();
    this.frontendListeners.clear();
  }

  private async checkDockerRuntime(
    env: NodeJS.ProcessEnv,
    signal: AbortSignal
  ): Promise<DockerRuntime> {
    let runtime = await this.dockerCheck(env, signal);
    if (runtime.available || signal.aborted ||
        runtime.diagnostics.some((line) => /^docker info exitCode=0\b/.test(line)) ||
        !this.autoStartDocker() ||
        !this.config.services.some((entry) => entry.role === 'infra' && isComposeService(entry))) {
      return runtime;
    }

    this.mainOutput?.appendLine('[docker] Docker daemon is unavailable; attempting to start it.');
    let launchDetail: string;
    try {
      launchDetail = await this.dockerEngineStarter(env, signal, (message) => {
        this.mainOutput?.appendLine(`[docker] ${message}`);
      });
    } catch (error) {
      launchDetail = `Could not launch Docker engine: ${this.message(error)}`;
      this.mainOutput?.appendLine(`[docker] ERROR: ${launchDetail}`);
    }
    if (signal.aborted) {
      return { ...runtime, detail: `${runtime.detail ?? 'Docker is unavailable.'} ${launchDetail}` };
    }
    this.mainOutput?.appendLine(`[docker] ${launchDetail}`);

    const deadline = Date.now() + 45_000;
    let nextProgressAt = Date.now() + 5_000;
    while (Date.now() < deadline && !signal.aborted) {
      await wait(1_000, signal);
      if (signal.aborted) break;
      try {
        const remaining = Math.max(1, deadline - Date.now());
        const checkSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.min(5_000, remaining))]);
        runtime = await this.dockerCheck(env, checkSignal);
      } catch (error) {
        this.mainOutput?.appendLine(`[docker] WARNING: Docker health check failed: ${this.message(error)}`);
        runtime = {
          available: false,
          detail: this.message(error),
          diagnostics: [],
        };
      }
      if (runtime.available) {
        this.mainOutput?.appendLine('[docker] Docker daemon is ready.');
        return runtime;
      }
      if (runtime.diagnostics.some((line) => /^docker info exitCode=0\b/.test(line))) {
        return runtime;
      }
      if (Date.now() >= nextProgressAt) {
        const elapsed = Math.min(45, Math.floor((Date.now() - (deadline - 45_000)) / 1_000));
        this.mainOutput?.appendLine(`[docker] Waiting for Docker daemon (${elapsed}/45s).`);
        nextProgressAt = Date.now() + 5_000;
      }
    }

    if (signal.aborted) {
      return { ...runtime, detail: 'Docker startup cancelled by Stop All.' };
    }
    this.dockerAutoStartFailed = true;
    const timeoutDetail = `Docker daemon did not become ready within 45000ms. ${runtime.detail ?? ''}`.trim();
    this.mainOutput?.appendLine(`[docker] ERROR: ${timeoutDetail}`);
    return { ...runtime, detail: timeoutDetail };
  }

  private async waitForBackends(operationId: number, signal: AbortSignal): Promise<void> {
    const backends = this.config.services.filter((service) => service.role === 'backend');
    while (operationId === this.operationId && !signal.aborted &&
        backends.some((service) => {
          const status = this.states.get(service.name)?.status;
          return status === 'Starting' || status === 'Waiting';
        })) {
      await wait(100, signal);
    }
  }

  private logFailedBackends(): void {
    const failed = this.config.services.filter((service) =>
      service.role === 'backend' && this.states.get(service.name)?.status === 'Failed'
    );
    if (failed.length > 0) {
      this.mainOutput?.appendLine(
        `[browser] WARNING: Proceeding with failed backend service(s): ${failed.map((service) => service.name).join(', ')}.`
      );
    }
  }

  private async notifyPrimaryFrontendWhenReady(operationId: number, signal: AbortSignal): Promise<void> {
    const service = this.config.services.find((entry) => entry.role === 'frontend');
    if (!service || operationId !== this.operationId || signal.aborted ||
        this.states.get(service.name)?.status !== 'Running') return;

    const active = this.services.get(service.name);
    const state = this.states.get(service.name);
    const port = active?.dynamicPort ?? service.healthCheck?.port ?? service.port;
    const url = active?.dynamicUrl ?? state?.url ?? service.url ?? service.healthCheck?.url ??
      (port ? `http://127.0.0.1:${port}` : undefined);
    if (!url || !/^https?:\/\//i.test(url)) return;

    const healthPath = service.healthCheck?.path ?? '/';
    const checkUrl = new URL(healthPath, url).toString();
    const deadline = Date.now() + timeoutFor(service);
    let lastDetail = 'No HTTP response received.';
    while (Date.now() < deadline && operationId === this.operationId && !signal.aborted) {
      const result = await probeHttp(checkUrl, signal);
      if (result.ready) {
        const readyUrl = active?.dynamicUrl ?? url;
        this.emitFrontend(service, readyUrl);
        return;
      }
      lastDetail = result.detail;
      await wait(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())), signal);
    }
    if (!signal.aborted && operationId === this.operationId) {
      this.channel(service.name).appendLine(
        `[LaunchPilot] WARNING: The primary frontend did not pass its HTTP readiness check ` +
        `within ${timeoutFor(service)}ms (${lastDetail}); the browser will not open.`
      );
    }
  }

  private emitFrontend(service: ServiceConfig, url: string): void {
    for (const listener of this.frontendListeners) listener(service, url);
  }

  private composeArgs(service: ServiceConfig, action: 'up' | 'stop' | 'ps' | 'logs'): string[] {
    const actionArgs = (targets: string[]): string[] => {
      switch (action) {
        case 'up':
          return ['up', '-d', ...targets];
        case 'stop':
          return ['stop', ...targets];
        case 'ps':
          return ['ps', '--all', '--format', 'json', ...targets];
        case 'logs':
          return ['logs', '--no-color', '--tail', '25', ...targets];
      }
    };

    const compose = service.compose;
    if (compose) {
      return ['-f', compose.file, ...actionArgs([compose.service])];
    }

    const tokens = tokenizeCommand(service.command);
    if (tokens.length === 0) {
      throw new Error(`Cannot parse Compose command "${service.command}".`);
    }
    let idx = 0;
    if (tokens[0] === 'docker' && tokens[1] === 'compose') idx = 2;
    else if (tokens[0] === 'docker-compose') idx = 1;
    else throw new Error(`Cannot parse Compose command "${service.command}".`);

    const prefixFlags: string[] = [];
    while (idx < tokens.length && tokens[idx] !== 'up') {
      const token = tokens[idx]!;
      if ((token === '-f' || token === '--file' || token === '-p' || token === '--project-name' || token === '--env-file') &&
          idx + 1 < tokens.length) {
        prefixFlags.push(token, tokens[idx + 1]!);
        idx += 2;
        continue;
      }
      if (/^--(file|project-name|env-file)=/.test(token)) {
        prefixFlags.push(token);
      }
      idx += 1;
    }

    if (tokens[idx] !== 'up') {
      throw new Error(`Cannot parse Compose command "${service.command}".`);
    }
    idx += 1;

    const valueFlags = new Set(['--scale', '--wait-timeout', '-t', '--timeout', '--exit-code-from']);
    const targets: string[] = [];
    while (idx < tokens.length) {
      const token = tokens[idx]!;
      if (valueFlags.has(token)) {
        idx += 2;
        continue;
      }
      if (token.startsWith('-')) {
        idx += 1;
        continue;
      }
      targets.push(token);
      idx += 1;
    }
    if (targets.length === 0) {
      targets.push(service.name);
    }
    return [...prefixFlags, ...actionArgs(targets)];
  }

  private async isNativeMobileService(service: ServiceConfig, cwd: string): Promise<boolean> {
    if (service.role !== 'frontend' || service.port !== undefined || service.url !== undefined ||
        service.healthCheck?.type === 'http' || service.healthCheck?.port !== undefined) {
      return false;
    }
    const isWebCommand = (cmd: string): boolean =>
      /--web\b|\bweb:dev\b|\bdev:web\b|\bserve:web\b|\bvite\b|\bnext\b|\bwebpack\b|\bparcel\b/i.test(cmd);
    const isMobileCli = (cmd: string): boolean =>
      /\b(?:expo|react-native|metro|flutter|ionic|capacitor)\b/i.test(cmd) && !isWebCommand(cmd);
    if (isMobileCli(service.command)) {
      return true;
    }

    const scriptMatch = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:_-]+)(?:\s+(.*))?$/.exec(service.command.trim());
    if (!scriptMatch?.[1]) return false;
    if (scriptMatch[2] && isWebCommand(scriptMatch[2])) return false;

    try {
      const raw = await fs.readFile(path.join(cwd, 'package.json'), 'utf8');
      const manifest = JSON.parse(raw) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...manifest.dependencies, ...manifest.devDependencies };
      const hasMobileDep = 'expo' in deps || 'react-native' in deps;
      if (!hasMobileDep) return false;
      const scriptBody = manifest.scripts?.[scriptMatch[1]] ?? '';
      return !isWebCommand(scriptBody);
    } catch {
      return false;
    }
  }

  private async inspectComposeContainer(
    service: ServiceConfig,
    runner: ComposeRunner,
    cwd: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal
  ): Promise<ComposeContainerInfo | undefined> {
    let args: string[];
    try {
      args = [...runner.prefixArgs, ...this.composeArgs(service, 'ps')];
    } catch {
      return undefined;
    }
    const result = await runProcess(runner.executable, args, {
      cwd, env, timeoutMs: 3_000, signal,
    });
    if (result.code !== 0 || !result.stdout.trim()) {
      return undefined;
    }
    try {
      const trimmed = result.stdout.trim();
      const entries: unknown[] = trimmed.startsWith('[')
        ? (JSON.parse(trimmed) as unknown[])
        : trimmed.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as unknown);
      const first = entries[0];
      if (!first || typeof first !== 'object') return undefined;
      const record = first as Record<string, unknown>;
      const state = typeof record['State'] === 'string' ? record['State'].toLowerCase() : '';
      const status = typeof record['Status'] === 'string' ? record['Status'] : state;
      const health = typeof record['Health'] === 'string' ? record['Health'].toLowerCase() : undefined;
      const exitCode = typeof record['ExitCode'] === 'number' ? record['ExitCode'] : undefined;
      if (!state) return undefined;
      return {
        state,
        status,
        ...(health ? { health } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      };
    } catch {
      return undefined;
    }
  }

  private async fetchComposeLogs(
    service: ServiceConfig,
    runner: ComposeRunner,
    cwd: string,
    env: NodeJS.ProcessEnv,
    active: ManagedService,
    channel: OutputChannelLike
  ): Promise<void> {
    let args: string[];
    try {
      args = [...runner.prefixArgs, ...this.composeArgs(service, 'logs')];
    } catch {
      return;
    }
    const result = await runProcess(runner.executable, args, {
      cwd, env, timeoutMs: 4_000,
    });
    const combined = stripAnsi([result.stdout, result.stderr].filter((part) => part.trim()).join('\n')).trim();
    if (!combined) return;
    const lines = combined.split(/\r?\n/).filter((line) => line.trim()).slice(-OUTPUT_LINES);
    for (const line of lines) {
      channel.appendLine(`[compose logs] ${line}`);
      active.stderr.push(line);
    }
    while (active.stderr.length > OUTPUT_LINES) active.stderr.shift();
  }

  private async waitUntilReady(
    service: ServiceConfig,
    active: ManagedService,
    operationId: number,
    cwd: string,
    env: NodeJS.ProcessEnv
  ): Promise<boolean> {
    const timeout = timeoutFor(service);
    const deadline = Date.now() + timeout;
    const configuredPort = service.healthCheck?.port ?? service.port;
    const checkType = service.healthCheck?.type ??
      (service.role === 'worker' || active.nativeMobile ? 'process' : 'tcp');

    let nextComposeInspectAt = Date.now() + 1_000;
    const checkComposeFailure = async (force: boolean): Promise<ComposeContainerInfo | 'failed' | undefined> => {
      if (!active.compose || (!force && Date.now() < nextComposeInspectAt)) return undefined;
      nextComposeInspectAt = Date.now() + COMPOSE_INSPECT_INTERVAL_MS;
      const info = await this.inspectComposeContainer(service, active.compose, cwd, env, active.abort.signal);
      if (!info) return undefined;
      if (info.state === 'exited' || info.state === 'dead') {
        active.exited = { code: info.exitCode ?? 1, signal: null };
        active.error = `Compose container ${info.state} (${info.status})`;
        await this.fetchComposeLogs(service, active.compose, cwd, env, active, this.channel(service.name));
        return 'failed';
      }
      return info;
    };

    if (checkType === 'process') {
      if (!configuredPort && (service.role === 'worker' || active.nativeMobile || active.compose)) {
        return await this.waitAlive(active, WORKER_GRACE_MS) &&
          !active.abort.signal.aborted && operationId === this.operationId;
      }
      const aliveDeadline = Date.now() + Math.min(timeout, WORKER_GRACE_MS);
      while (Date.now() < deadline && !active.abort.signal.aborted &&
          operationId === this.operationId && !active.exited && !active.error) {
        const port = service.role === 'frontend'
          ? active.dynamicPort ?? configuredPort
          : configuredPort ?? active.dynamicPort;
        if (port) {
          const result = await probeTcp(port, active.abort.signal);
          active.lastProbe = `${result.host ?? '127.0.0.1'}:${port} ${result.detail}`;
          if (result.ready) return true;
          const composeState = await checkComposeFailure(false);
          if (composeState === 'failed') return false;
        } else if (Date.now() >= aliveDeadline) {
          return true;
        }
        await wait(Math.min(POLL_INTERVAL_MS, deadline - Date.now()), active.abort.signal);
      }
      if (active.compose && (configuredPort || active.dynamicPort) && !active.exited && !active.abort.signal.aborted) {
        const finalState = await checkComposeFailure(true);
        if (finalState === 'failed') return false;
        if (finalState) {
          active.error = `Compose container state=${finalState.state}${finalState.health ? ` health=${finalState.health}` : ''}`;
          await this.fetchComposeLogs(service, active.compose, cwd, env, active, this.channel(service.name));
        }
      }
      return !active.abort.signal.aborted && operationId === this.operationId &&
        !active.exited && !active.error && !configuredPort && !active.dynamicPort;
    }

    while (Date.now() < deadline && !active.abort.signal.aborted && operationId === this.operationId) {
      if (active.exited || active.error) return false;
      if (active.nativeMobile) {
        return await this.waitAlive(active, WORKER_GRACE_MS) &&
          !active.abort.signal.aborted && operationId === this.operationId;
      }

      const port = service.role === 'frontend'
        ? active.dynamicPort ?? configuredPort
        : configuredPort ?? active.dynamicPort;
      const health = service.healthCheck;
      if (health?.type === 'http') {
        const baseUrl = active.dynamicUrl ?? health.url ?? service.url ??
          (port ? `http://127.0.0.1:${port}` : undefined);
        if (baseUrl) {
          const target = new URL(health.path ?? '/', baseUrl);
          const result = await probeHttp(target.toString(), active.abort.signal);
          if (result.ready) {
            if (result.resolvedUrl) {
              const adjusted = new URL(baseUrl);
              adjusted.host = new URL(result.resolvedUrl).host;
              active.dynamicUrl = adjusted.toString();
            }
            return true;
          }
          if (result.detail.startsWith('HTTP 404') && target.pathname !== '/') {
            const root = new URL('/', baseUrl).toString();
            if (!active.httpFallbackNoted) {
              this.channel(service.name).appendLine(
                `[LaunchPilot] HTTP ${target.pathname} returned 404; checking ${root} and TCP fallback.`
              );
              active.httpFallbackNoted = true;
            }
            const rootResult = await probeHttp(root, active.abort.signal);
            if (rootResult.ready) {
              if (rootResult.resolvedUrl) {
                const adjusted = new URL(baseUrl);
                adjusted.host = new URL(rootResult.resolvedUrl).host;
                active.dynamicUrl = adjusted.toString();
              }
              return true;
            }
            if (port) {
              const tcp = await probeTcp(port, active.abort.signal);
              active.lastProbe = `${tcp.host ?? '127.0.0.1'}:${port} ${tcp.detail}`;
              if (tcp.ready) return true;
            }
            active.lastProbe = `${target.toString()} ${rootResult.detail}; TCP fallback ${active.lastProbe ?? 'not available'}`;
          } else {
            active.lastProbe = `${result.resolvedUrl ?? target.toString()} ${result.detail}`;
          }
        }
      } else if (port) {
        const result = await probeTcp(port, active.abort.signal);
        active.lastProbe = `${result.host ?? '127.0.0.1'}:${port} ${result.detail}`;
        if (result.ready) return true;
      }

      const composeState = await checkComposeFailure(false);
      if (composeState === 'failed') return false;
      await wait(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())), active.abort.signal);
    }
    if (active.compose && !active.exited && !active.abort.signal.aborted) {
      const finalState = await checkComposeFailure(true);
      if (finalState && finalState !== 'failed') {
        active.error = `Compose container state=${finalState.state}${finalState.health ? ` health=${finalState.health}` : ''} (${finalState.status})`;
        await this.fetchComposeLogs(service, active.compose, cwd, env, active, this.channel(service.name));
      }
    }
    return false;
  }

  private async waitAlive(active: ManagedService, timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (active.abort.signal.aborted || active.exited || active.error) return false;
      await wait(Math.min(POLL_INTERVAL_MS, deadline - Date.now()), active.abort.signal);
    }
    return !active.abort.signal.aborted && !active.exited && !active.error;
  }

  private async probe(
    health: HealthCheckConfig | undefined,
    port: number | undefined,
    url: string | undefined,
    signal?: AbortSignal
  ): Promise<ProbeResult> {
    const type = health?.type ?? (url ? 'http' : port ? 'tcp' : 'process');
    if (type === 'http') {
      const target = health?.url ?? url ?? (health?.port ?? port
        ? `http://127.0.0.1:${health?.port ?? port}` : undefined);
      if (!target) return { ready: false, detail: 'No HTTP URL or port is configured.' };
      const pathUrl = new URL(health?.path ?? '/', target);
      const result = await probeHttp(pathUrl.toString(), signal);
      if (!result.detail.startsWith('HTTP 404') || pathUrl.pathname === '/') return result;
      const fallback = await probeHttp(new URL('/', target).toString(), signal);
      if (fallback.ready) return fallback;
      const portValue = health?.port ?? port;
      return portValue ? probeTcp(portValue, signal) : fallback;
    }
    if (type === 'tcp') {
      const targetPort = health?.port ?? port;
      return targetPort ? probeTcp(targetPort, signal) : { ready: false, detail: 'No TCP port is configured.' };
    }
    const processPort = health?.port ?? port;
    return processPort ? probeTcp(processPort, signal) : { ready: false, detail: 'Process readiness requires a running process.' };
  }

  private captureOutput(
    service: ServiceConfig,
    active: ManagedService,
    channel: OutputChannelLike,
    chunk: Buffer,
    isStderr: boolean
  ): void {
    const text = stripAnsi(chunk.toString()).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    channel.append(text);
    const prior = isStderr ? active.stderrRemainder : active.stdoutRemainder;
    const combined = prior + text;
    const lines = combined.split('\n');
    const tail = lines.pop() ?? '';
    const outputLines = isStderr ? active.stderr : active.output;
    for (const line of lines) {
      if (line.trim()) outputLines.push(line);
    }
    while (outputLines.length > OUTPUT_LINES) outputLines.shift();
    if (isStderr) active.stderrRemainder = tail;
    else active.stdoutRemainder = tail;

    const configuredPort = service.healthCheck?.port ?? service.port;
    const scanLines = [...lines];
    if (tail.trim() && !/:\d$/.test(tail.trim())) {
      scanLines.push(tail);
    }

    for (const line of scanLines) {
      if (!line.trim()) continue;
      if (service.role === 'frontend' && !configuredPort && !service.url &&
          service.healthCheck?.type !== 'http' &&
          /(?:\bexp:\/\/|Metro waiting on\b|Logs for your project will appear below|open Android|open iOS)/i.test(line) &&
          !/Web is waiting on http/i.test(line)) {
        active.nativeMobile = true;
      }

      if (active.nativeMobile) {
        const expMatch = /\bexp:\/\/[^\s"'<>:]+:(\d{1,5})\b/i.exec(line);
        const expPort = expMatch?.[1] ? Number(expMatch[1]) : undefined;
        if (expPort && expPort > 0 && expPort <= 65535 && !active.dynamicPort) {
          active.dynamicPort = expPort;
          this.update(service.name, { activePort: expPort });
        }
        continue;
      }

      const urlMatches = [...line.matchAll(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{1,5})[^\s"'<>]*/gi)];
      const match = urlMatches.at(-1);
      const port = match?.[1] ? Number(match[1]) : undefined;
      if (port && port > 0 && port <= 65535 && match?.[0]) {
        const isProxyLine = /\b(?:proxy|proxying|upstream|forwarding\s+to)\b/i.test(line) &&
          !/\b(?:local|listening|ready|server)\b/i.test(line);
        if (configuredPort !== undefined && port !== configuredPort && service.role !== 'frontend') {
          continue;
        }
        if (configuredPort === undefined && isProxyLine && active.dynamicPort !== undefined) {
          continue;
        }
        active.dynamicPort = port;
        try {
          const detected = new URL(match[0]);
          if (detected.hostname === 'localhost' || detected.hostname === '0.0.0.0' ||
              detected.hostname === '[::]' || detected.hostname === '[::1]') {
            detected.hostname = '127.0.0.1';
          }
          active.dynamicUrl = detected.toString();
          this.update(service.name, {
            activePort: service.role === 'frontend' ? port : configuredPort ?? port,
            url: active.dynamicUrl,
          });
        } catch (error) {
          channel.appendLine(`[LaunchPilot] URL parse error: ${this.message(error)}`);
        }
        continue;
      }

      if (configuredPort === undefined && service.role !== 'infra') {
        const listenMatch = /(?:listening|running|started|ready|serving)\s+(?:on|at)\s+(?:port\s+|127\.0\.0\.1:|localhost:|0\.0\.0\.0:|\[::1?\]:|:)(\d{2,5})\b/i.exec(line);
        const listenPort = listenMatch?.[1] ? Number(listenMatch[1]) : undefined;
        if (listenPort && listenPort > 0 && listenPort <= 65535) {
          active.dynamicPort = listenPort;
          this.update(service.name, { activePort: listenPort });
        }
      }
    }
  }

  private flushOutput(
    serviceName: string,
    active: ManagedService,
    channel: OutputChannelLike
  ): void {
    for (const [isStderr, remainder] of [
      [false, active.stdoutRemainder],
      [true, active.stderrRemainder],
    ] as const) {
      if (remainder.trim()) {
        (isStderr ? active.stderr : active.output).push(remainder);
      }
    }
    active.stdoutRemainder = '';
    active.stderrRemainder = '';
    const portSource = active.dynamicPort ? `${active.dynamicPort}` : '';
    if (portSource && !active.dynamicUrl) {
      channel.appendLine(`[LaunchPilot] ${serviceName} reported port ${portSource} without a URL.`);
      this.update(serviceName, { activePort: active.dynamicPort });
    }
  }

  private async checkEnvExamples(services: ServiceConfig[]): Promise<void> {
    const checked = new Set<string>();
    for (const service of services.filter((entry) => entry.role !== 'infra')) {
      const directory = path.resolve(this.workspaceRoot, service.cwd);
      const examplePath = path.join(directory, '.env.example');
      if (checked.has(examplePath)) continue;
      checked.add(examplePath);
      try {
        const exampleKeys = await readEnvKeys(examplePath);
        const localKeys = new Set<string>();
        const envCandidates = [
          path.join(directory, '.env'),
          ...(service.envFiles ?? []).map((entry) => path.resolve(directory, entry)),
        ];
        for (const envPath of envCandidates) {
          try {
            for (const key of await readEnvKeys(envPath)) {
              localKeys.add(key);
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        const missing = [...exampleKeys].filter((key) => !localKeys.has(key));
        if (missing.length) {
          this.channel(service.name).appendLine(
            `[LaunchPilot] WARNING: .env is missing keys from .env.example: ${missing.join(', ')}.`
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.channel(service.name).appendLine(
            `[LaunchPilot] WARNING: Could not compare .env keys: ${this.message(error)}`
          );
        }
      }
    }
  }

  private async stopCompose(
    service: ServiceConfig,
    runner: ComposeRunner,
    cwd: string,
    env: NodeJS.ProcessEnv
  ): Promise<void> {
    const args = [...runner.prefixArgs, ...this.composeArgs(service, 'stop')];
    const channel = this.channel(service.name);
    const command = [runner.executable, ...args].join(' ');
    channel.appendLine(`[LaunchPilot] Stopping command="${command}" cwd="${cwd}"`);
    const result = await runProcess(runner.executable, args, { cwd, env, timeoutMs: 15_000 }, (chunk, stderr) =>
      this.captureOutput(service, this.services.get(service.name) ?? this.emptyManaged(), channel, chunk, stderr)
    );
    if (result.code !== 0) {
      channel.appendLine(
        `[LaunchPilot] ERROR command="${command}" cwd="${cwd}" exitCode=${result.code ?? 'null'} ` +
        `signal=${result.signal ?? 'none'} stderr="${stripAnsi(result.stderr).trim() || result.error || '(empty)'}"`
      );
    }
  }

  private async stopManaged(name: string, active: ManagedService): Promise<void> {
    active.abort.abort();
    const child = active.child;
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const report = (message: string): void => this.channel(name).appendLine(`[LaunchPilot] ERROR cleanup: ${message}`);
    if (process.platform === 'win32') {
      const env = await getEnhancedEnv();
      const result = await runProcess('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        cwd: this.workspaceRoot, env, timeoutMs: 8_000,
      });
      if (result.code !== 0) report(`taskkill exitCode=${result.code ?? 'null'} stderr=${result.stderr}`);
      return;
    }
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        report(`SIGTERM process group ${child.pid}: ${this.message(error)}`);
      }
      try {
        child.kill('SIGTERM');
      } catch (killError) {
        report(`SIGTERM child ${child.pid}: ${this.message(killError)}`);
      }
    }
    const processGroupExists = (): boolean => {
      try {
        process.kill(-child.pid!, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        report(`Could not inspect process group ${child.pid}: ${this.message(error)}`);
        return child.exitCode === null && child.signalCode === null;
      }
    };
    const graceDeadline = Date.now() + 3_000;
    while (processGroupExists() && Date.now() < graceDeadline) {
      await wait(POLL_INTERVAL_MS);
    }
    if (processGroupExists()) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
          report(`SIGKILL process group ${child.pid}: ${this.message(error)}`);
        }
      }
      await wait(POLL_INTERVAL_MS);
      if (processGroupExists()) report(`Process group ${child.pid} remained after SIGKILL.`);
    }
  }

  private processFailure(
    service: ServiceConfig,
    cwd: string,
    result: ProcessResult,
    active: ManagedService
  ): string {
    const port = service.healthCheck?.port ?? service.port ?? active.dynamicPort;
    const probed = active.lastProbe ?? (port ? `127.0.0.1:${port} (not probed)` : 'none');
    const cleanStderr = stripAnsi(result.stderr).trim() || active.stderr.join('\n') || '(empty)';
    return `command="${service.command}" cwd="${cwd}" exitCode=${result.code ?? 'null'} ` +
      `signal=${result.signal ?? 'none'} probed="${probed}" ` +
      `error="${result.error ?? active.error ?? 'none'}" stderr="${cleanStderr}"` +
      this.outputSummary(active);
  }

  private readinessFailure(service: ServiceConfig, active: ManagedService, cwd: string): string {
    const port = service.healthCheck?.port ?? service.port ?? active.dynamicPort;
    const probed = active.lastProbe ?? (port ? `127.0.0.1:${port} (not yet probed)` : 'none');
    const exit = active.exited
      ? `exitCode=${active.exited.code ?? 'null'} signal=${active.exited.signal ?? 'none'}`
      : `${isComposeService(service) ? 'Compose command exitCode=0; ' : ''}exitCode=null signal=none`;
    return `command="${service.command}" cwd="${cwd}" ${exit} probed="${probed}" ` +
      `error="${active.error ?? 'readiness timeout'}" stderr="${active.stderr.join('\n') || '(empty)'}"` +
      this.outputSummary(active);
  }

  private recentLines(active: ManagedService): string[] {
    return [
      ...active.output,
      ...active.stderr,
      active.stdoutRemainder,
      active.stderrRemainder,
    ].filter((line) => line.trim()).slice(-OUTPUT_LINES);
  }

  private outputSummary(active: ManagedService): string {
    const lines = this.recentLines(active);
    return lines.length ? `\nLast ${lines.length} output lines:\n${lines.join('\n')}` : '';
  }

  private notifyFrontend(service: ServiceConfig, active: ManagedService): void {
    if (service.role !== 'frontend') return;
    if (this.activeStartOperationId !== undefined) return;
    if (active.nativeMobile && !service.url && service.healthCheck?.type !== 'http') return;
    const configuredPort = service.healthCheck?.port ?? service.port;
    const port = active.dynamicPort ?? configuredPort;
    const url = active.dynamicUrl ?? service.url ?? service.healthCheck?.url ??
      (port ? `http://127.0.0.1:${port}` : undefined);
    if (url && /^https?:\/\//i.test(url)) {
      this.emitFrontend(service, url);
    }
  }

  private emptyManaged(): ManagedService {
    return {
      abort: new AbortController(), output: [], stderr: [], stdoutRemainder: '',
      stderrRemainder: '', external: false,
    };
  }

  private fail(service: ServiceConfig, reason: string, active?: ManagedService): void {
    this.channel(service.name).appendLine(`[LaunchPilot] ERROR ${reason}`);
    this.update(service.name, {
      status: 'Failed',
      pid: undefined,
      lastError: reason,
      ...(active ? { recentOutput: this.recentLines(active) } : {}),
    });
  }

  private message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  private channel(name: string): OutputChannelLike {
    let channel = this.channels.get(name);
    if (!channel) {
      channel = this.outputChannelFactory(name);
      this.channels.set(name, channel);
    }
    return channel;
  }

  private update(name: string, update: Partial<ServiceRuntimeState>): void {
    const previous = this.states.get(name) ?? { name, status: 'Idle' as const };
    this.states.set(name, { ...previous, ...update });
    this.notify();
  }

  private notify(): void {
    const states = this.getAllStates();
    for (const listener of this.stateListeners) listener(states);
  }
}
