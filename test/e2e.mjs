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

let nextId = 0, buffer = '', browser;
const waiting = new Map();
function launch() {
  buffer = '';
  browser = spawn(BRAVE, ['--headless=new', '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1200,800', 'about:blank'],
  { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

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
}
launch();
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
  const extPath = resolve(import.meta.dirname, '..');
  const { id: ext } = await cdp('Extensions.loadUnpacked', { path: extPath });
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
  let page;
  async function startDriver() {
  const { targetId } = await cdp('Target.createTarget', { url: `${base}/popup.html` });
  const boot = await attach(targetId);
  await until(() => boot(() => !!globalThis.chrome?.windows), 'extension page');
  await boot((u) => chrome.windows.create({ url: u, type: 'popup' }).then(() => {}), `${base}/base.css`);
  const driver = await findTarget((t) => t.url === `${base}/base.css`);
  page = await attach(driver.targetId);
  await until(() => page(() => !!globalThis.chrome?.windows), 'driver');
  await cdp('Target.closeTarget', { targetId });
  }
  await startDriver();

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

  await page(() => chrome.storage.local.set({ promptOnClose: false }));

  await check('default shortcuts are registered', async () => {
    const keys = await page(async () => (await chrome.commands.getAll()).filter((c) => c.shortcut).map((c) => c.name));
    for (const k of ['save-tab', 'save-window', 'save-all', 'open-manager']) assert(keys.includes(k), k);
  });

  let win;
  await check('save one tab: bookmarked in Inbox, closed, others untouched', async () => {
    win = await open(['/a', '/b', '/c']);
    const b = (await tabs()).find((t) => t.url === `${site}/b`);
    assert.deepEqual(await send('save', { scope: 'tab', tabId: b.id }), { saved: 1, closed: 1, skipped: 0 });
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

  const tabAt = async (path, windowId) => (await tabs()).find((t) => t.url === site + path && (!windowId || t.windowId === windowId));
  const saved = async (path) => (await model()).items.filter((i) => i.url === site + path && !i.archived);
  const openState = () => page(async () => (await import('./open.js')).readOpen());
  const newTab = (windowId, path) => page((windowId, url) => chrome.tabs.create({ windowId, url }).then((t) => t.id), windowId, site + path);
  const catOf = async (id) => (await openState()).tabs[id]?.cat;

  await check('a pinned tab that is already saved is skipped', async () => {
    const pin = await tabAt('/pin');
    assert.deepEqual(await send('save', { scope: 'window', windowId: pin.windowId }), { saved: 0, closed: 0, skipped: 1 });
    assert.equal((await saved('/pin')).length, 1);
  });

  let red, blue;
  await check('categories get distinct colors that can be changed and survive a rename', async () => {
    red = await send('createCategory', { name: 'Red' });
    blue = await send('createCategory', { name: 'Blue' });
    const color = async (id) => (await model()).categories.find((c) => c.id === id).color;
    assert.notEqual(await color(red), await color(blue));
    await send('setColor', { id: red, color: 'red' });
    await send('renameCategory', { id: red, name: 'Crimson' });
    assert.equal(await color(red), 'red');
  });

  await check('assigned tab saves to its category; after restore and re-save it returns there', async () => {
    const w = await open(['/cat', '/other']);
    const id = (await tabAt('/cat')).id;
    await send('assignTab', { tabId: id, categoryId: red });
    assert.equal(await page((tabId) => chrome.action.getBadgeText({ tabId }), id), 'Cri');
    await send('save', { scope: 'tab', tabId: id });
    let [item] = await saved('/cat');
    assert.equal(item.category, 'Crimson');
    await send('restore', { ids: [item.id], windowId: w });
    assert.equal(await catOf((await tabAt('/cat')).id), red);
    // Even without the open assignment, the archive remembers.
    await send('assignTab', { tabId: (await tabAt('/cat')).id, categoryId: null });
    await send('save', { scope: 'tab', tabId: (await tabAt('/cat')).id });
    [item] = await saved('/cat');
    assert.equal(item.category, 'Crimson');
    assert(!(await model()).items.some((i) => i.url === `${site}/cat` && i.archived));
    await send('undo');
    await send('save', { scope: 'window', windowId: w });
  });

  await check('window category covers open tabs only; a lock also covers new ones', async () => {
    const w = await open(['/w1', '/w2']);
    await send('assignWindow', { windowId: w, categoryId: blue });
    const loose = await newTab(w, '/w3');
    await sleep(300);
    assert.equal(await catOf(loose), undefined);
    await send('lockWindow', { windowId: w, categoryId: blue });
    const auto = await newTab(w, '/w4');
    await until(async () => (await catOf(auto)) === blue, 'auto category');
    await send('assignTab', { tabId: auto, categoryId: red });
    await send('save', { scope: 'window', windowId: w });
    assert.deepEqual(await Promise.all(['/w1', '/w2', '/w3', '/w4'].map(async (p) => (await saved(p))[0].category)),
      ['Blue', 'Blue', 'Inbox', 'Crimson']);
    const names = new Set(await Promise.all(['/w1', '/w3', '/w4'].map(async (p) => (await saved(p))[0].groupTitle.replace(/ \(\d+\)$/, ''))));
    assert.equal(names.size, 1);
    await send('undo');
    const again = await until(() => tabAt('/w4'), 'reopened');
    assert.equal(await catOf(again.id), red);
    assert.equal((await openState()).locks[again.windowId].cat, blue);
    await sleep(500);
    assert.equal(await catOf((await tabAt('/w3')).id), undefined);
    await send('save', { scope: 'window', windowId: again.windowId });
  });

  await check('changing an archived tab\'s category keeps it archived; dropping it on a category does not', async () => {
    const [item] = await saved('/w1');
    await send('archive', { ids: [item.id] });
    const now = async () => { const i = (await model()).items.find((x) => x.id === item.id); return [i.category, i.archived]; };
    await send('move', { ids: [item.id], categoryId: red, keepArchived: true });
    assert.deepEqual(await now(), ['Crimson', true]);
    await send('move', { ids: [item.id], categoryId: blue });
    assert.deepEqual(await now(), ['Blue', false]);
  });

  await check('browser pages are never saved', async () => {
    const id = await page(async () => (await chrome.tabs.create({ url: 'chrome://version' })).id);
    await sleep(500);
    assert.deepEqual(await send('save', { scope: 'tab', tabId: id }), { saved: 0, closed: 0, skipped: 0 });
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
    await ui(() => document.querySelector('#bulk-clear').click());
    const picked = await ui((red) => {
      const row = [...document.querySelectorAll('.row')].find((r) => r.querySelector('.title').textContent === 'Page /w2');
      const chip = row.querySelector('.chip');
      chip.value = red;
      chip.onchange();
      return true;
    }, red);
    assert(picked);
    await until(async () => (await saved('/w2'))[0].category === 'Crimson', 'chip to change the category');
    await ui(() => [...document.querySelectorAll('nav button')].find((b) => b.textContent.startsWith('Crimson')).click());
    assert.equal(await ui(() => document.querySelectorAll('.swatch').length), 9);
    if (process.env.SHOTS) { await sleep(300); await shoot(`${base}/manager.html`, 'category.png'); }
    await ui(() => document.querySelector('nav button').click());
    if (process.env.SHOTS) await shoot(`${base}/manager.html`, 'manager.png');
  });

  await check('popup renders with shortcuts and categories', async () => {
    const { targetId } = await cdp('Target.createTarget', { url: `${base}/popup.html` });
    const ui = await attach(targetId);
    await until(() => ui(() => document.querySelectorAll('#tab-category option').length >= 5 && document.querySelector('kbd').textContent), 'popup');
    const pick = (sel, value) => ui((sel, value) => { const s = document.querySelector(sel); s.value = value; s.onchange(); }, sel, value);
    await pick('#window-category', blue);
    await until(() => ui(() => !document.querySelector('#lock').disabled), 'lock to enable');
    await ui(() => document.querySelector('#lock').click());
    await until(async () => Object.values((await openState()).locks).some((l) => l.cat === blue && !l.closedAt), 'lock');
    await pick('#tab-category', red);
    await until(() => ui((red) => document.querySelector('#tab-category').value === red, red), 'tab category');
    if (process.env.SHOTS) await shoot(`${base}/popup.html`, 'popup.png');
  });

  const press = async (sessionId, key) => {
    const digit = /^\d$/.test(key);
    const params = { key, code: digit ? `Digit${key}` : key.length === 1 ? `Key${key.toUpperCase()}` : key,
      windowsVirtualKeyCode: { Escape: 27, Enter: 13, ArrowDown: 40, ArrowUp: 38 }[key] ?? key.toUpperCase().charCodeAt(0) };
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...params, ...(key.length === 1 ? { text: key } : key === 'Enter' ? { text: '\r' } : {}) }, sessionId);
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...params }, sessionId);
  };
  const session = async (url) => {
    const { targetId } = await findTarget((t) => t.url === url);
    return (await cdp('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  };
  const order = async () => (await model()).categories.map((c) => c.title);

  await check('categories can be reordered, with Inbox always first', async () => {
    const research = (await model()).categories.find((c) => c.title === 'Research').id;
    await send('reorderCategory', { id: research, beforeId: null });
    assert.deepEqual(await order(), ['Inbox', 'Crimson', 'Blue', 'Research']);
    await send('reorderCategory', { id: red, beforeId: research });
    assert.deepEqual(await order(), ['Inbox', 'Blue', 'Crimson', 'Research']);
    await send('reorderCategory', { id: red, beforeId: blue });
    assert.deepEqual(await order(), ['Inbox', 'Crimson', 'Blue', 'Research']);
    const ui = await attach((await findTarget((t) => t.url === `${base}/manager.html`)).targetId);
    const nudge = (title, key) => ui((title, key) => {
      const b = [...document.querySelectorAll('nav button')].find((b) => b.textContent.startsWith(title));
      b.focus();
      b.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true }));
    }, title, key);
    await sleep(300);
    await nudge('Crimson', 'ArrowDown');
    await until(async () => (await order())[1] === 'Blue', 'nudge down');
    await sleep(300);
    await nudge('Crimson', 'ArrowUp');
    await until(async () => (await order())[1] === 'Crimson', 'nudge up');
  });

  const promptUrl = `${base}/organize.html?just-saved`;
  await check('saving a window prompts to organize: whole group, undo, tab by tab, find or create', async () => {
    await page(() => chrome.storage.local.set({ promptOnClose: true }));
    const w = await open(['/o1', '/o2', '/o3', '/o4']);
    await send('save', { scope: 'window', windowId: w });
    const s = await session(promptUrl);
    const ui = await attach((await findTarget((t) => t.url === promptUrl)).targetId);
    await until(() => ui(() => document.querySelectorAll('#unit li').length === 4), 'organizer');
    const cats = () => Promise.all(['/o1', '/o2', '/o3', '/o4'].map(async (p) => (await saved(p))[0]?.category));
    const catsAre = (...want) => until(async () => (await cats()).join() === want.join(), want.join());

    await press(s, '1');
    await catsAre('Crimson', 'Crimson', 'Crimson', 'Crimson');
    assert((await saved('/o1'))[0].groupId);
    await press(s, 'u');
    await catsAre('Inbox', 'Inbox', 'Inbox', 'Inbox');

    // Typed quickly, with no waiting between keys.
    for (const k of ['t', '1', 's', '2']) await press(s, k);
    await catsAre('Crimson', 'Inbox', 'Blue', 'Inbox');
    assert.equal((await saved('/o1'))[0].groupId, null);
    if (process.env.SHOTS) { await sleep(300); await shoot(promptUrl, 'prompt.png'); }
    for (const k of ['u', 'u', 'u']) await press(s, k);
    await catsAre('Inbox', 'Inbox', 'Inbox', 'Inbox');
    const inGroup = (await model()).items.filter((i) => /\/o\d$/.test(i.url));
    assert.equal(new Set(inGroup.map((i) => i.groupId)).size, 1);
    assert.deepEqual(paths(inGroup), ['/o1', '/o2', '/o3', '/o4']);

    // Every tab filed one by one, then undone: the emptied group comes back.
    await until(() => ui(() => document.querySelector('[aria-current]')?.textContent.startsWith('Page /o1')), 'cursor');
    for (const k of ['1', '1', '1', '2']) await press(s, k);
    await catsAre('Crimson', 'Crimson', 'Crimson', 'Blue');
    assert((await Promise.all(['/o1', '/o4'].map(saved))).every(([i]) => i.groupId === null));
    for (const k of ['u', 'u', 'u', 'u']) await press(s, k);
    await catsAre('Inbox', 'Inbox', 'Inbox', 'Inbox');
    assert.equal(new Set(await Promise.all(['/o1', '/o2', '/o3', '/o4'].map(async (p) => (await saved(p))[0].groupId))).size, 1);

    await press(s, 'Escape');
    await until(() => ui(() => !document.querySelector('[aria-current]')), 'whole group view');
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: '/', code: 'Slash', text: '/', windowsVirtualKeyCode: 191 }, s);
    await cdp('Input.insertText', { text: 'Recipes' }, s);
    await press(s, 'Enter');
    await catsAre('Recipes', 'Recipes', 'Recipes', 'Recipes');
    await press(s, 'Escape').catch(() => {});
    await until(async () => !(await cdp('Target.getTargets')).targetInfos.some((t) => t.url === promptUrl), 'prompt to close');
  });

  await check('Esc leaves the window in the Inbox; categorized windows and the off switch skip the prompt', async () => {
    const prompts = async () => (await cdp('Target.getTargets')).targetInfos.filter((t) => t.url === promptUrl).length;
    await send('save', { scope: 'window', windowId: await open(['/p1', '/p2']) });
    const s = await session(promptUrl);
    const ui = await attach((await findTarget((t) => t.url === promptUrl)).targetId);
    await until(() => ui(() => document.querySelectorAll('#unit li').length === 2), 'organizer');
    await press(s, 'Escape').catch(() => {});
    await until(async () => !(await prompts()), 'prompt to close');
    assert.equal((await saved('/p1'))[0].category, 'Inbox');
    const w = await open(['/p3']);
    await send('assignWindow', { windowId: w, categoryId: red });
    await send('save', { scope: 'window', windowId: w });
    await page(() => chrome.storage.local.set({ promptOnClose: false }));
    await send('save', { scope: 'window', windowId: await open(['/p4']) });
    await sleep(500);
    assert.equal(await prompts(), 0);
  });

  await check('organizing the whole Inbox reuses the manager tab and empties it', async () => {
    await send('openOrganizer');
    const url = `${base}/organize.html`;
    const s = await session(url);
    const ui = await attach((await findTarget((t) => t.url === url)).targetId);
    await until(() => ui(() => document.querySelector('#categories button')), 'organizer');
    assert(!(await tabs()).some((t) => t.url === `${base}/manager.html`));
    const inbox = async () => (await model()).items.filter((i) => !i.archived && i.category === 'Inbox').length;
    assert(await inbox() > 0);
    for (let i = 0; i < 20 && await inbox(); i++) { await press(s, '2'); await sleep(150); }
    assert.equal(await inbox(), 0);
    await press(s, 'Escape');
    await findTarget((t) => t.url === `${base}/manager.html`);
  });

  await check('categories and locks come back after a browser restart', async () => {
    const w = await open(['/r1', '/r2']);
    await send('assignWindow', { windowId: w, categoryId: blue });
    await send('lockWindow', { windowId: w, categoryId: blue });
    await send('assignTab', { tabId: (await tabAt('/r2')).id, categoryId: red });
    const exited = new Promise((r) => browser.once('exit', r));
    await Promise.race([cdp('Browser.close').catch(() => {}), exited]);
    await exited;
    launch();
    const again = await cdp('Extensions.loadUnpacked', { path: extPath });
    assert.equal(again.id, ext);
    await startDriver();
    // Stand in for session restore, which headless mode does not do.
    if (!(await tabAt('/r1'))) await open(['/r1', '/r2']);
    const r1 = await tabAt('/r1');
    const r2 = await tabAt('/r2');
    assert.notEqual(r1.windowId, w);
    await until(async () => (await catOf(r1.id)) === blue && (await catOf(r2.id)) === red, 'categories to return');
    const fresh = await newTab(r1.windowId, '/r3');
    await until(async () => (await catOf(fresh)) === blue, 'lock to return');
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
