'use strict';

function createDesktopLifecycle({
  app,
  getWindow,
  createWindow,
  stopBackend,
  closeToTray = true,
  persistCloseToTray = () => {},
  destroyTray = () => {},
  // Asks the person whether to quit and discard unsaved data-viewer changes (#565); true to quit.
  confirmDiscard = async () => true,
}) {
  let quitting = false;
  let closeWindowToTray = closeToTray;
  let pending = { count: 0, lang: 'en' };
  let discardConfirmed = false;
  let asking = null;

  function showWindow() {
    let window = getWindow();
    if (!window || window.isDestroyed?.()) window = createWindow();
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  function attachWindow(window) {
    window.on('close', event => {
      if (quitting) return;
      if (closeWindowToTray) {
        // Hiding to the tray loses nothing, so it never asks.
        event.preventDefault();
        window.hide();
        return;
      }
      // Without the tray, closing the window quits KUA: ask first when changes would be lost.
      if (!mustAsk()) return;
      event.preventDefault();
      confirmQuit().then(ok => { if (ok) window.close(); });
    });
  }

  /** What the window reports: how many data-viewer changes are not saved yet, and its language. */
  function setPendingChanges(state = {}) {
    const count = Number.parseInt(state.count, 10);
    pending = { count: Number.isFinite(count) && count > 0 ? count : 0, lang: state.lang === 'es' ? 'es' : 'en' };
  }

  const mustAsk = () => pending.count > 0 && !discardConfirmed;

  /** True when KUA may quit: nothing is pending, or the person chose to discard it. */
  async function confirmQuit() {
    if (!mustAsk()) return true;
    if (!asking) {
      // The question goes over the window, so it must be visible (Quit from the tray).
      asking = Promise.resolve()
        .then(() => { showWindow(); return confirmDiscard({ ...pending }); })
        .then(Boolean, () => false)
        .finally(() => { asking = null; });
    }
    const ok = await asking;
    if (ok) discardConfirmed = true;
    return ok;
  }

  function setCloseToTray(enabled) {
    closeWindowToTray = Boolean(enabled);
    persistCloseToTray(closeWindowToTray);
  }

  function allowQuit() {
    quitting = true;
  }

  async function quit() {
    if (!(await confirmQuit())) return false;
    allowQuit();
    app.quit();
    return true;
  }

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    // Any other way out (the OS menu, a signal-free app.quit()): stop, ask, and only then stop the backend.
    if (mustAsk()) {
      event?.preventDefault?.();
      quitting = false;
      confirmQuit().then(ok => { if (ok) { allowQuit(); app.quit(); } });
      return;
    }
    allowQuit();
    destroyTray();
    stopBackend();
  });

  return {
    attachWindow,
    showWindow,
    setCloseToTray,
    allowQuit,
    quit,
    confirmQuit,
    setPendingChanges,
    get closeToTray() { return closeWindowToTray; },
  };
}

/** The native question shown before quitting with unsaved data-viewer changes (#565). Button 1 quits. */
function discardPrompt({ count = 0, lang = 'en' } = {}) {
  if (lang === 'es') {
    return {
      type: 'warning', title: 'KuaDashboard', noLink: true, defaultId: 0, cancelId: 0,
      buttons: ['Quedarme', 'Salir y descartar'],
      message: count === 1 ? 'Hay 1 fila con cambios sin guardar en el visor de datos.' : `Hay ${count} filas con cambios sin guardar en el visor de datos.`,
      detail: 'Si sales de KUA se descartan. Quédate para revisarlos y guardarlos con Ctrl+S.',
    };
  }
  return {
    type: 'warning', title: 'KuaDashboard', noLink: true, defaultId: 0, cancelId: 0,
    buttons: ['Stay', 'Quit and discard'],
    message: count === 1 ? 'The data viewer has 1 row with unsaved changes.' : `The data viewer has ${count} rows with unsaved changes.`,
    detail: 'Quitting KUA discards them. Stay to review them and save them with Ctrl+S.',
  };
}

module.exports = { createDesktopLifecycle, discardPrompt };