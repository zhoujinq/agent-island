import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, screen, shell, Tray } from 'electron';
import type { Server } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createDemoEvents } from '../shared/demo';
import { isAttentionMode } from '../shared/types';
import type { IngestResult } from './core/store';
import { MainNotificationDispatcher, parseNotificationBridgeEnv } from './core/notifier';
import { getRuntimePaths, loadOrCreateConfig } from './core/config';
import { focusSession } from './core/focus';
import { startEventServer } from './core/server';
import { SessionStore } from './core/store';
import { isAdapterSource } from '../shared/adapters';
import { JsonlWatcherAdapter } from './adapters/jsonl';
import { AdapterObservability } from './adapters/observability';
import { createDisabledWin11ObserverStats, parseWin11ObserverEnv } from '../shared/observers';
import { Win11AgentObserver } from './observers/win11-observer';

const WINDOW_WIDTH = 500;
const COLLAPSED_HEIGHT = 82;
const isDemo = process.env.AGENT_ISLAND_DEMO === '1';
const customDataDirectory = process.env.AGENT_ISLAND_DATA_DIR
  ?? (isDemo ? join(tmpdir(), 'agent-island-demo') : undefined);

app.setName('Agent Island');
app.setAppUserModelId('dev.agentisland.desktop');
if (customDataDirectory) app.setPath('userData', customDataDirectory);
else app.setPath('userData', join(app.getPath('appData'), 'agent-island'));

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let eventServer: Server | null = null;
let store: SessionStore;
let isQuitting = false;
let jsonlWatcher: JsonlWatcherAdapter | null = null;
let win11Observer: Win11AgentObserver | null = null;
const win11ObserverEnv = parseWin11ObserverEnv(process.env);
const adapterObservability = new AdapterObservability();
const bridgeEnvConfig = parseNotificationBridgeEnv(process.env);
let notificationDispatcher: MainNotificationDispatcher | null = null;

function assetPath(filename: string): string {
  return app.isPackaged
    ? join(process.resourcesPath, filename)
    : join(process.cwd(), 'build', filename);
}

function showWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function resizeWindow(requestedHeight: number): void {
  if (!mainWindow) return;
  const bounds = mainWindow.getBounds();
  const display = screen.getDisplayNearestPoint({ x: bounds.x + bounds.width / 2, y: bounds.y });
  const height = Math.max(COLLAPSED_HEIGHT, Math.min(Math.round(requestedHeight), display.workArea.height - 32));
  mainWindow.setBounds({
    x: Math.round(display.workArea.x + (display.workArea.width - WINDOW_WIDTH) / 2),
    y: display.workArea.y + 16,
    width: WINDOW_WIDTH,
    height,
  });
}

function notifyForEvent(result: IngestResult): void {
  if (!notificationDispatcher) return;
  void notificationDispatcher.notify(result);
}

function registerIpc(): void {
  ipcMain.handle('island:get-snapshot', () => store.snapshot());
  ipcMain.handle('island:resize', (_event, height: unknown) => {
    if (typeof height === 'number' && Number.isFinite(height)) resizeWindow(height);
  });
  ipcMain.handle('island:focus', async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') return { ok: false, message: '无效的会话' };
    const session = store.getSession(sessionId);
    if (!session) return { ok: false, message: '会话已不存在，请让 Agent 重新上报' };
    const result = await focusSession(session);
    store.recordFocusOutcome(result.ok);
    return result;
  });
  ipcMain.handle('island:dismiss', (_event, sessionId: unknown) => {
    if (typeof sessionId === 'string') store.dismiss(sessionId);
  });
  ipcMain.handle('island:snooze', (_event, sessionId: unknown, durationMs: unknown) => {
    if (typeof sessionId !== 'string' || typeof durationMs !== 'number') return false;
    return store.snooze(sessionId, durationMs);
  });
  ipcMain.handle('island:unsnooze', (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') return false;
    return store.unsnooze(sessionId);
  });
  ipcMain.handle('island:toggle-pin', (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string') return false;
    return store.togglePin(sessionId);
  });
  ipcMain.handle('island:clear-finished', () => {
    store.clearFinished();
  });
  ipcMain.handle('island:set-muted', (_event, muted: unknown) => {
    store.setMuted(muted === true);
  });
  ipcMain.handle('island:set-attention-mode', (_event, mode: unknown) => {
    if (isAttentionMode(mode)) store.setAttentionMode(mode);
  });
  ipcMain.handle('island:open-config', () => {
    shell.showItemInFolder(getRuntimePaths(app.getPath('userData')).configPath);
  });
  ipcMain.handle('island:hide', () => mainWindow?.hide());
}

function createTray(): void {
  const icon = nativeImage.createFromPath(assetPath('icon.png'));
  tray = new Tray(icon.resize({ width: 20, height: 20 }));
  tray.setToolTip('Agent Island — 多 Agent 待处理队列');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 Agent Island', click: showWindow },
    { type: 'separator' },
    { label: '提醒模式：全部提醒', click: () => store.setAttentionMode('all') },
    { label: '提醒模式：仅紧急（专注）', click: () => store.setAttentionMode('critical_only') },
    { label: '提醒模式：勿扰', click: () => store.setAttentionMode('dnd') },
    { type: 'separator' },
    { label: '打开接入配置目录', click: () => shell.showItemInFolder(getRuntimePaths(app.getPath('userData')).configPath) },
    { type: 'separator' },
    { label: '退出', click: () => { isQuitting = true; app.quit(); } },
  ]));
  tray.on('click', showWindow);
}

