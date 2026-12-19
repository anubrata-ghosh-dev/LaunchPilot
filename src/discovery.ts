import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  HealthCheckConfig,
  LaunchPilotConfig,
  ServiceConfig,
  ServiceRole,
  SERVICE_ROLE_ORDER,
  validateLaunchPilotConfig,
} from './types.js';

const EXCLUDED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'target',
  '__pycache__', 'venv', '.venv', 'env', '.turbo', 'coverage', 'tmp',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.expo',
]);
const COMPOSE_NAMES = new Set(['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']);
const MANIFEST_NAMES = new Set([
  'package.json', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'Gemfile', 'composer.json', 'Pipfile', 'pyproject.toml', 'requirements.txt',
  'manage.py', 'main.py', 'app.py',
]);

interface PackageManifest {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  workspaces?: unknown;
}

interface ComposePort {
  target?: number | string;
  published?: number | string;
}

interface ComposeService {
  ports?: Array<string | number | ComposePort>;
  depends_on?: string[] | Record<string, unknown>;
  env_file?: string | Array<string | { path?: string }>;
}

interface ComposeDocument {
  services?: Record<string, ComposeService>;
}

export interface DiscoveryResult {
  config: LaunchPilotConfig;
  warnings: string[];
}

function relativePath(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/') || '.';
}

async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw new Error(`Could not scan "${directory}": ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const entry of entries) {
      if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (entry.isFile()) {
        found.push(fullPath);
      }
    }
  };
  await visit(root);
  return found;
}

function quote(value: string): string {
  return process.platform === 'win32'
    ? `"${value.replace(/"/g, '""')}"`
    : `'${value.replace(/'/g, "'\\''")}'`;
}

function scriptPort(script: string): number | undefined {
  const matches = [
    /(?:--port|-p)\s*=?\s*(\d{1,5})/i,
    /\bPORT\s*=\s*(\d{1,5})/i,
  ];
  for (const pattern of matches) {
    const port = Number(pattern.exec(script)?.[1]);
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return port;
    }
  }
  return undefined;
}

function lockfileManager(directory: string, root: string, allFiles: Set<string>): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  let current = directory;
  while (true) {
    const localFiles = new Set([...allFiles]
      .filter((file) => path.dirname(file) === current)
      .map((file) => path.basename(file)));
    if (localFiles.has('pnpm-lock.yaml')) return 'pnpm';
    if (localFiles.has('yarn.lock')) return 'yarn';
    if (localFiles.has('bun.lock') || localFiles.has('bun.lockb')) return 'bun';
    if (localFiles.has('package-lock.json') || localFiles.has('npm-shrinkwrap.json')) return 'npm';
    if (current === root) return 'npm';
    const parent = path.dirname(current);
    if (parent === current || !current.startsWith(root)) return 'npm';
    current = parent;
  }
}

function packageCommand(manager: 'pnpm' | 'yarn' | 'bun' | 'npm', script: string): string {
  switch (manager) {
    case 'pnpm':
    case 'bun':
      return `${manager} run ${script}`;
    case 'yarn':
      return `yarn ${script}`;
    case 'npm':
      return `npm run ${script}`;
  }
}

function roleForPackage(
  dependencies: Set<string>,
  scripts: Record<string, string>
): ServiceRole {
  if (scripts['worker'] || dependencies.has('bullmq') || dependencies.has('bull')) {
    return 'worker';
  }
  const hasFrontendFramework = [
    'vite', 'next', 'react-scripts', 'vue', '@angular/core', '@sveltejs/kit',
    'astro', 'nuxt', 'webpack-dev-server', '@remix-run/dev', 'gatsby',
  ].some((dependency) => dependencies.has(dependency));
  if (hasFrontendFramework) {
    return 'frontend';
  }
  const hasBackendFramework = [
    'express', 'fastify', 'koa', '@nestjs/core', 'hono', '@hapi/hapi', 'elysia',
  ].some((dependency) => dependencies.has(dependency));
  if (hasBackendFramework) {
    return 'backend';
  }
  if (['react', 'react-dom', 'preact', 'solid-js'].some((dependency) => dependencies.has(dependency))) {
    return 'frontend';
  }
  return 'backend';
}

