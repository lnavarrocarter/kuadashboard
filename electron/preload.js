'use strict';
/**
 * electron/preload.js
 * Secure IPC bridge between the Electron renderer (Vue app) and the main process.
 *
 * Uses contextBridge to expose a minimal, typed API on `window.kuaElectron`.
 * The renderer NEVER gets direct access to Node.js or Electron internals.
 *
 * Exposed API (window.kuaElectron):
 *   openExternal(url)          → opens URL in the default system browser
 *   platform()                 → returns process.platform ('win32', 'darwin', 'linux')
 *   onUpdateAvailable(cb)      → registers a listener for app update notifications
 *   onSystemToolsChanged(cb)   → registers a listener when CLI tool availability changes
 *   removeListener(channel, cb)→ cleans up IPC listeners
 *   getVersion()               → returns the app version from package.json
 */

const { contextBridge, ipcRenderer, shell } = require('electron');

// Allowlist of valid IPC channels the renderer may listen to
const ALLOWED_RECEIVE = new Set([
  'update:available',
  'update:downloaded',
  'update:error',
  'system-tools:changed',
  'server:ready',
  'server:error',
  'vercel:oauth-complete',
  'vercel:oauth-error',
]);

contextBridge.exposeInMainWorld('kuaElectron', {
  /** Open a URL in the OS default browser (safe — validated against http/https) */
  openExternal(url) {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) {
      shell.openExternal(url);
    }
  },

  /**
   * Ask to apply a MySQL change an agent proposed (#534). The main process shows a native
   * confirmation dialog; only a person confirming it runs the change.
   */
  approveMysqlChange(planId) {
    return ipcRenderer.invoke('mysql:approve-change', String(planId));
  },

  /**
   * Ask to apply several pending changes behind one native confirmation (#632), oldest first;
   * the first one that fails stops the rest.
   */
  approveMysqlChanges(planIds) {
    return ipcRenderer.invoke('mysql:approve-changes', Array.isArray(planIds) ? planIds.map(String) : []);
  },

  /**
   * The token for actions only the desktop app may take (#539): raising what AI agents may do,
   * exporting secrets. Null outside the KUA window.
   */
  desktopToken() {
    return ipcRenderer.invoke('kua:desktop-token');
  },

  /**
   * How many data-viewer changes are not saved yet (#565), so quitting KUA asks before it
   * discards them. Hiding the window to the tray never asks.
   */
  setPendingChanges(count, lang) {
    ipcRenderer.send('app:pending-changes', { count: Number(count) || 0, lang: lang === 'es' ? 'es' : 'en' });
  },

  /** Current OS platform */
  platform() {
    return process.platform;
  },

  /** App version from package.json */
  getVersion() {
    return ipcRenderer.sendSync('app:version');
  },

  /**
   * Listen to an IPC channel from main process.
   * Only channels in ALLOWED_RECEIVE are permitted.
   */
  on(channel, callback) {
    if (!ALLOWED_RECEIVE.has(channel)) {
      console.warn(`[preload] Blocked attempt to listen on channel: ${channel}`);
      return;
    }
    // Wrap to avoid leaking the full event object to the renderer
    const handler = (_event, ...args) => callback(...args);
    ipcRenderer.on(channel, handler);
    return handler; // return so caller can pass it to removeListener
  },

  /** Remove a previously registered IPC listener */
  removeListener(channel, handler) {
    if (!ALLOWED_RECEIVE.has(channel)) return;
    ipcRenderer.removeListener(channel, handler);
  },

  /** Convenience: listen to app update available notification */
  onUpdateAvailable(cb) {
    return this.on('update:available', cb);
  },

  /** Convenience: listen to system tool change notifications */
  onSystemToolsChanged(cb) {
    return this.on('system-tools:changed', cb);
  },

  /** Convenience: listen to update downloaded notification */
  onUpdateDownloaded(cb) {
    return this.on('update:downloaded', cb);
  },

  /** Trigger install of downloaded update and restart */
  installUpdate() {
    ipcRenderer.send('app:install-update');
  },

  /** Manually trigger an update check */
  checkForUpdates() {
    ipcRenderer.send('app:check-updates');
  },

  /**
   * Open a native OS file-picker dialog and return the selected path.
   * Returns null if the user cancels.
   * opts: { title?, filters?: [{ name, extensions }][], properties? }
   */
  openFileDialog(opts = {}) {
    return ipcRenderer.invoke('dialog:openFile', opts);
  },

  /** Open the Vercel OAuth start URL in the OS browser */
  startVercelOAuth(profileName = 'Vercel') {
    // Derive the backend origin from the current page URL (e.g. http://localhost:7190)
    const origin = window.location.origin;
    const params = new URLSearchParams({ profileName });
    const url    = `${origin}/api/cloud/vercel/oauth/start?${params}`;
    shell.openExternal(url);
  },

  /** Listen for successful Vercel OAuth completion — cb({ id, name }) */
  onVercelOAuthComplete(cb) {
    return this.on('vercel:oauth-complete', cb);
  },

  /** Listen for Vercel OAuth errors — cb(errorMessage) */
  onVercelOAuthError(cb) {
    return this.on('vercel:oauth-error', cb);
  },
});
