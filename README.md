# LaunchPilot

LaunchPilot provides three independent development tools in VS Code:

- **Service orchestration** discovers workspace services, starts them in dependency order, and checks readiness. For Compose infrastructure, it can start Docker Desktop or Colima when the daemon is unavailable. After backend services settle and the primary frontend passes an HTTP check, it can open that frontend in the system browser.
- **Single-file runner** runs the active file or selection for Python, JavaScript, TypeScript, C/C++, Go, Rust, Java, and shell scripts.
- **Static live server** serves a local directory on `127.0.0.1` and reloads open pages when files change.

## Service orchestration

Use **LaunchPilot: Scan Project** to discover services and create `.vscode/launchpilot.json`. **Start All**, **Stop All**, the Services view, and per-service output channels manage discovered services.

`launchpilot.autoStartDocker` and `launchpilot.autoOpenBrowser` are enabled by default. Docker daemon startup is not automated on Linux. Set `launchpilot.browser` to `external` or `simpleBrowser` to choose where the static live server opens.

## Runner and live server

Use **LaunchPilot: Run Active File** or its editor title-bar play button. The default shortcut is `Ctrl+Alt+N` (`Cmd+Option+N` on macOS). Dirty files are saved before running by default; change `launchpilot.runner.saveBeforeRun` to disable this.

Additional file extensions can be configured through `launchpilot.runner.executors`. Each executor has a `command` and `args` array. Arguments support `{file}`, `{cwd}`, `{workspace}`, and `{basename}`.

Use **LaunchPilot: Start Live Server** to serve the workspace, or the directory containing the active HTML file. The server starts at port 5500 or the next available port and is available only on the local machine. Use **Stop Live Server** or the status bar item to stop it.

## Development

Requires Node.js 20+ and VS Code 1.93+.

```bash
npm install
npm run compile
npm run build
npm test
```