function createWindow(): void {
  const display = screen.getPrimaryDisplay();
  mainWindow = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: COLLAPSED_HEIGHT,
    x: Math.round(display.workArea.x + (display.workArea.width - WINDOW_WIDTH) / 2),
    y: display.workArea.y + 16,
    transparent: true,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    icon: assetPath('icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      devTools: !app.isPackaged,
    },
  });

  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.once('ready-to-show', showWindow);

  const developmentUrl = process.env.VITE_DEV_SERVER_URL;
  if (developmentUrl) void mainWindow.loadURL(developmentUrl);
  else void mainWindow.loadFile(join(__dirname, '..', 'dist', 'index.html'));

  store.subscribe((snapshot) => {
    if (!mainWindow?.isDestroyed()) mainWindow?.webContents.send('island:changed', snapshot);
  });

  if (process.env.AGENT_ISLAND_SCREENSHOT) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        if (!mainWindow) return;
        await mainWindow.webContents.executeJavaScript("document.querySelector('[data-testid=island-toggle]')?.click()");
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 700));
        const image = await mainWindow.webContents.capturePage();
        const screenshotPath = resolve(process.env.AGENT_ISLAND_SCREENSHOT as string);
        mkdirSync(dirname(screenshotPath), { recursive: true });
        writeFileSync(screenshotPath, image.toPNG());
        isQuitting = true;
        app.quit();
      }, 900);
    });
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => {
    // The tray keeps the local event service alive.
  });
  app.on('activate', showWindow);
  app.on('before-quit', () => {
    isQuitting = true;
    eventServer?.close();
    jsonlWatcher?.stop();
    win11Observer?.stop();
  });

  void app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    const paths = getRuntimePaths(app.getPath('userData'));
    const config = loadOrCreateConfig(paths);
    store = new SessionStore(isDemo ? undefined : paths.sessionsPath);

    if (isDemo) {
      for (const event of createDemoEvents()) store.ingest(event);
    }

    notificationDispatcher = new MainNotificationDispatcher({
      getAttentionMode: () => store.snapshot().attentionMode,
      bridgeEnabled: bridgeEnvConfig.enabled,
      bridgeDryRun: bridgeEnvConfig.dryRun,
      observability: adapterObservability,
      native: {
        isSupported: () => Notification.isSupported(),
        show: (session, payload) => {
          const notification = new Notification({
            title: payload.title,
            body: payload.body,
            icon: assetPath('icon.png'),
            silent: false,
          });
          notification.on('click', () => {
            showWindow();
            void focusSession(session).then((focusResult) => {
              store.recordFocusOutcome(focusResult.ok);
            });
          });
          notification.show();
        },
      },
    });

    eventServer = startEventServer({
      config,
      store,
      observability: adapterObservability,
      notificationBridgeEnabled: bridgeEnvConfig.enabled,
      getWin11ObserverStats: () => win11Observer?.getStats() ?? createDisabledWin11ObserverStats(win11ObserverEnv.pollIntervalMs),
      onEvent: notifyForEvent,
      onError: (error) => {
        dialog.showErrorBox('Agent Island 无法启动本地事件服务', `端口 ${config.port} 启动失败：${error.message}`);
      },
    });

    const jsonlPath = process.env.AGENT_ISLAND_JSONL;
    if (jsonlPath && !isDemo) {
      const requestedSource = process.env.AGENT_ISLAND_JSONL_SOURCE ?? 'generic';
      jsonlWatcher = new JsonlWatcherAdapter({
        filePath: resolve(jsonlPath),
        source: isAdapterSource(requestedSource) ? requestedSource : 'generic',
        observability: adapterObservability,
        onEvent: (event) => {
          const result = store.ingest({
            event_id: event.eventId,
            agent: event.agent,
            session_id: event.sessionId,
            state: event.state,
            occurred_at: event.occurredAt,
            title: event.title,
            summary: event.summary,
            project: event.project,
            source: event.source && {
              kind: event.source.kind,
              process_id: event.source.processId,
              window_title: event.source.windowTitle,
              workspace: event.source.workspace,
              deeplink: event.source.deeplink,
            },
          });
          if (result.ok) {
            adapterObservability.increment('adapterAcceptedEvents');
            notifyForEvent(result);
          } else {
            adapterObservability.increment('rejectedEvents');
          }
        },
      });
      void jsonlWatcher.start();
    }

    if (win11ObserverEnv.enabled && !isDemo) {
      win11Observer = new Win11AgentObserver({
        pollIntervalMs: win11ObserverEnv.pollIntervalMs,
        onEvent: (event) => {
          const result = store.ingest({
            event_id: event.eventId,
            agent: event.agent,
            session_id: event.sessionId,
            state: event.state,
            occurred_at: event.occurredAt,
            title: event.title,
            summary: event.summary,
            project: event.project,
            source: event.source && {
              kind: event.source.kind,
              process_id: event.source.processId,
              window_title: event.source.windowTitle,
              workspace: event.source.workspace,
              deeplink: event.source.deeplink,
            },
          });
          if (result.ok) {
            adapterObservability.increment('adapterAcceptedEvents');
            notifyForEvent(result);
          } else {
            adapterObservability.increment('rejectedEvents');
          }
        },
      });
      win11Observer.start();
    }

    registerIpc();
    createTray();
    createWindow();
  });
}
