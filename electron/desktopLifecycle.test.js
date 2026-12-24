'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createDesktopLifecycle, discardPrompt } = require('./desktopLifecycle');

class FakeWindow extends EventEmitter {
  constructor() {
    super();
    this.minimized = true;
    this.hidden = false;
    this.restored = false;
    this.focused = false;
  }

  isMinimized() { return this.minimized; }
  restore() { this.restored = true; this.minimized = false; }
  show() { this.hidden = false; }
  hide() { this.hidden = true; }
  focus() { this.focused = true; }
}

function setup(options = {}) {
  const app = new EventEmitter();
  app.quitCalls = 0;
  app.quit = () => { app.quitCalls += 1; };
  const window = new FakeWindow();
  const calls = { stopped: 0, trayDestroyed: 0, persisted: [] };
  const lifecycle = createDesktopLifecycle({
    app,
    getWindow: () => window,
    createWindow: () => window,
    stopBackend: () => { calls.stopped += 1; },
    destroyTray: () => { calls.trayDestroyed += 1; },
    persistCloseToTray: value => calls.persisted.push(value),
    ...options,
  });
  lifecycle.attachWindow(window);
  return { app, window, lifecycle, calls };
}

test('closing hides the window without stopping the backend; show restores it', () => {
  const { window, lifecycle, calls } = setup();
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });

  assert.equal(prevented, true);
  assert.equal(window.hidden, true);
  assert.equal(calls.stopped, 0);

  lifecycle.showWindow();
  assert.equal(window.hidden, false);
  assert.equal(window.restored, true);
  assert.equal(window.focused, true);
});

test('close-to-tray is configurable and persisted', () => {
  const { window, lifecycle, calls } = setup();
  lifecycle.setCloseToTray(false);
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });

  assert.equal(lifecycle.closeToTray, false);
  assert.deepEqual(calls.persisted, [false]);
  assert.equal(prevented, false);
});

test('explicit quit allows window close and stops the backend once on before-quit', async () => {
  const { app, window, lifecycle, calls } = setup();
  await lifecycle.quit();
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });

  assert.equal(app.quitCalls, 1);
  assert.equal(prevented, false);
  app.emit('before-quit');
  assert.equal(calls.stopped, 1);
  assert.equal(calls.trayDestroyed, 1);
});

test('closing the last non-hidden window requests application quit', () => {
  const { app } = setup({ closeToTray: false });
  app.emit('window-all-closed');
  assert.equal(app.quitCalls, 1);
});
function asker(answers) {
  const asked = [];
  return { asked, confirmDiscard: async pending => { asked.push(pending); return answers.shift(); } };
}
const quitEvent = () => { const event = { prevented: false, preventDefault() { event.prevented = true; } }; return event; };

test('without unsaved changes, quitting never asks (#565)', async () => {
  const { asked, confirmDiscard } = asker([]);
  const { app, lifecycle, calls } = setup({ confirmDiscard });
  lifecycle.setPendingChanges({ count: 0 });
  assert.equal(await lifecycle.quit(), true);
  const event = quitEvent();
  app.emit('before-quit', event);
  assert.equal(event.prevented, false);
  assert.deepEqual(asked, []);
  assert.equal(calls.stopped, 1);
});

test('with unsaved changes, Quit asks; staying keeps the backend and the tray (#565)', async () => {
  const { asked, confirmDiscard } = asker([false, true]);
  const { app, window, lifecycle, calls } = setup({ confirmDiscard });
  window.hide();
  lifecycle.setPendingChanges({ count: 3, lang: 'es' });

  assert.equal(await lifecycle.quit(), false);
  assert.deepEqual(asked, [{ count: 3, lang: 'es' }]);
  assert.equal(window.hidden, false, 'the window shows so the question is visible');
  assert.equal(app.quitCalls, 0);
  assert.equal(calls.stopped, 0);
  // Closing the window still hides it to the tray, without asking.
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(window.hidden, true);
  assert.equal(asked.length, 1);

  // Choosing to discard quits, and before-quit then stops the backend without asking again.
  assert.equal(await lifecycle.quit(), true);
  assert.equal(app.quitCalls, 1);
  const event = quitEvent();
  app.emit('before-quit', event);
  assert.equal(event.prevented, false);
  assert.equal(calls.stopped, 1);
  assert.equal(asked.length, 2);
});

test('a quit that skips the menu stops at before-quit, asks, and the backend stays when the person stays (#565)', async () => {
  const { asked, confirmDiscard } = asker([false, true]);
  const { app, window, lifecycle, calls } = setup({ confirmDiscard });
  lifecycle.setPendingChanges({ count: 1 });

  const first = quitEvent();
  app.emit('before-quit', first);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.prevented, true);
  assert.equal(calls.stopped, 0);
  assert.equal(calls.trayDestroyed, 0);
  assert.equal(app.quitCalls, 0);
  // Still running: closing hides to the tray again.
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);

  const second = quitEvent();
  app.emit('before-quit', second);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.quitCalls, 1, 'quits again after the person chose to discard');
  app.emit('before-quit', quitEvent());
  assert.equal(calls.stopped, 1);
  assert.equal(asked.length, 2);
});

test('without the tray, closing the window asks before it quits; a reload clears what is pending (#565)', async () => {
  const { asked, confirmDiscard } = asker([false]);
  const { window, lifecycle } = setup({ confirmDiscard, closeToTray: false });
  let closed = 0;
  window.close = () => { closed += 1; };
  lifecycle.setPendingChanges({ count: 2 });
  let prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(prevented, true);
  assert.equal(closed, 0);
  assert.equal(asked.length, 1);

  lifecycle.setPendingChanges({ count: 0 });
  prevented = false;
  window.emit('close', { preventDefault() { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(asked.length, 1);
});

test('the question is in the window language and its default keeps KUA open (#565)', () => {
  const en = discardPrompt({ count: 1, lang: 'en' });
  assert.deepEqual([en.buttons, en.defaultId, en.cancelId], [['Stay', 'Quit and discard'], 0, 0]);
  assert.match(en.message, /1 row with unsaved changes\./);
  const es = discardPrompt({ count: 4, lang: 'es' });
  assert.deepEqual(es.buttons, ['Quedarme', 'Salir y descartar']);
  assert.match(es.message, /4 filas con cambios sin guardar/);
});
