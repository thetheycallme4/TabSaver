import * as store from './store.js';
import * as openTabs from './open.js';

const MANAGER = chrome.runtime.getURL('manager.html');
const ORGANIZER = chrome.runtime.getURL('organize.html');
const PROMPT = `${ORGANIZER}?just-saved`;
const SAVABLE = /^(https?|file|ftp):/;
const BLANK = /^(chrome|brave):\/\/(newtab|new-tab-page)\/?$/;

// A tab that is still loading may only have a pendingUrl.
const urlOf = (tab) => [tab.url, tab.pendingUrl].find((u) => u && SAVABLE.test(u));
const isBlank = (tab) => !urlOf(tab) && !tab.pinned && BLANK.test(tab.url || tab.pendingUrl || '');

// --- Saving ---------------------------------------------------------------

async function tabsFor(scope, target) {
  if (scope === 'tab') {
    const tab = target.tabId
      ? await chrome.tabs.get(target.tabId)
      : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    return tab ? [tab] : [];
  }
  if (scope === 'window') {
    const windowId = target.windowId ?? (await chrome.windows.getLastFocused()).id;
    return chrome.tabs.query({ windowId });
  }
  return chrome.tabs.query({ windowType: 'normal' });
}

async function save(scope, target = {}) {
  const tabs = (await tabsFor(scope, target)).filter((t) => !t.incognito);
  const { inboxId } = await store.ensureLayout();
  const { items, categories } = await store.readModel();
  const { tabs: assigned, locks } = await openTabs.readOpen();

  // Pinned tabs stay open, so don't save another copy each time.
  const alreadySaved = new Set(items.filter((i) => !i.archived).map((i) => store.sameForm(i.url)));
  const candidates = tabs.filter(urlOf);
  const savable = candidates.filter((t) => !t.pinned || !alreadySaved.has(store.sameForm(urlOf(t))));
  const skipped = candidates.length - savable.length;
  if (!savable.length) return { saved: 0, closed: 0, skipped };

  // The open tab's own category wins, then the one it had before it was restored.
  const known = new Set(categories.map((c) => c.id));
  const idByTitle = new Map(categories.map((c) => [c.title, c.id]));
  const oldCategory = new Map(items.filter((i) => i.archived).sort((a, b) => a.date - b.date)
    .map((i) => [store.sameForm(i.url), idByTitle.get(i.category)]));
  const categoryOf = (tab) =>
    [assigned[tab.id]?.cat].find((id) => known.has(id)) ?? oldCategory.get(store.sameForm(urlOf(tab))) ?? inboxId;

  // One group per window, split by category when its tabs have different ones.
  const byWindow = [...Map.groupBy(savable, (t) => t.windowId).values()];
  const when = store.stamp();
  const batches = byWindow.flatMap((list, i) => [...Map.groupBy(list, categoryOf)].map(([parentId, members]) => ({
    parentId,
    groupTitle: scope === 'tab' ? null : byWindow.length > 1 ? `${when} · Window ${i + 1}` : when,
    tabs: members.map((t) => ({ title: t.title, url: urlOf(t) })),
  })));

  // Nothing is closed unless every bookmark was written.
  const linkIds = await store.saveBatches(batches);
  const archived = await store.dropFromArchive(savable.map(urlOf));

  const toReopen = savable.filter((t) => !t.pinned);
  // Pinned tabs stay open. Blank new-tab pages go too, so a saved window really closes.
  const closing = [...toReopen, ...(scope === 'tab' ? [] : tabs.filter(isBlank))].map((t) => t.id);

  await chrome.storage.local.set({
    lastSave: {
      linkIds,
      archived,
      tabs: toReopen.map((t) => ({
        url: urlOf(t), windowId: t.windowId, index: t.index, categoryId: assigned[t.id]?.cat,
      })),
      locks: Object.fromEntries(byWindow.map(([t]) => [t.windowId, locks[t.windowId]?.cat])),
    },
  });

  // Closing the last window quits the browser on some platforms, so keep the manager open.
  const open = await chrome.tabs.query({ windowType: 'normal' });
  const survivors = open.some((t) => !t.incognito && !closing.includes(t.id));
  if (scope === 'all' || !survivors) await openManager();

  await Promise.all(closing.map((id) => chrome.tabs.remove(id).catch(() => {})));

  if (scope !== 'tab') {
    let start = 0;
    const unsorted = batches.flatMap(({ parentId, tabs: { length } }) => {
      const ids = linkIds.slice(start, (start += length));
      return parentId === inboxId ? ids : [];
    });
    // The save is already done, so a problem here must not report it as failed.
    await promptToOrganize(unsorted).catch((err) => console.warn(err));
  }
  return { saved: savable.length, closed: toReopen.length, skipped };
}