function isNonRunnableScript(scriptCommand: string): boolean {
  const trimmed = scriptCommand.trim();
  if (!trimmed) return true;
  if (/^(?:echo|exit|true|false|rimraf)\b/i.test(trimmed)) return true;
  if (/^(?:tsc|tsup|rollup|esbuild|babel|swc|eslint|prettier|jest|vitest|mocha)\b/i.test(trimmed) &&
      !/[&|;]/.test(trimmed)) {
    return true;
  }
  if (/^(?:vite|next|nuxt|astro|webpack)\s+build\b/i.test(trimmed) && !/[&|;]/.test(trimmed)) {
    return true;
  }
  return false;
}

function isMonorepoRunnerScript(scriptCommand: string): boolean {
  return /\b(?:turbo|nx|lerna|concurrently|npm-run-all|run-p|run-s)\b/i.test(scriptCommand) ||
    /\b(?:pnpm\s+(?:-r|--recursive)|yarn\s+workspaces)\b/i.test(scriptCommand);
}

function packageService(
  manifest: PackageManifest,
  directory: string,
  root: string,
  allFiles: Set<string>,
  manifestFiles: Set<string>
): ServiceConfig | undefined {
  const scripts = manifest.scripts ?? {};
  const deps = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]);
  const relative = relativePath(root, directory);
  const name = manifest.name?.trim() || (relative === '.' ? 'app' : path.posix.basename(relative));
  const mobile = deps.has('expo') || deps.has('react-native');
  const webScript = ['web', 'web:dev', 'dev:web', 'serve:web'].find((key) => scripts[key]) ??
    ['dev', 'start', 'serve'].find((key) => scripts[key] && /--web\b/.test(scripts[key]!));
  if (mobile && !webScript) {
    return undefined;
  }
  if (manifest.workspaces !== undefined && !Object.keys(scripts).some((key) => ['dev', 'start', 'serve'].includes(key))) {
    return undefined;
  }
  const role = roleForPackage(deps, scripts);
  const script = webScript ?? (
    role === 'worker'
      ? ['worker', 'dev', 'start', 'serve'].find((key) => scripts[key])
      : ['dev', 'start', 'serve'].find((key) => scripts[key])
  );
  if (!script) {
    return undefined;
  }
  const scriptCommand = scripts[script] ?? '';
  if (isNonRunnableScript(scriptCommand)) {
    return undefined;
  }

  const port = scriptPort(scriptCommand);
  const manager = lockfileManager(directory, root, allFiles);
  const hasRootWorkspaceFile = (fileName: string): boolean => {
    const target = path.join(root, fileName);
    return manifestFiles.has(target) || allFiles.has(target);
  };
  const isWorkspaceRoot = directory === root &&
    (manifest.workspaces !== undefined || hasRootWorkspaceFile('pnpm-workspace.yaml') ||
      hasRootWorkspaceFile('turbo.json') || hasRootWorkspaceFile('nx.json') || hasRootWorkspaceFile('lerna.json'));
  if (isWorkspaceRoot && ((!port && role !== 'worker') || isMonorepoRunnerScript(scriptCommand))) {
    return undefined;
  }
  const healthCheck: HealthCheckConfig = role === 'worker'
    ? { type: 'process' }
    : role === 'frontend'
      ? { type: 'http', ...(port ? { port } : {}) }
      : port ? { type: 'tcp', port } : { type: 'process' };
  return {
    name,
    cwd: relative,
    command: packageCommand(manager, script),
    role,
    ...(port ? { port } : {}),
    ...(role === 'frontend' && port ? { url: `http://127.0.0.1:${port}` } : {}),
    healthCheck,
    bootTimeoutMs: role === 'backend' ? 60_000 : 30_000,
  };
}

