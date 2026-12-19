import * as vscode from 'vscode';
import { ServiceConfig, ServiceRuntimeState, ServiceStatus } from '../types.js';

function iconFor(status: ServiceStatus): vscode.ThemeIcon {
  switch (status) {
    case 'Idle':
      return new vscode.ThemeIcon('circle-outline');
    case 'Waiting':
      return new vscode.ThemeIcon('clock', new vscode.ThemeColor('charts.yellow'));
    case 'Starting':
      return new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('charts.blue'));
    case 'Running':
      return new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed'));
    case 'Failed':
      return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
  }
}

function shortErrorSummary(lastError: string | undefined): string | undefined {
  if (!lastError) return undefined;
  const firstLine = lastError.split(/\r?\n/)[0]?.trim() ?? '';
  if (!firstLine) return undefined;
  const errorMatch = /\berror="([^"]+)"/.exec(firstLine);
  const summary = errorMatch?.[1] && errorMatch[1] !== 'none'
    ? errorMatch[1]
    : firstLine;
  return summary.length > 60 ? `${summary.slice(0, 57)}...` : summary;
}

export class ServiceTreeItem extends vscode.TreeItem {
  readonly service: ServiceConfig;

  constructor(service: ServiceConfig, state: ServiceRuntimeState) {
    super(service.name, vscode.TreeItemCollapsibleState.None);
    this.service = service;
    const port = state.activePort ?? service.port;
    const errorSummary = state.status === 'Failed' ? shortErrorSummary(state.lastError) : undefined;
    this.description = `${service.role} · ${state.status}${port ? ` · :${port}` : ''}` +
      `${errorSummary ? ` · ${errorSummary}` : ''}`;
    this.iconPath = iconFor(state.status);
    this.contextValue = `service-${state.status.toLowerCase()}`;
    this.command = {
      command: 'launchpilot.viewLogs',
      title: 'View Service Logs',
      arguments: [this],
    };
    this.tooltip = [
      `${service.role}: ${service.name}`,
      `Status: ${state.status}`,
      `Working directory: ${service.cwd}`,
      `Command: ${service.command}`,
      ...(port ? [`Port: ${port}`] : []),
      ...(state.url ?? service.url ? [`URL: ${state.url ?? service.url}`] : []),
      ...(state.lastError ? [`Error: ${state.lastError}`] : []),
      'Click to view service logs',
    ].join('\n');
  }
}

export class ServicesTreeProvider implements vscode.TreeDataProvider<ServiceTreeItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private services: ServiceConfig[] = [];
  private states = new Map<string, ServiceRuntimeState>();

  update(services: ServiceConfig[], states: ServiceRuntimeState[]): void {
    this.services = services;
    this.states = new Map(states.map((state) => [state.name, state]));
    this.emitter.fire();
  }

  getTreeItem(item: ServiceTreeItem): vscode.TreeItem {
    return item;
  }

  getChildren(): ServiceTreeItem[] {
    return this.services.map((service) => new ServiceTreeItem(
      service,
      this.states.get(service.name) ?? { name: service.name, status: 'Idle' }
    ));
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