// Offer to sort what was just saved. Everything is already safe in the Inbox, so
// dismissing the prompt simply leaves it there.
async function promptToOrganize(ids) {
  const { promptOnClose = true } = await chrome.storage.local.get('promptOnClose');
  if (!promptOnClose || !ids.length) return;
  const open = (await chrome.tabs.query({})).find((t) => t.url === PROMPT);
  const { toOrganize = [] } = open ? await chrome.storage.session.get('toOrganize') : {};
  await chrome.storage.session.set({ toOrganize: [...toOrganize, ...ids] });
  if (open) await chrome.windows.update(open.windowId, { focused: true });
  else await chrome.windows.create({ url: PROMPT, type: 'popup', width: 720, height: 640, focused: true });
}

async function undo() {
  const { lastSave } = await chrome.storage.local.get('lastSave');
  if (!lastSave) return { reopened: 0 };
  await chrome.storage.local.remove('lastSave');

  let reopened = 0;
  for (const [windowId, tabs] of Map.groupBy(lastSave.tabs, (t) => t.windowId)) {
    const exists = await chrome.windows.get(windowId).then(() => true, () => false);
    const opened = await openUrls(tabs, exists ? windowId : null);
    reopened += opened.length;
    const lock = lastSave.locks?.[windowId];
    if (lock && !exists && opened.length) await openTabs.lockWindow(opened[0].windowId, lock);
  }
  // If a tab failed to reopen, keep the bookmarks rather than lose it.
  if (reopened === lastSave.tabs.length) {
    await store.removeLinks(lastSave.linkIds);
    await store.putBackInArchive(lastSave.archived);
  }
  return { reopened };
}

// --- Opening --------------------------------------------------------------

// Opens entries in the given window, or in a new one when windowId is null.
// An entry's categoryId is assigned to its new tab. Returns what opened.
async function openUrls(entries, windowId, active = false) {
  const opened = [];
  for (const entry of entries) {
    try {
      if (windowId == null) {
        const created = await chrome.windows.create({ url: entry.url, focused: true });
        windowId = created.id;
        opened.push({ ...entry, tabId: created.tabs[0].id, windowId });
      } else {
        const { tabs } = await chrome.windows.get(windowId, { populate: true });
        const index = entry.index == null ? undefined : Math.min(entry.index, tabs.length);
        const tab = await chrome.tabs.create({ windowId, url: entry.url, index, active });
        opened.push({ ...entry, tabId: tab.id, windowId });
      }
    } catch (err) {
      console.warn('Could not open', entry.url, err);
    }
  }
  for (const [categoryId, list] of Map.groupBy(opened, (o) => o.categoryId)) {
    if (categoryId) await assign(list.map((o) => o.tabId), categoryId);
  }
  return opened;
}

async function restore({ ids, windowId, newWindow }) {
  const wanted = new Set(ids);
  const { items: all, categories } = await store.readModel();
  // Restored tabs stay in their category while open. Inbox just means unsorted.
  const idByTitle = new Map(categories.filter((c) => c.title !== store.INBOX).map((c) => [c.title, c.id]));
  const items = all.filter((i) => wanted.has(i.id)).map((i) => ({ ...i, categoryId: idByTitle.get(i.category) }));
  const opened = await openUrls(items, newWindow ? null : windowId, items.length === 1);
  await store.archive(opened.filter((i) => !i.archived).map((i) => i.id));
  return { opened: opened.length, failed: items.length - opened.length };
}

const openManager = () => openPage(MANAGER);
const openOrganizer = () => openPage(ORGANIZER);