function splitComposePortSegments(spec: string): string[] {
  const segments: string[] = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < spec.length; i += 1) {
    const ch = spec[i]!;
    if (ch === '$' && spec[i + 1] === '{') {
      depth += 1;
      current += '${';
      i += 1;
      continue;
    }
    if (ch === '}' && depth > 0) {
      depth -= 1;
      current += ch;
      continue;
    }
    if (ch === ':' && depth === 0) {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

function parsePortValue(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 && raw <= 65535 ? raw : undefined;
  }
  const text = String(raw ?? '').trim();
  if (!text) return undefined;
  const envMatch = /^\$\{[A-Za-z_][A-Za-z0-9_]*:-?([^}]+)\}$/.exec(text);
  const candidateText = (envMatch?.[1] ?? text).split('-')[0]?.trim() ?? '';
  const port = Number(candidateText);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function publishedPort(ports?: ComposeService['ports']): number | undefined {
  for (const entry of ports ?? []) {
    if (typeof entry === 'object' && entry !== null) {
      const published = parsePortValue(entry.published);
      if (published !== undefined) return published;
      continue;
    }
    const spec = String(entry).split('/')[0] ?? '';
    const parts = splitComposePortSegments(spec);
    if (parts.length >= 2) {
      const candidate = parsePortValue(parts[parts.length - 2]);
      if (candidate !== undefined) return candidate;
    }
  }
  return undefined;
}

function composeDependencies(value: ComposeService['depends_on']): string[] {
  return Array.isArray(value) ? value : value ? Object.keys(value) : [];
}

function composeEnvFiles(value: ComposeService['env_file']): string[] {
  const entries = Array.isArray(value) ? value : value ? [value] : [];
  return entries
    .map((entry) => typeof entry === 'string' ? entry : entry.path)
    .filter((entry): entry is string => typeof entry === 'string');
}

function composeServices(raw: string, filePath: string, root: string): ServiceConfig[] {
  const document = parseYaml(raw, { uniqueKeys: false }) as ComposeDocument | null;
  if (!document?.services) return [];
  const file = path.basename(filePath);
  const cwd = relativePath(root, path.dirname(filePath));
  return Object.entries(document.services).map(([name, service]) => {
    const port = publishedPort(service.ports);
    return {
      name,
      cwd,
      command: `docker compose -f ${quote(file)} up -d ${quote(name)}`,
      role: 'infra',
      compose: { file, service: name },
      dependsOn: composeDependencies(service.depends_on),
      envFiles: composeEnvFiles(service.env_file),
      ...(port ? { port } : {}),
      ...(port ? { healthCheck: { type: 'tcp', port } } : { healthCheck: { type: 'process' } }),
      bootTimeoutMs: 30_000,
      required: false,
    };
  });
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EACCES') {
      throw error;
    }
    return false;
  }
}

