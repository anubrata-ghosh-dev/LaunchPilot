import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { getEnhancedEnv, resolveExecutable } from './env.js';

interface ProcessCommand {
  command: string;
  args: string[];
}

interface RunPlan {
  commands: ProcessCommand[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

interface ActiveRun {
  child?: ChildProcess;
  stopped: boolean;
  startedAt: number;
  stopPromise?: Promise<void>;
}

interface CustomExecutor {
  command: string;
  args: string[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quoteForLog(value: string): string {
  return JSON.stringify(value);
}

function quoteForCmd(value: string): string {
  return `"${value.replace(/%/g, '%%').replace(/([&|<>^])/g, '^$1').replace(/"/g, '\\"')}"`;
}

function spawnProcess(command: string, args: string[], options: Parameters<typeof spawn>[2]): ChildProcess {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const commandLine = [command, ...args].map(quoteForCmd).join(' ');
    return spawn(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', commandLine], options);
  }
  return spawn(command, args, options);
}

function isCustomExecutor(value: unknown): value is CustomExecutor {
  if (typeof value !== 'object' || value === null) return false;
  const executor = value as Record<string, unknown>;
  return typeof executor['command'] === 'string' &&
    executor['command'].trim().length > 0 &&
    Array.isArray(executor['args']) &&
    executor['args'].every((arg: unknown) => typeof arg === 'string');
}

function replaceTokens(value: string, tokens: Record<string, string>): string {
  return value.replace(/\{(file|cwd|workspace|basename)\}/g, (_match, key: string) => tokens[key] ?? '');
}

async function findCargoManifest(directory: string): Promise<string | undefined> {
  let current = directory;
  while (true) {
    const manifest = path.join(current, 'Cargo.toml');
    try {
      await fs.access(manifest);
      return manifest;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function pythonExecutable(env: NodeJS.ProcessEnv): string {
  return resolveExecutable('python', env) ??
    resolveExecutable('python3', env) ??
    (process.platform === 'win32' ? 'python' : 'python3');
}

export class SingleFileRunner {
  private activeRun: ActiveRun | undefined;
  private runQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly vscodeApi: typeof vscode,
    private readonly output: vscode.OutputChannel
  ) {}

  runActiveFile(): Promise<void> {
    if (this.disposed) {
      const error = new Error('The single-file runner is shutting down.');
      this.output.appendLine(`[runner] ERROR: ${error.message}`);
      return Promise.reject(error);
    }
    const request = this.runQueue.then(() => this.runActiveFileNow());
    const reported = request.catch((error: unknown) => {
      this.output.show(true);
      this.output.appendLine(`[runner] ERROR: ${messageOf(error).replace(/\r?\n/g, ' ')}`);
      throw error;
    });
    this.runQueue = reported.catch(() => undefined);
    return reported;
  }

  private async runActiveFileNow(): Promise<void> {
    if (this.disposed) throw new Error('The single-file runner is shutting down.');
    const editor = this.vscodeApi.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file') {
      throw new Error('Open a local file in the editor before running it.');
    }

    if (this.activeRun) await this.stopActiveRun();

    const document = editor.document;
    const originalFile = document.uri.fsPath;
    const extension = path.extname(originalFile).toLowerCase();
    const saveBeforeRun = this.vscodeApi.workspace
      .getConfiguration('launchpilot.runner')
      .get<boolean>('saveBeforeRun', true);
    if (document.isDirty && saveBeforeRun && !(await document.save())) {
      throw new Error('The active file could not be saved, so it was not run.');
    }

    const workspace = this.vscodeApi.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
    const cwd = path.dirname(originalFile);
    const selection = editor.selection.isEmpty ? undefined : document.getText(editor.selection);
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'single-file-run-'));
    const file = selection === undefined
      ? originalFile
      : path.join(tempDir, `selection${extension}`);
    const active: ActiveRun = { stopped: false, startedAt: Date.now() };
    this.activeRun = active;
    try {
      this.output.show(true);
      if (selection !== undefined) await fs.writeFile(file, selection, 'utf8');
      const plan = await this.createPlan(
        extension,
        file,
        originalFile,
        cwd,
        workspace,
        tempDir,
        selection !== undefined
      );
      const exitCode = await this.execute(active, plan);
      if (active.stopped) this.output.appendLine('[runner] Run stopped.');
      else if (exitCode !== 0) this.output.appendLine(`[runner] Run finished with exit code ${exitCode}.`);
    } finally {
      this.output.appendLine(`[runner] Elapsed: ${((Date.now() - active.startedAt) / 1000).toFixed(2)}s`);
      this.activeRun = undefined;
      try {
        await fs.rm(tempDir, { recursive: true, force: true });
      } catch (error) {
        this.output.appendLine(`[runner] ERROR: Could not remove temporary files: ${messageOf(error)}`);
      }
    }
  }

  async stopActiveRun(): Promise<void> {
    const active = this.activeRun;
    if (!active) return;
    active.stopped = true;
    active.stopPromise ??= this.terminateActiveRun(active);
    await active.stopPromise;
  }

  private async terminateActiveRun(active: ActiveRun): Promise<void> {
    const child = active.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;

    const closed = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once('close', () => resolve());
      }
    });

    if (process.platform === 'win32' && child.pid !== undefined) {
      await new Promise<void>((resolve) => {
        let killer: ChildProcess;
        try {
          killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true });
        } catch (error) {
          this.output.appendLine(`[runner] ERROR: Could not terminate the process tree: ${messageOf(error)}`);
          child.kill();
          resolve();
          return;
        }
        killer.once('error', (error) => {
          this.output.appendLine(`[runner] ERROR: Could not terminate the process tree: ${messageOf(error)}`);
          child.kill();
          resolve();
        });
        killer.once('close', (code) => {
          if (code !== 0 && child.exitCode === null) child.kill();
          resolve();
        });
      });
    } else if (child.pid !== undefined) {
      const pid = child.pid;
      try {
        process.kill(-pid, 'SIGTERM');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ESRCH') {
          this.output.appendLine(`[runner] ERROR: Could not signal the process tree: ${messageOf(error)}`);
        }
        child.kill('SIGTERM');
      }
      const forceTimer = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ESRCH') {
            this.output.appendLine(`[runner] ERROR: Could not force-stop the process tree: ${messageOf(error)}`);
            child.kill('SIGKILL');
          }
        }
      }, 1_000);
      await closed;
      clearTimeout(forceTimer);
      return;
    } else {
      child.kill();
    }
    await closed;
  }

  dispose(): void {
    this.disposed = true;
    void this.stopActiveRun().catch((error: unknown) => {
      this.output.appendLine(`[runner] ERROR: Could not stop the active run: ${messageOf(error)}`);
    });
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    await this.stopActiveRun();
    await this.runQueue;
  }

  private async createPlan(
    extension: string,
    file: string,
    originalFile: string,
    cwd: string,
    workspace: string | undefined,
    tempDir: string,
    isSelection: boolean
  ): Promise<RunPlan> {
    const env = await getEnhancedEnv(cwd, workspace ?? cwd);
    const configured = this.vscodeApi.workspace
      .getConfiguration('launchpilot.runner')
      .get<unknown>('executors', {});
    if (typeof configured !== 'object' || configured === null || Array.isArray(configured)) {
      throw new Error('launchpilot.runner.executors must be an object mapping extensions to executors.');
    }
    const executors = configured as Record<string, unknown>;
    const custom = executors[extension];
    if (custom !== undefined) {
      if (!isCustomExecutor(custom)) {
        throw new Error(`The custom executor for ${extension} must define a command and string argument array.`);
      }
      const tokens = {
        file,
        cwd,
        workspace: workspace ?? cwd,
        basename: path.basename(file),
      };
      return {
        commands: [{
          command: replaceTokens(custom.command, tokens),
          args: custom.args.map((arg) => replaceTokens(arg, tokens)),
        }],
        cwd,
        env,
      };
    }

    const resolved = (name: string): string => resolveExecutable(name, env) ?? name;
    const outputBinary = path.join(
      tempDir,
      `${path.basename(file, extension)}${process.platform === 'win32' ? '.exe' : ''}`
    );
    const commands: ProcessCommand[] = [];

    switch (extension) {
      case '.py':
        commands.push({ command: pythonExecutable(env), args: [file] });
        break;
      case '.js':
      case '.mjs':
      case '.cjs':
        commands.push({ command: resolved('node'), args: [file] });
        break;
      case '.ts':
        commands.push({ command: resolved('npx'), args: ['tsx', file] });
        break;
      case '.c':
      case '.cpp':
        commands.push({
          command: resolved(extension === '.c' ? 'gcc' : 'g++'),
          args: [file, '-o', outputBinary],
        });
        commands.push({ command: outputBinary, args: [] });
        break;
      case '.go':
        commands.push({ command: resolved('go'), args: ['run', file] });
        break;
      case '.rs': {
        const manifest = isSelection ? undefined : await findCargoManifest(path.dirname(originalFile));
        if (manifest) {
          commands.push({
            command: resolved('cargo'),
            args: ['run', '--manifest-path', manifest],
          });
        } else {
          commands.push({ command: resolved('rustc'), args: [file, '-o', outputBinary] });
          commands.push({ command: outputBinary, args: [] });
        }
        break;
      }
      case '.java':
        commands.push({ command: resolved('java'), args: [file] });
        break;
      case '.sh':
        commands.push({ command: resolveExecutable('bash', env) ?? resolved('sh'), args: [file] });
        break;
      default:
        throw new Error(`No executor is configured for ${extension || 'files without an extension'}.`);
    }

    return { commands, cwd, env };
  }

  private async execute(active: ActiveRun, plan: RunPlan): Promise<number> {
    let exitCode = 0;
    for (const step of plan.commands) {
      if (active.stopped) return 1;
      this.output.appendLine(`[runner] $ ${[step.command, ...step.args].map(quoteForLog).join(' ')}`);
      const result = await this.runProcess(active, step, plan);
      exitCode = result.code;
      if (result.code !== 0 || active.stopped) break;
    }
    this.output.appendLine(`[runner] EXIT code=${exitCode}`);
    return exitCode;
  }

  private runProcess(
    active: ActiveRun,
    command: ProcessCommand,
    plan: RunPlan
  ): Promise<{ code: number }> {
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnProcess(command.command, command.args, {
          cwd: plan.cwd,
          env: plan.env,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        this.output.appendLine(`[runner] ERROR: Could not start ${command.command}: ${messageOf(error)}`);
        resolve({ code: 1 });
        return;
      }
      active.child = child;
      child.stdout?.on('data', (data: Buffer) => this.output.append(data.toString()));
      child.stderr?.on('data', (data: Buffer) => this.output.append(data.toString()));
      child.once('error', (error) => {
        this.output.appendLine(`[runner] ERROR: Could not start ${command.command}: ${messageOf(error)}`);
      });
      child.once('close', (code) => {
        active.child = undefined;
        resolve({ code: code ?? 1 });
      });
    });
  }
}
