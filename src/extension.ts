import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { openFrontendUrl } from './browser.js';
import { discoverWorkspace, loadLaunchPilotConfig, writeLaunchPilotConfig } from './discovery.js';
import { StaticLiveServer } from './liveServer.js';
import { ServiceOrchestrator } from './orchestrator.js';
import { SingleFileRunner } from './runner.js';
import { LaunchPilotConfig } from './types.js';
import { ServicesTreeProvider, ServiceTreeItem } from './views/servicesTree.js';

let activeOrchestrator: ServiceOrchestrator | undefined;
let activeRunner: SingleFileRunner | undefined;
let activeLiveServer: StaticLiveServer | undefined;
let activationOutput: vscode.OutputChannel | undefined;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('LaunchPilot');
  activationOutput = output;
  context.subscriptions.push(output);

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const orchestrator = new ServiceOrchestrator(
    workspaceRoot ?? '',
    (name) => vscode.window.createOutputChannel(`LaunchPilot: ${name}`),
    undefined,
    {
      mainOutput: output,
      autoStartDocker: () =>
        vscode.workspace.getConfiguration('launchpilot').get<boolean>('autoStartDocker', true),
    }
  );
  activeOrchestrator = orchestrator;
  context.subscriptions.push(orchestrator);

  const treeProvider = new ServicesTreeProvider();
  context.subscriptions.push(treeProvider);
  context.subscriptions.push(vscode.window.createTreeView('launchpilot.services', {
    treeDataProvider: treeProvider,
    showCollapseAll: false,
  }));
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.command = 'launchpilot.startAll';
  context.subscriptions.push(statusBar);

  const runnerOutput = vscode.window.createOutputChannel('LaunchPilot: Runner');
  const runner = new SingleFileRunner(vscode, runnerOutput);
  activeRunner = runner;
  context.subscriptions.push(runnerOutput, runner);

  const liveServerOutput = vscode.window.createOutputChannel('LaunchPilot: Live Server');
  const liveServerStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  const syncLiveServerStatus = (): void => {
    if (activeLiveServer?.port !== undefined) {
      liveServerStatus.text = `$(radio-tower) Live: ${activeLiveServer.port}`;
      liveServerStatus.command = 'launchpilot.stopLiveServer';
      liveServerStatus.tooltip = 'Stop the LaunchPilot static live server';
    } else {
      liveServerStatus.text = '$(broadcast) Go Live';
      liveServerStatus.command = 'launchpilot.startLiveServer';
      liveServerStatus.tooltip = 'Start the LaunchPilot static live server';
    }
    liveServerStatus.show();
  };
  const liveServer = new StaticLiveServer(vscode, liveServerOutput, syncLiveServerStatus);
  activeLiveServer = liveServer;
  context.subscriptions.push(liveServerOutput, liveServer, liveServerStatus);
  syncLiveServerStatus();

  let browserAbort = new AbortController();
  const resetBrowserAbort = (): AbortController => {
    browserAbort.abort();
    browserAbort = new AbortController();
    return browserAbort;
  };
  context.subscriptions.push({ dispose: () => browserAbort.abort() });

  const syncTree = (): void => {
    const states = orchestrator.getAllStates();
    treeProvider.update(orchestrator.getConfig().services, states);
    const running = states.filter((state) => state.status === 'Running').length;
    const failed = states.filter((state) => state.status === 'Failed').length;
    const starting = orchestrator.isStarting() ||
      states.some((state) => state.status === 'Starting' || state.status === 'Waiting');
    const active = starting || running > 0;

    if (starting) {
      statusBar.text = failed > 0
        ? `$(sync~spin) LaunchPilot: Starting (${running}/${states.length}, ${failed} failed)`
        : `$(sync~spin) LaunchPilot: Starting (${running}/${states.length})`;
    } else if (failed > 0 && running > 0) {
      statusBar.text = `$(warning) LaunchPilot: ${running}/${states.length} Running (${failed} failed)`;
    } else if (failed > 0) {
      statusBar.text = `$(error) LaunchPilot: Failed (${failed}/${states.length})`;
    } else if (states.length > 0 && running === states.length) {
      statusBar.text = `$(check) LaunchPilot: Running (${running}/${states.length})`;
    } else if (running > 0) {
      statusBar.text = `$(play) LaunchPilot: ${running}/${states.length} Running`;
    } else {
      statusBar.text = '$(play) LaunchPilot: Start All';
    }
    statusBar.command = active || failed > 0 ? 'launchpilot.stopAll' : 'launchpilot.startAll';
    statusBar.tooltip = states.length > 0
      ? states.map((state) => `${state.name}: ${state.status}${state.activePort ? ` (:${state.activePort})` : ''}`).join('\n')
      : 'LaunchPilot';
    statusBar.show();
  };
  context.subscriptions.push(orchestrator.onDidStateChange(syncTree));
  context.subscriptions.push(orchestrator.onDidFrontendBecomeReady((service, url) => {
    const configuration = vscode.workspace.getConfiguration('launchpilot');
    if (!orchestrator.isStarting() || !configuration.get<boolean>('autoOpenBrowser', true)) return;
    const signal = browserAbort.signal;
    void openFrontendUrl(vscode, url, 'external', service.bootTimeoutMs, signal).catch((error: unknown) => {
      if (error instanceof Error && error.name === 'AbortError') return;
      const message = messageOf(error);
      output.appendLine(`[browser] ERROR: ${message}`);
      void vscode.window.showErrorMessage(`LaunchPilot could not open ${url}: ${message}`);
    });
  }));

  const requireWorkspace = (): string => {
    if (!workspaceRoot) throw new Error('Open a workspace folder before using LaunchPilot.');
    return workspaceRoot;
  };

  const runCommand = (id: string, handler: (...args: unknown[]) => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(id, async (...args: unknown[]) => {
      try {
        await handler(...args);
      } catch (error) {
        const message = messageOf(error);
        output.appendLine(`[${id}] ERROR: ${message}`);
        void vscode.window.showErrorMessage(`LaunchPilot: ${message}`);
      }
    });

  const scanProject = async (root: string): Promise<{ config: LaunchPilotConfig; configPath: string }> => {
    const discovered = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'LaunchPilot: Scanning project...' },
      () => discoverWorkspace(root)
    );
    for (const warning of discovered.warnings) output.appendLine(`[scan] WARNING: ${warning}`);
    const configPath = path.join(root, '.vscode', 'launchpilot.json');
    let overwrite = false;
    try {
      await fs.access(configPath);
      const choice = await vscode.window.showWarningMessage(
        'LaunchPilot configuration already exists. Replace it with the newly discovered services?',
        'Overwrite',
        'Keep Existing',
        'Cancel'
      );
      if (choice === 'Keep Existing') {
        const existing = await loadLaunchPilotConfig(root);
        if (!existing) throw new Error('Existing LaunchPilot configuration could not be loaded.');
        return { config: existing, configPath };
      }
      if (choice !== 'Overwrite') throw new Error('Project scan was cancelled; existing configuration was preserved.');
      overwrite = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const writtenPath = await writeLaunchPilotConfig(root, discovered.config, overwrite);
    return { config: discovered.config, configPath: writtenPath };
  };

  context.subscriptions.push(runCommand('launchpilot.scanProject', async () => {
    const root = requireWorkspace();
    const { config, configPath } = await scanProject(root);
    orchestrator.setConfig(config);
    syncTree();
    void vscode.window.showInformationMessage(
      `Found ${config.services.length} service(s). Configuration: ${path.relative(root, configPath)}.`
    );
  }));

  context.subscriptions.push(runCommand('launchpilot.startAll', async () => {
    const root = requireWorkspace();
    let config: LaunchPilotConfig | undefined;
    try {
      config = await loadLaunchPilotConfig(root);
    } catch (error) {
      output.appendLine(`[config] WARNING: ${messageOf(error)}; a new scan is required.`);
    }
    if (!config || config.services.length === 0) {
      config = (await scanProject(root)).config;
    }
    orchestrator.setConfig(config);
    syncTree();
    if (config.services.length === 0) {
      void vscode.window.showWarningMessage('LaunchPilot did not detect any services.');
      return;
    }

    resetBrowserAbort();
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'LaunchPilot: Starting services...' },
      () => orchestrator.startAll()
    );
    const states = orchestrator.getAllStates();
    const running = states.filter((state) => state.status === 'Running').length;
    const failed = states.filter((state) => state.status === 'Failed');
    if (failed.length > 0) {
      const action = await vscode.window.showWarningMessage(
        `LaunchPilot finished (${running}/${states.length} running, ${failed.length} failed): ${failed.map((state) => state.name).join(', ')}.`,
        'Open Logs'
      );
      if (action === 'Open Logs' && failed[0]) {
        orchestrator.showLogs(failed[0].name);
      }
    } else if (states.length > 0 && running === states.length) {
      void vscode.window.showInformationMessage(`LaunchPilot: ${running} service(s) are running.`);
    } else if (running > 0) {
      void vscode.window.showInformationMessage(`LaunchPilot: ${running}/${states.length} service(s) are running.`);
    }
  }));

  context.subscriptions.push(runCommand('launchpilot.stopAll', async () => {
    resetBrowserAbort();
    await orchestrator.stopAll();
    void vscode.window.showInformationMessage('LaunchPilot: All services stopped.');
  }));

  const selectedService = (arg: unknown): ServiceTreeItem['service'] => {
    if (!(arg instanceof ServiceTreeItem)) throw new Error('Select a service in the LaunchPilot view.');
    return arg.service;
  };
  context.subscriptions.push(runCommand('launchpilot.startService', async (arg) => {
    await orchestrator.startService(selectedService(arg));
  }));
  context.subscriptions.push(runCommand('launchpilot.stopService', async (arg) => {
    await orchestrator.stopService(selectedService(arg));
  }));
  context.subscriptions.push(runCommand('launchpilot.restartService', async (arg) => {
    const service = selectedService(arg);
    await orchestrator.stopService(service);
    await orchestrator.startService(service);
  }));
  context.subscriptions.push(runCommand('launchpilot.viewLogs', async (arg) => {
    orchestrator.showLogs(selectedService(arg).name);
  }));

  context.subscriptions.push(runCommand('launchpilot.runActiveFile', async () => {
    await runner.runActiveFile();
  }));
  context.subscriptions.push(runCommand('launchpilot.stopActiveRun', async () => {
    await runner.stopActiveRun();
  }));
  context.subscriptions.push(runCommand('launchpilot.startLiveServer', async () => {
    const editor = vscode.window.activeTextEditor;
    const activeHtml = editor?.document.uri.scheme === 'file' &&
      /\.html?$/i.test(editor.document.uri.fsPath)
      ? editor.document.uri.fsPath
      : undefined;
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const root = activeHtml ? path.dirname(activeHtml) : workspaceRoot;
    if (!root) throw new Error('Open a workspace folder or an HTML file before starting the live server.');
    await liveServer.start(root, activeHtml ? path.basename(activeHtml) : 'index.html');
  }));
  context.subscriptions.push(runCommand('launchpilot.stopLiveServer', async () => {
    await liveServer.stop();
  }));

  if (!workspaceRoot) {
    output.appendLine('Open a workspace folder to scan and start services.');
    syncTree();
    void vscode.window.showWarningMessage('LaunchPilot: Open a workspace folder to discover services.');
  } else {
    let config: LaunchPilotConfig | undefined;
    try {
      config = await loadLaunchPilotConfig(workspaceRoot);
    } catch (error) {
      output.appendLine(`[config] WARNING: Could not load .vscode/launchpilot.json: ${messageOf(error)}; discovering services in memory.`);
    }

    if (!config || config.services.length === 0) {
      try {
        const discovered = await discoverWorkspace(workspaceRoot);
        config = discovered.config;
        for (const warning of discovered.warnings) output.appendLine(`[scan] WARNING: ${warning}`);
        if (config.services.length === 0) {
          const reason = 'Workspace discovery completed but found no runnable services.';
          output.appendLine(`[scan] ${reason}`);
          void vscode.window.showInformationMessage(`LaunchPilot: ${reason}`);
        }
      } catch (error) {
        const reason = `Workspace discovery failed: ${messageOf(error)}`;
        output.appendLine(`[scan] ERROR: ${reason}`);
        void vscode.window.showErrorMessage(`LaunchPilot: ${reason}`);
        config = { version: 1, services: [] };
      }
    }
    orchestrator.setConfig(config);
    syncTree();

    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspaceRoot, '.vscode/launchpilot.json')
    );
    const reloadConfigFromDisk = async (): Promise<void> => {
      if (orchestrator.isStarting()) return;
      try {
        const updated = await loadLaunchPilotConfig(workspaceRoot);
        if (updated) {
          orchestrator.setConfig(updated);
          syncTree();
        }
      } catch (error) {
        output.appendLine(`[config] WARNING: Could not reload .vscode/launchpilot.json: ${messageOf(error)}`);
      }
    };
    context.subscriptions.push(
      watcher,
      watcher.onDidChange(() => void reloadConfigFromDisk()),
      watcher.onDidCreate(() => void reloadConfigFromDisk())
    );
  }
}

export async function deactivate(): Promise<void> {
  const errors: unknown[] = [];
  try {
    await activeRunner?.shutdown();
  } catch (error) {
    errors.push(error);
    activationOutput?.appendLine(`[deactivate] Runner shutdown failed: ${messageOf(error)}`);
  }
  try {
    await activeLiveServer?.shutdown();
  } catch (error) {
    errors.push(error);
    activationOutput?.appendLine(`[deactivate] Live server shutdown failed: ${messageOf(error)}`);
  }
  try {
    await activeOrchestrator?.stopAll();
  } catch (error) {
    errors.push(error);
    activationOutput?.appendLine(`[deactivate] Service shutdown failed: ${messageOf(error)}`);
  }
  activeRunner = undefined;
  activeLiveServer = undefined;
  activeOrchestrator = undefined;
  activationOutput = undefined;
  if (errors.length > 0) throw new AggregateError(errors, 'LaunchPilot did not shut down cleanly.');
}
