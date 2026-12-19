import { accessSync, constants, statSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

function preferredToolPaths(): string[] {
  const home = process.env['HOME'] ?? process.env['USERPROFILE'] ?? os.homedir();
  if (process.platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const localAppData = process.env['LOCALAPPDATA'] ?? '';
    return [
      path.join(programFiles, 'Docker', 'Docker', 'resources', 'bin'),
      ...(localAppData ? [path.join(localAppData, 'Programs', 'Docker', 'Docker', 'resources', 'bin')] : []),
    ];
  }
  const paths = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Applications/Docker.app/Contents/Resources/bin',
  ];
  if (home) {
    paths.push(
      path.join(home, '.docker', 'bin'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.cargo', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.asdf', 'shims'),
      path.join(home, '.local', 'share', 'mise', 'shims')
    );
    if (process.platform === 'darwin') {
      paths.push('/Users/Shared/.docker/bin');
    }
  }
  return paths;
}

function fallbackSystemPaths(): string[] {
  return process.platform === 'win32' ? [] : ['/usr/bin', '/bin'];
}

export function resolveExecutable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  const isWindows = process.platform === 'win32';
  const extensions = isWindows
    ? (env['PATHEXT'] ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  const pathValue = env['PATH'] ?? env['Path'] ?? '';
  const candidates = [
    ...pathValue.split(path.delimiter).filter(Boolean).flatMap((directory) =>
      extensions.map((extension) => path.join(directory, name + extension))
    ),
    ...[...preferredToolPaths(), ...fallbackSystemPaths()].flatMap((directory) =>
      extensions.map((extension) => path.join(directory, name + extension))
    ),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const key = isWindows ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (statSync(resolved).isFile()) {
        if (isWindows) return resolved;
        accessSync(resolved, constants.X_OK);
        return resolved;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
        throw error;
      }
    }
  }
  return undefined;
}

async function localVirtualEnvPaths(serviceDirectory: string, workspaceRoot: string): Promise<string[]> {
  const paths: string[] = [];
  let directory = path.resolve(serviceDirectory);
  const root = path.resolve(workspaceRoot);
  const relative = path.relative(root, directory);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return paths;

  while (true) {
    for (const environment of ['.venv', 'venv', 'env']) {
      const bin = path.join(directory, environment, process.platform === 'win32' ? 'Scripts' : 'bin');
      try {
        const info = await fs.stat(bin);
        if (info.isDirectory()) paths.push(bin);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          throw new Error(`Could not inspect Python environment "${bin}": ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (directory === root) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return paths;
}

export async function getEnhancedEnv(
  serviceDirectory?: string,
  workspaceRoot?: string
): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  const pathKey = process.platform === 'win32' && env['Path'] !== undefined ? 'Path' : 'PATH';
  const existing = (env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };

  const localPaths = serviceDirectory
    ? await localVirtualEnvPaths(serviceDirectory, workspaceRoot ?? serviceDirectory)
    : [];
  const seen = new Set<string>();
  const front: string[] = [];
  for (const candidate of localPaths) {
    const key = normalize(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      front.push(candidate);
    }
  }

  const dedupedExisting: string[] = [];
  for (const entry of existing) {
    const key = normalize(entry);
    if (!seen.has(key)) {
      seen.add(key);
      dedupedExisting.push(entry);
    }
  }

  const home = process.env['HOME'] ?? process.env['USERPROFILE'];
  const nvmVersions = home ? path.join(home, '.nvm', 'versions', 'node') : undefined;
  if (nvmVersions) {
    const activeNode = path.dirname(process.execPath);
    if (activeNode.startsWith(nvmVersions)) {
      const key = normalize(activeNode);
      if (!seen.has(key)) {
        seen.add(key);
        front.push(activeNode);
      }
    }
  }

  for (const candidate of preferredToolPaths()) {
    const key = normalize(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      front.push(candidate);
    }
  }

  const tail: string[] = [];
  for (const candidate of fallbackSystemPaths()) {
    const key = normalize(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      tail.push(candidate);
    }
  }

  env[pathKey] = [...front, ...dedupedExisting, ...tail].join(path.delimiter);
  if (process.platform === 'win32') {
    env['ComSpec'] = process.env['ComSpec'] ?? env['ComSpec'];
    env['SystemRoot'] = process.env['SystemRoot'] ?? env['SystemRoot'];
  }
  return env;
}

export async function startDockerEngine(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  report: (message: string) => void
): Promise<string> {
  if (signal.aborted) return 'Docker startup cancelled.';
  let executable: string | undefined;
  let args: string[] = [];

  if (process.platform === 'darwin') {
    try {
      await fs.access('/Applications/Docker.app');
      executable = resolveExecutable('open', env) ?? 'open';
      args = ['-a', 'Docker'];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return `Could not inspect Docker Desktop: ${error instanceof Error ? error.message : String(error)}`;
      }
      const colima = resolveExecutable('colima', env);
      if (colima) {
        executable = colima;
        args = ['start'];
      } else {
        return 'Docker Desktop was not found and Colima is not available on PATH.';
      }
    }
  } else if (process.platform === 'win32') {
    const programFiles = env['ProgramFiles'] ?? 'C:\\Program Files';
    const localAppData = env['LOCALAPPDATA'];
    const candidates = [
      path.join(programFiles, 'Docker', 'Docker', 'Docker Desktop.exe'),
      ...(localAppData
        ? [path.join(localAppData, 'Programs', 'Docker', 'Docker', 'Docker Desktop.exe')]
        : []),
    ];
    for (const candidate of candidates) {
      try {
        const info = await fs.stat(candidate);
        if (info.isFile()) {
          executable = candidate;
          break;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          return `Could not inspect Docker Desktop at "${candidate}": ${error instanceof Error ? error.message : String(error)}`;
        }
      }
    }
    if (!executable) return 'Docker Desktop executable was not found in standard install locations.';
  } else if (process.platform === 'linux') {
    return 'Automatic Docker startup is not supported on Linux; start the daemon manually.';
  } else {
    return `Automatic Docker startup is not supported on ${process.platform}.`;
  }

  if (!executable) return 'No Docker engine launcher was found.';
  if (signal.aborted) return 'Docker startup cancelled.';

  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    const finish = (detail: string): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(detail);
    };
    const onAbort = (): void => {
      try {
        child.kill();
      } catch (error) {
        report(`Docker launcher shutdown error: ${error instanceof Error ? error.message : String(error)}`);
      }
      finish('Docker startup cancelled.');
    };
    try {
      child = spawn(executable, args, {
        cwd: os.homedir(),
        env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      finish(`Could not launch Docker engine: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    child.once('error', (error) => {
      finish(`Could not launch Docker engine: ${error.message}`);
    });
    child.once('spawn', () => {
      child.unref();
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
      const command = [executable, ...args].join(' ');
      report(`Started Docker engine launcher: ${command}`);
      finish(`Started ${command}.`);
    });
  });
}

export async function readEnvKeys(filePath: string): Promise<Set<string>> {
  const content = await fs.readFile(filePath, 'utf8');
  const keys = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    const assignment = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (assignment?.[1]) {
      keys.add(assignment[1]);
    }
  }
  return keys;
}