// The manager and the organizer share one tab.
async function openPage(url) {
  const tab = (await chrome.tabs.query({})).find((t) => t.url?.startsWith(MANAGER) || t.url === ORGANIZER);
  if (tab) {
    await chrome.tabs.update(tab.id, tab.url.startsWith(url) ? { active: true } : { active: true, url });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

// --- Categories for open tabs ---------------------------------------------

async function assign(tabIds, categoryId) {
  await openTabs.assignTabs(tabIds, categoryId);
  await paint(tabIds);
}

async function assignWindow(windowId, categoryId) {
  await paint(await openTabs.assignWindow(windowId, categoryId));
}

// Show each tab's category on the toolbar icon.
async function paint(tabIds) {
  if (!tabIds?.length) return;
  const { tabs } = await openTabs.readOpen();
  const { categories } = await store.readModel();
  for (const tabId of tabIds) {
    const category = categories.find((c) => c.id === tabs[tabId]?.cat);
    try {
      if (category) {
        await chrome.action.setBadgeBackgroundColor({ tabId, color: store.COLORS[category.color] });
        await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
      }
      await chrome.action.setBadgeText({ tabId, text: category ? category.title.slice(0, 3) : null });
      await chrome.action.setTitle({ tabId, title: category ? `Tab Saver: ${category.title}` : 'Tab Saver' });
    } catch {
      // The tab closed in the meantime.
    }
  }
}

const paintAll = async () => paint(Object.keys((await openTabs.readOpen()).tabs).map(Number));

// --- Dispatch -------------------------------------------------------------

const actions = {
  save: ({ scope, ...target }) => save(scope, target),
  undo,
  restore,
  openManager,
  openOrganizer,
  archive: ({ ids }) => store.archive(ids),
  unarchive: ({ ids }) => store.unarchive(ids),
  move: ({ ids, categoryId, ...options }) => store.moveToCategory(ids, categoryId, options),
  putBack: ({ entries, group }) => store.putBack(entries, group),
  reorderCategory: ({ id, beforeId }) => store.reorderCategory(id, beforeId),
  assignTab: ({ tabId, categoryId }) => assign([tabId], categoryId),
  assignWindow: ({ windowId, categoryId }) => assignWindow(windowId, categoryId),
  lockWindow: ({ windowId, categoryId }) => openTabs.lockWindow(windowId, categoryId),
  remove: ({ ids }) => store.removeLinks(ids),
  rename: ({ id, title }) => store.rename(id, title),
  createCategory: ({ name }) => store.createCategory(name),
  renameCategory: ({ id, name }) => store.renameCategory(id, name).then(paintAll),
  deleteCategory: ({ id }) => store.deleteCategory(id).then(paintAll),
  setColor: ({ id, color }) => store.setColor(id, color).then(paintAll),
};

// One at a time, so rapid shortcuts can't interleave bookmark writes.
let queue = Promise.resolve();
function enqueue(task) {
  const result = queue.then(task);
  queue = result.catch((err) => console.warn(err));
  return result;
}
const run = (action, args = {}) => enqueue(() => actions[action](args));

async function badge(text, color, title = 'Tab Saver') {
  // Category badges are per tab and would hide a global one, so cover visible tabs too.
  const visible = (await chrome.tabs.query({ active: true })).map((t) => t.id);
  for (const tabId of [undefined, ...visible]) {
    await Promise.all([
      chrome.action.setBadgeBackgroundColor({ tabId, color }),
      chrome.action.setBadgeText({ tabId, text }),
      chrome.action.setTitle({ tabId, title }),
    ]).catch(() => {});
  }
  if (color === '#b3261e') return;
  setTimeout(async () => {
    await chrome.action.setBadgeText({ text: '' });
    await paint(visible);
  }, 2000);
}

async function saveWithBadge(args) {
  try {
    const result = await run('save', args);
    await badge(result.saved ? `+${result.saved}` : '–', result.saved ? '#2e7d4f' : '#777777');
    return result;
  } catch (err) {
    await badge('!', '#b3261e', `Tab Saver: save failed, nothing was closed. ${err.message}`);
    throw err;
  }
}

chrome.runtime.onMessage.addListener(({ action, args }, _sender, respond) => {
  if (!Object.hasOwn(actions, action)) return;
  (action === 'save' ? saveWithBadge(args) : run(action, args)).then(
    (result) => respond({ result }),
    (err) => respond({ error: err.message }),
  );
  return true;
});

const SCOPES = { 'save-tab': 'tab', 'save-window': 'window', 'save-all': 'all' };

function trigger(id, tab) {
  if (id === 'open-manager') run('openManager');
  else if (id === 'organize') run('openOrganizer');
  else saveWithBadge({ scope: SCOPES[id], tabId: tab?.id, windowId: tab?.windowId }).catch(console.error);
}

chrome.commands.onCommand.addListener(trigger);
chrome.contextMenus.onClicked.addListener((info, tab) => trigger(info.menuItemId, tab));

const arrived = (tabId, windowId, at = Date.now()) => track(() => openTabs.tabArrived(tabId, windowId, at));
const track = (task) => enqueue(async () => paint(await task())).catch(() => {});
chrome.runtime.onStartup.addListener(() => track(openTabs.sessionStarted));
chrome.tabs.onCreated.addListener((tab) => arrived(tab.id, tab.windowId));
chrome.tabs.onAttached.addListener((id, { newWindowId }) => arrived(id, newWindowId));
chrome.tabs.onRemoved.addListener((id, info) => track(() => openTabs.tabClosed(id, info.isWindowClosing)));
chrome.windows.onRemoved.addListener((id) => track(() => openTabs.windowClosed(id)));
chrome.tabs.onUpdated.addListener((id, { url, status }) => {
  if (url) track(() => openTabs.tabNavigated(id, url));
  // Navigating clears a tab's badge, so put it back.
  if (status === 'complete') track(() => [id]);
});

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  for (const [id, title] of [
    ['save-tab', 'Save and close this tab'],
    ['save-window', 'Save and close this window'],
    ['save-all', 'Save and close everything'],
    ['open-manager', 'Open manager'],
  ]) chrome.contextMenus.create({ id, title, contexts: ['page'] });
  await enqueue(store.ensureLayout);
  await track(openTabs.sessionStarted);
  await enqueue(paintAll);
});
