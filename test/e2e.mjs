// End-to-end test. Runs the extension in headless Brave with a throwaway profile.
//   node test/e2e.mjs            (set BRAVE=/path/to/browser to override)
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';

const BRAVE = process.env.BRAVE ?? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const profile = mkdtempSync(join(tmpdir(), 'tabsaver-'));
const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<title>Page ${req.url}</title>`);
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const site = `http://127.0.0.1:${server.address().port}`;

const browser = spawn(BRAVE, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1200,800', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

let nextId = 0, buffer = '';
const waiting = new Map();
browser.stdio[4].on('data', (d) => {
  buffer += d;
  const parts = buffer.split('\0');
  buffer = parts.pop();
  for (const p of parts) {
    const m = JSON.parse(p);
    if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') console.error('PAGE ERROR', m.params.exceptionDetails.exception?.description);
  }
});
const cdp = (method, params = {}, sessionId) => new Promise((ok, fail) => {
  const id = ++nextId;
  const timer = setTimeout(() => fail(new Error(`${method} timed out`)), 20000);
  waiting.set(id, (m) => { clearTimeout(timer); m.error ? fail(new Error(`${method}: ${m.error.message}`)) : ok(m.result); });
  browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 60; i++) { const v = await fn(); if (v) return v; await sleep(100); }
  throw new Error(`Timed out waiting for ${what}`);
}

try {
  const { id: ext } = await cdp('Extensions.loadUnpacked', { path: resolve(import.meta.dirname, '..') });
  const base = `chrome-extension://${ext}`;
  // A popup-type window hosts the test driver, so saves ignore it.
  const attach = async (targetId) => {
    const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
    await cdp('Runtime.enable', {}, sessionId);
    return async (fn, ...args) => {
      const r = await cdp('Runtime.evaluate', {
        expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true, userGesture: true,
      }, sessionId);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
  };
  const findTarget = (test) => until(async () => (await cdp('Target.getTargets')).targetInfos.find(test), 'target');
  const { targetId } = await cdp('Target.createTarget', { url: `${base}/popup.html` });
  const boot = await attach(targetId);
  await until(() => boot(() => !!globalThis.chrome?.windows), 'extension page');
  await boot((u) => chrome.windows.create({ url: u, type: 'popup' }).then(() => {}), `${base}/base.css`);
  const driver = await findTarget((t) => t.url === `${base}/base.css`);
  const page = await attach(driver.targetId);
  await until(() => page(() => !!globalThis.chrome?.windows), 'driver');
  await cdp('Target.closeTarget', { targetId });

  const send = (action, args) => page(async (action, args) => {
    const r = await chrome.runtime.sendMessage({ action, args });
    if (r.error) throw new Error(r.error);
    return r.result ?? null;
  }, action, args);
  const model = () => page(async () => (await import('./store.js')).readModel());
  const tabs = () => page(async () => (await chrome.tabs.query({ windowType: 'normal' }))
    .map((t) => ({ id: t.id, url: t.url || t.pendingUrl, pinned: t.pinned, windowId: t.windowId, index: t.index })));
  const open = async (paths, pinned = 0) => {
    const id = await page(async (urls, pinned) => {
      const w = await chrome.windows.create({ url: urls });
      const list = await chrome.tabs.query({ windowId: w.id });
      for (const t of list.slice(0, pinned)) await chrome.tabs.update(t.id, { pinned: true });
      return w.id;
    }, paths.map((p) => site + p), pinned);
    await until(() => page(async (id) => (await chrome.tabs.query({ windowId: id })).every((t) => t.status === 'complete' && t.title.startsWith('Page')), id), 'pages to load');
    return id;
  };
  const paths = (list) => list.map((x) => x.url.replace(site, ''));
  const check = async (name, fn) => { await fn(); console.log('ok  ', name); };

  await check('default shortcuts are registered', async () => {
    const keys = await page(async () => (await chrome.commands.getAll()).filter((c) => c.shortcut).map((c) => c.name));
    for (const k of ['save-tab', 'save-window', 'save-all', 'open-manager']) assert(keys.includes(k), k);
  });

  let win;
  await check('save one tab: bookmarked in Inbox, closed, others untouched', async () => {
    win = await open(['/a', '/b', '/c']);
    const b = (await tabs()).find((t) => t.url === `${site}/b`);
    assert.deepEqual(await send('save', { scope: 'tab', tabId: b.id }), { saved: 1, closed: 1 });
    const [item] = (await model()).items;
    assert.equal(item.title, 'Page /b');
    assert.equal(item.category, 'Inbox');
    assert.equal(item.groupId, null);
    assert.equal(item.site, '127.0.0.1');
    assert(Date.now() - item.date < 60000);
    assert.deepEqual(paths((await tabs()).filter((t) => t.windowId === win)), ['/a', '/c']);
  });

  await check('undo reopens the tab in place and removes the bookmark', async () => {
    assert.deepEqual(await send('undo'), { reopened: 1 });
    assert.equal((await model()).items.length, 0);
    await until(async () => paths((await tabs()).filter((t) => t.windowId === win)).join() === '/a,/b,/c', 'reopened tab');
  });

  await check('save window: grouped in order, window closed', async () => {
    await send('save', { scope: 'window', windowId: win });
    const m = await model();
    assert.equal(m.groups.length, 1);
    assert.deepEqual(paths(m.items), ['/a', '/b', '/c']);
    assert(m.items.every((i) => i.groupId === m.groups[0].id));
    assert(!(await tabs()).some((t) => t.windowId === win));
  });

  await check('restore one tab: opened and archived, group keeps the rest', async () => {
    const a = (await model()).items.find((i) => i.url.endsWith('/a'));
    const host = await open(['/host']);
    assert.deepEqual(await send('restore', { ids: [a.id], windowId: host }), { opened: 1, failed: 0 });
    const m = await model();
    const archived = m.items.filter((i) => i.archived);
    assert.deepEqual(paths(archived), ['/a']);
    assert.equal(archived[0].category, 'Inbox');
    assert.equal(archived[0].date, a.date);
    assert.equal(m.items.filter((i) => !i.archived).length, 2);
    assert((await tabs()).some((t) => t.windowId === host && t.url === `${site}/a`));
  });

  await check('saving it again removes the archived copy; undo puts it back', async () => {
    const save = async () => send('save', { scope: 'tab', tabId: (await tabs()).find((t) => t.url === `${site}/a`).id });
    const copies = async () => (await model()).items.filter((i) => i.url === `${site}/a`).map((i) => i.archived);
    await save();
    assert.deepEqual(await copies(), [false]);
    await send('undo');
    assert.deepEqual(await copies(), [true]);
    await save();
    assert.deepEqual(await copies(), [false]);
  });

  let work;
  await check('moving a whole group keeps it together; category rename and delete are safe', async () => {
    work = await send('createCategory', { name: 'Work' });
    const before = await model();
    const ids = before.items.filter((i) => i.groupId).map((i) => i.id);
    await send('move', { ids, categoryId: work });
    let m = await model();
    assert.equal(m.groups[0].category, 'Work');
    assert.equal(m.groups[0].count, 2);
    await send('renameCategory', { id: work, name: 'Job' });
    assert.equal((await model()).groups[0].category, 'Job');
    await assert.rejects(send('createCategory', { name: 'Archive' }));
    await send('deleteCategory', { id: work });
    m = await model();
    assert.equal(m.groups[0].category, 'Inbox');
    assert.equal(m.items.length, before.items.length);
  });

  await check('restore a group to a new window, then move it back from the archive', async () => {
    const g = (await model()).groups[0];
    const ids = (await model()).items.filter((i) => i.groupId === g.id).map((i) => i.id);
    await send('restore', { ids, newWindow: true });
    let m = await model();
    assert.deepEqual(m.groups.map((x) => [x.title, x.archived, x.count]), [[g.title, true, 2]]);
    await send('unarchive', { ids });
    m = await model();
    assert.deepEqual(m.groups.map((x) => [x.title, x.archived, x.count]), [[g.title, false, 2]]);
  });

  await check('save everything: one group per window, pinned saved but left open, manager open', async () => {
    const pinnedWin = await open(['/pin', '/x'], 1);
    const before = (await model()).items.length;
    const wins = new Set((await tabs()).filter((t) => t.url.startsWith(site)).map((t) => t.windowId)).size;
    const groupsBefore = (await model()).groups.length;
    const { saved, closed } = await send('save', { scope: 'all' });
    assert.equal(saved, closed + 1);
    const m = await model();
    assert.equal(m.items.length, before + saved);
    assert.equal(m.groups.length, groupsBefore + wins);
    assert(m.items.some((i) => i.url === `${site}/pin` && !i.archived));
    const left = await tabs();
    assert.deepEqual(left.filter((t) => t.url.startsWith(site)).map((t) => [t.url, t.pinned, t.windowId]), [[`${site}/pin`, true, pinnedWin]]);
    assert(left.some((t) => t.url === `${base}/manager.html`));
  });

  await check('browser pages are never saved', async () => {
    const id = await page(async () => (await chrome.tabs.create({ url: 'chrome://version' })).id);
    await sleep(500);
    assert.deepEqual(await send('save', { scope: 'tab', tabId: id }), { saved: 0, closed: 0 });
    assert((await tabs()).some((t) => t.id === id));
  });

  await check('manager renders, searches, and filters', async () => {
    await send('createCategory', { name: 'Research' });
    const ui = await attach((await findTarget((t) => t.url === `${base}/manager.html`)).targetId);
    const total = (await model()).items.filter((i) => !i.archived).length;
    await until(() => ui((n) => document.querySelectorAll('.row').length === n, total), 'rows');
    await ui(() => { const s = document.querySelector('#search'); s.value = 'page /pin'; s.oninput(); });
    assert.equal(await ui(() => document.querySelectorAll('.row').length), 1);
    await ui(() => { const s = document.querySelector('#search'); s.value = ''; s.oninput(); });
    await ui(() => document.querySelector('.row input').click());
    assert.equal(await ui(() => document.querySelector('#count').textContent), '1 selected');
    if (process.env.SHOTS) await shoot(`${base}/manager.html`, 'manager.png');
  });

  await check('popup renders with shortcuts and categories', async () => {
    const { targetId } = await cdp('Target.createTarget', { url: `${base}/popup.html` });
    const ui = await attach(targetId);
    await until(() => ui(() => document.querySelectorAll('#category option').length >= 2 && document.querySelector('kbd').textContent), 'popup');
    if (process.env.SHOTS) await shoot(`${base}/popup.html`, 'popup.png');
  });

  async function shoot(url, name) {
    const t = await findTarget((x) => x.url === url);
    await cdp('Target.activateTarget', { targetId: t.targetId });
    const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    const { data } = await cdp('Page.captureScreenshot', {}, sessionId);
    writeFileSync(join(process.env.SHOTS, name), Buffer.from(data, 'base64'));
  }
  console.log('all passed');
} catch (err) {
  console.error('FAILED', err);
  process.exitCode = 1;
} finally {
  const exited = new Promise((r) => browser.once('exit', r));
  browser.kill();
  await exited;
  server.close();
  server.closeAllConnections();
  rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