async function applyPythonEnv(
  command: string,
  manifest: string | undefined,
  manifestText: string,
  directory: string,
  root: string
): Promise<string> {
  const venvNames = ['.venv', 'venv', 'env'];
  const venvCandidates = [directory, root]
    .flatMap((base) => venvNames.map((candidate) => path.join(base, candidate)));
  let venv: string | undefined;
  for (const candidate of venvCandidates) {
    const pythonPath = path.join(candidate, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    if (await isExecutableFile(pythonPath)) {
      venv = candidate;
      break;
    }
  }
  const resolveBinDir = async (binDir: string): Promise<string> => {
    const exePath = (name: string): string => path.join(binDir, process.platform === 'win32' ? `${name}.exe` : name);
    const pythonExe = exePath('python');
    const replaceTool = async (cmd: string, tool: string, moduleFallback: string): Promise<string> => {
      const pattern = new RegExp(`^${tool}\\b`);
      if (!pattern.test(cmd)) return cmd;
      const toolExe = exePath(tool);
      if (await isExecutableFile(toolExe)) {
        return cmd.replace(pattern, quote(toolExe));
      }
      if (await isExecutableFile(pythonExe)) {
        return cmd.replace(pattern, `${quote(pythonExe)} -m ${moduleFallback}`);
      }
      return cmd;
    };
    let next = command;
    next = await replaceTool(next, 'uvicorn', 'uvicorn');
    next = await replaceTool(next, 'celery', 'celery');
    next = await replaceTool(next, 'rq', 'rq');
    next = await replaceTool(next, 'flask', 'flask');
    if (/^python\b/.test(next)) {
      next = next.replace(/^python\b/, quote(pythonExe));
    }
    return next;
  };
  if (venv) {
    return resolveBinDir(path.join(venv, process.platform === 'win32' ? 'Scripts' : 'bin'));
  }
  if (manifest && /tool\.poetry/i.test(manifestText)) {
    return `poetry run ${command}`;
  }
  if (process.env['CONDA_PREFIX']) {
    return resolveBinDir(path.join(process.env['CONDA_PREFIX'], process.platform === 'win32' ? 'Scripts' : 'bin'));
  }
  return command;
}

async function pythonServices(
  directory: string,
  root: string,
  allFiles: Set<string>
): Promise<ServiceConfig[]> {
  const relative = relativePath(root, directory);
  const prefix = directory.endsWith(path.sep) ? directory : `${directory}${path.sep}`;
  const filesInService = [...allFiles].filter((file) => file.startsWith(prefix));
  const filenames = new Set(filesInService.map((file) => path.basename(file)));
  const pyproject = [...allFiles].find((file) => path.dirname(file) === directory && path.basename(file) === 'pyproject.toml');
  const req = [...allFiles].find((file) => path.dirname(file) === directory && path.basename(file) === 'requirements.txt');
  const pipfile = [...allFiles].find((file) => path.dirname(file) === directory && path.basename(file) === 'Pipfile');
  const manifest = pyproject ?? req ?? pipfile;
  const source = [...filenames].filter((name) => name.endsWith('.py'));
  if (!manifest && source.length === 0) return [];

  const manifestText = manifest ? await fs.readFile(manifest, 'utf8') : '';
  const isIgnoredPythonSubpath = (file: string): boolean => {
    const relParts = path.relative(directory, file).split(path.sep);
    return relParts.slice(0, -1).some((part) => ['tests', 'test', 'migrations', '__pycache__'].includes(part));
  };
  const manageFile = filesInService.find((file) => !isIgnoredPythonSubpath(file) && path.basename(file) === 'manage.py');
  const workerFile = filesInService.find((file) =>
    !isIgnoredPythonSubpath(file) && ['worker.py', 'celery_app.py'].includes(path.basename(file))
  );
  const django = Boolean(manageFile);
  const fastApi = /\b(fastapi|uvicorn)\b/i.test(manifestText);
  const flask = /\bflask\b/i.test(manifestText);
  const hasWebFramework = django || fastApi || flask;
  const hasWorkerDep = /\b(celery|rq)\b/i.test(manifestText);

  const entryPriority = ['main.py', 'app.py', 'server.py', 'wsgi.py', 'celery_app.py'];
  const pythonEntries = filesInService
    .filter((file) => !isIgnoredPythonSubpath(file) && entryPriority.includes(path.basename(file)))
    .sort((a, b) => {
      const depthA = path.relative(directory, a).split(path.sep).length;
      const depthB = path.relative(directory, b).split(path.sep).length;
      if (depthA !== depthB) return depthA - depthB;
      return entryPriority.indexOf(path.basename(a)) - entryPriority.indexOf(path.basename(b));
    });
  const entryFile = pythonEntries[0];
  const toModuleName = (file: string): string =>
    path.relative(directory, file).replace(/\.py$/i, '').split(path.sep).join('.');
  const moduleName = entryFile ? toModuleName(entryFile) : undefined;
  const serviceName = path.posix.basename(relative === '.' ? 'python-app' : relative);

  const discovered: ServiceConfig[] = [];
  let backendCommand = '';
  if (django && manageFile) {
    backendCommand = `python ${quote(path.relative(directory, manageFile))} runserver`;
  } else if (fastApi && moduleName) {
    backendCommand = `uvicorn ${moduleName}:app --reload`;
  } else if (flask && moduleName) {
    backendCommand = `flask --app ${moduleName} run`;
  } else if (!hasWorkerDep && entryFile) {
    backendCommand = `python ${quote(path.relative(directory, entryFile))}`;
  }
  if (backendCommand) {
    discovered.push({
      name: serviceName,
      cwd: relative,
      command: await applyPythonEnv(backendCommand, manifest, manifestText, directory, root),
      role: 'backend',
      healthCheck: { type: 'process' },
      bootTimeoutMs: 60_000,
    });
  }

  if (workerFile || (!hasWebFramework && hasWorkerDep)) {
    let workerCommand = '';
    const workerModule = workerFile ? toModuleName(workerFile) : moduleName;
    if (/\bcelery\b/i.test(manifestText)) {
      workerCommand = `celery -A ${workerModule ?? 'app'} worker --loglevel=info`;
    } else if (/\brq\b/i.test(manifestText)) {
      workerCommand = 'rq worker';
    } else if (workerFile) {
      workerCommand = `python ${quote(path.relative(directory, workerFile))}`;
    }
    if (workerCommand) {
      discovered.push({
        name: backendCommand ? `${serviceName}-worker` : serviceName,
        cwd: relative,
        command: await applyPythonEnv(workerCommand, manifest, manifestText, directory, root),
        role: 'worker',
        healthCheck: { type: 'process' },
        bootTimeoutMs: 60_000,
      });
    }
  }
  return discovered;
}

async function discoverOtherService(
  filePath: string,
  root: string,
  allFiles: Set<string>
): Promise<ServiceConfig | undefined> {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const cwd = relativePath(root, dir);
  const name = path.posix.basename(cwd === '.' ? 'app' : cwd);
  const filesInDir = [...allFiles]
    .filter((file) => path.dirname(file) === dir)
    .map((file) => path.basename(file));
  if (base === 'go.mod') {
    const hasCommandMain = [...allFiles].some((file) => file.startsWith(path.join(dir, 'cmd') + path.sep) && path.basename(file) === 'main.go');
    return { name, cwd, command: hasCommandMain ? 'go run ./cmd/...' : 'go run .', role: 'backend', healthCheck: { type: 'process' }, bootTimeoutMs: 60_000 };
  }
  if (base === 'Cargo.toml') {
    const cargoText = await fs.readFile(filePath, 'utf8');
    const binary = /^\s*\[\[bin\]\]\s*[\s\S]*?^\s*name\s*=\s*["']([^"']+)["']/m.exec(cargoText)?.[1];
    if (!binary && !allFiles.has(path.join(dir, 'src', 'main.rs'))) return undefined;
    return {
      name, cwd, command: binary ? `cargo run --bin ${quote(binary)}` : 'cargo run',
      role: 'backend', healthCheck: { type: 'process' }, bootTimeoutMs: 60_000,
    };
  }
  if (base === 'pom.xml' || base.startsWith('build.gradle')) {
    const mavenWrapper = process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw';
    const gradleWrapper = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
    const wrapper = base === 'pom.xml'
      ? (allFiles.has(path.join(dir, mavenWrapper))
        ? `${process.platform === 'win32' ? 'mvnw.cmd' : './mvnw'} spring-boot:run`
        : 'mvn spring-boot:run')
      : (allFiles.has(path.join(dir, gradleWrapper))
        ? `${process.platform === 'win32' ? 'gradlew.bat' : './gradlew'} bootRun`
        : 'gradle bootRun');
    return { name, cwd, command: wrapper, role: 'backend', healthCheck: { type: 'process' }, bootTimeoutMs: 60_000 };
  }
  if (base === 'Gemfile') {
    const gemfile = await fs.readFile(filePath, 'utf8');
    if (!/^\s*gem\s+["']rails["']/m.test(gemfile)) return undefined;
    return { name, cwd, command: 'bundle exec rails server', role: 'backend', healthCheck: { type: 'process' }, bootTimeoutMs: 60_000 };
  }
  if (base === 'composer.json' && filesInDir.includes('artisan')) {
    return { name, cwd, command: 'php artisan serve', role: 'backend', healthCheck: { type: 'process' }, bootTimeoutMs: 60_000 };
  }
  if (base.endsWith('.csproj')) {
    return {
      name, cwd, command: `dotnet run --project ${quote(base)}`,
      role: 'backend', healthCheck: { type: 'process' }, bootTimeoutMs: 60_000,
    };
  }
  return undefined;
}

export function detectPackageManager(
  serviceDirectory: string,
  workspaceRoot: string,
  filePaths: string[]
): 'pnpm' | 'yarn' | 'bun' | 'npm' {
  return lockfileManager(serviceDirectory, workspaceRoot, new Set(filePaths));
}

export function parseComposePort(ports?: ComposeService['ports']): number | undefined {
  return publishedPort(ports);
}

export async function discoverProjectFromManifests(
  workspaceRoot: string,
  manifestPaths: string[]
): Promise<DiscoveryResult> {
  const allFiles = new Set(await walk(workspaceRoot));
  for (const file of manifestPaths) allFiles.add(path.resolve(file));
  const manifestFiles = new Set(manifestPaths.map((file) => path.resolve(file)));
  const services: ServiceConfig[] = [];
  const warnings: string[] = [];

  for (const file of manifestPaths.filter((entry) => COMPOSE_NAMES.has(path.basename(entry)))) {
    const text = await fs.readFile(file, 'utf8');
    services.push(...composeServices(text, file, workspaceRoot));
  }
  for (const file of manifestPaths.filter((entry) => path.basename(entry) === 'package.json')) {
    try {
      const manifest = JSON.parse(await fs.readFile(file, 'utf8')) as PackageManifest;
      const service = packageService(manifest, path.dirname(file), workspaceRoot, allFiles, manifestFiles);
      if (service) services.push(service);
    } catch (error) {
      warnings.push(`Skipped "${file}": ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const pythonManifestDirs = new Set(manifestPaths
    .filter((file) => ['requirements.txt', 'pyproject.toml', 'Pipfile', 'manage.py'].includes(path.basename(file)))
    .map(path.dirname));
  const resolvePythonPackageRoot = (directory: string): string => {
    let current = directory;
    const resolvedRoot = path.resolve(workspaceRoot);
    while (current !== resolvedRoot && allFiles.has(path.join(current, '__init__.py'))) {
      const parent = path.dirname(current);
      if (parent === current || !parent.startsWith(resolvedRoot)) break;
      current = parent;
    }
    return current;
  };
  const pythonSourceDirs = manifestPaths
    .filter((file) => ['main.py', 'app.py'].includes(path.basename(file)))
    .map((file) => resolvePythonPackageRoot(path.dirname(file)))
    .filter((directory) => ![...pythonManifestDirs].some((manifestDirectory) =>
      manifestDirectory === directory || directory.startsWith(`${manifestDirectory}${path.sep}`)
    ));
  const pythonDirs = new Set([...pythonManifestDirs, ...pythonSourceDirs]);
  for (const directory of pythonDirs) {
    services.push(...await pythonServices(directory, workspaceRoot, allFiles));
  }

  const handledDirectories = new Set([
    ...manifestPaths.filter((file) => path.basename(file) === 'package.json').map(path.dirname),
    ...pythonDirs,
  ]);
  for (const file of manifestPaths) {
    if (['go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile', 'composer.json'].includes(path.basename(file)) ||
        path.basename(file).endsWith('.csproj')) {
      if (handledDirectories.has(path.dirname(file))) continue;
      const service = await discoverOtherService(file, workspaceRoot, allFiles);
      if (service) services.push(service);
    }
  }

  const unique = new Map<string, ServiceConfig>();
  for (const service of services) {
    const key = `${service.cwd}:${service.name}`;
    if (unique.has(key)) {
      warnings.push(`Skipped duplicate service "${service.name}" in ${service.cwd}.`);
    } else {
      unique.set(key, service);
    }
  }
  const normalized = [...unique.values()].sort(
    (a, b) => SERVICE_ROLE_ORDER[a.role] - SERVICE_ROLE_ORDER[b.role] || a.name.localeCompare(b.name)
  );
  const byName = new Map<string, ServiceConfig[]>();
  const usedNames = new Set(normalized.map((service) => service.name));
  for (const service of normalized) {
    const group = byName.get(service.name) ?? [];
    group.push(service);
    byName.set(service.name, group);
  }
  for (const [name, group] of byName) {
    if (group.length < 2) continue;
    usedNames.delete(name);
    group.forEach((service, index) => {
      const location = service.cwd === '.' ? 'root' : service.cwd.replace(/[^A-Za-z0-9_-]+/g, '-');
      const base = `${name}-${location}${index > 0 ? `-${index + 1}` : ''}`;
      let candidate = base;
      let suffix = 2;
      while (usedNames.has(candidate)) candidate = `${base}-${suffix++}`;
      service.name = candidate;
      usedNames.add(candidate);
    });
  }
  for (const service of normalized) {
    service.dependsOn = service.dependsOn?.map((dependencyName) => {
      const candidates = byName.get(dependencyName);
      if (!candidates || candidates.length < 2) return candidates?.[0]?.name ?? dependencyName;
      const sameCompose = candidates.find((candidate) =>
        service.compose && candidate.compose?.file === service.compose.file && candidate.cwd === service.cwd
      );
      const candidate = sameCompose ?? candidates.find((entry) => entry.role === 'infra') ?? candidates[0];
      return candidate?.name ?? dependencyName;
    });
  }
  return { config: validateLaunchPilotConfig({ version: 1, services: normalized }), warnings };
}

export async function discoverWorkspace(workspaceRoot: string): Promise<DiscoveryResult> {
  const files = await walk(workspaceRoot);
  const manifests = files.filter((file) => {
    const base = path.basename(file);
    return MANIFEST_NAMES.has(base) || COMPOSE_NAMES.has(base) ||
      base === 'pnpm-workspace.yaml' || base === 'turbo.json' || base === 'nx.json' ||
      base.endsWith('.csproj') || base === 'package-lock.json' || base === 'pnpm-lock.yaml' ||
      base === 'yarn.lock' || base === 'bun.lock' || base === 'bun.lockb';
  });
  return discoverProjectFromManifests(workspaceRoot, manifests);
}

export async function writeLaunchPilotConfig(
  workspaceRoot: string,
  config: LaunchPilotConfig,
  overwrite: boolean
): Promise<string> {
  const configPath = path.join(workspaceRoot, '.vscode', 'launchpilot.json');
  try {
    await fs.access(configPath);
    if (!overwrite) throw new Error('Configuration already exists; explicit overwrite confirmation is required.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return configPath;
}

async function normalizePythonEntrypoints(service: ServiceConfig, workspaceRoot: string): Promise<void> {
  const cwd = path.resolve(workspaceRoot, service.cwd);
  const modulePatterns = [
    /(\b(?:uvicorn|gunicorn)\s+)([A-Za-z_]\w*(?:\.[A-Za-z_]\w+)*)([:.])([A-Za-z_]\w*)/,
    /(\b--app\s+)([A-Za-z_]\w*(?:\.[A-Za-z_]\w+)*)(?::([A-Za-z_]\w*))?/,
    /(\bcelery\b[^\n]*?\s+-A\s+)([A-Za-z_]\w*(?:\.[A-Za-z_]\w+)*)(?::([A-Za-z_]\w*))?/,
  ];
  const bareManageMatch = /(^|\s)(manage\.py)(?=\s|$)/.exec(service.command);
  const moduleMatches = modulePatterns
    .map((pattern) => ({ pattern, match: pattern.exec(service.command) }))
    .filter((entry) => entry.match?.[2]);
  if (!bareManageMatch && moduleMatches.length === 0) return;

  try {
    await fs.access(cwd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const files = await walk(cwd);
  if (bareManageMatch) {
    const directManage = path.join(cwd, 'manage.py');
    const hasDirect = files.includes(directManage);
    if (!hasDirect) {
      const matches = files.filter((file) => path.basename(file) === 'manage.py');
      if (matches.length === 1) {
        const relative = path.relative(cwd, matches[0]!);
        service.command = service.command.replace(bareManageMatch[0], `${bareManageMatch[1]}${quote(relative)}`);
      }
    }
  }

  const normalizeModule = async (moduleName: string): Promise<string | undefined> => {
    const modulePath = path.join(cwd, ...moduleName.split('.'));
    for (const candidate of [`${modulePath}.py`, path.join(modulePath, '__init__.py')]) {
      try {
        await fs.access(candidate);
        return undefined;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          throw new Error(`Could not inspect Python module "${candidate}": ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const leaf = `${moduleName.split('.').at(-1)}.py`;
    const matches = files.filter((file) => path.basename(file) === leaf);
    if (matches.length !== 1) return undefined;
    return path.relative(cwd, matches[0]!)
      .replace(/\.py$/i, '')
      .split(path.sep)
      .join('.');
  };

  for (const { match } of moduleMatches) {
    if (!match?.[2]) continue;
    const normalized = await normalizeModule(match[2]);
    if (!normalized) continue;
    service.command = service.command.replace(match[0], `${match[1]}${normalized}${match[3] ?? ''}${match[4] ?? ''}`);
  }
}

export async function loadLaunchPilotConfig(
  workspaceRoot: string
): Promise<LaunchPilotConfig | undefined> {
  const configPath = path.join(workspaceRoot, '.vscode', 'launchpilot.json');
  try {
    const config = validateLaunchPilotConfig(JSON.parse(await fs.readFile(configPath, 'utf8')) as unknown);
    for (const service of config.services) {
      await normalizePythonEntrypoints(service, workspaceRoot);
    }
    return config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
