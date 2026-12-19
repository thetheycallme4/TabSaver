import * as store from './store.js';

const MANAGER = chrome.runtime.getURL('manager.html');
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
  const savable = tabs.filter(urlOf);
  if (!savable.length) return { saved: 0, closed: 0 };

  const byWindow = [...Map.groupBy(savable, (t) => t.windowId).values()];
  const when = store.stamp();
  const batches = byWindow.map((list, i) => ({
    groupTitle: scope === 'tab' ? null : byWindow.length > 1 ? `${when} · Window ${i + 1}` : when,
    tabs: list.map((t) => ({ title: t.title, url: urlOf(t) })),
  }));

  // Nothing is closed unless every bookmark was written.
  const linkIds = await store.saveBatches(batches, target.categoryId);
  const archived = await store.dropFromArchive(savable.map(urlOf));

  const toReopen = savable.filter((t) => !t.pinned);
  // Pinned tabs stay open. Blank new-tab pages go too, so a saved window really closes.
  const closing = [...toReopen, ...(scope === 'tab' ? [] : tabs.filter(isBlank))].map((t) => t.id);

  await chrome.storage.local.set({
    lastSave: {
      linkIds,
      archived,
      tabs: toReopen.map((t) => ({ url: urlOf(t), windowId: t.windowId, index: t.index })),
    },
  });

  // Closing the last window quits the browser on some platforms, so keep the manager open.
  const open = await chrome.tabs.query({ windowType: 'normal' });
  const survivors = open.some((t) => !t.incognito && !closing.includes(t.id));
  if (scope === 'all' || !survivors) await openManager();

  await Promise.all(closing.map((id) => chrome.tabs.remove(id).catch(() => {})));
  return { saved: savable.length, closed: toReopen.length };
}

async function undo() {
  const { lastSave } = await chrome.storage.local.get('lastSave');
  if (!lastSave) return { reopened: 0 };
  await chrome.storage.local.remove('lastSave');

  let reopened = 0;
  for (const [windowId, tabs] of Map.groupBy(lastSave.tabs, (t) => t.windowId)) {
    const exists = await chrome.windows.get(windowId).then(() => true, () => false);
    const { opened } = await openUrls(tabs, exists ? windowId : null);
    reopened += opened.length;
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
async function openUrls(entries, windowId, active = false) {
  const opened = [];
  for (const entry of entries) {
    try {
      if (windowId == null) {
        windowId = (await chrome.windows.create({ url: entry.url, focused: true })).id;
      } else {
        const { tabs } = await chrome.windows.get(windowId, { populate: true });
        const index = entry.index == null ? undefined : Math.min(entry.index, tabs.length);
        await chrome.tabs.create({ windowId, url: entry.url, index, active });
      }
      opened.push(entry);
    } catch (err) {
      console.warn('Could not open', entry.url, err);
    }
  }
  return { opened };
}

async function restore({ ids, windowId, newWindow }) {
  const wanted = new Set(ids);
  const items = (await store.readModel()).items.filter((i) => wanted.has(i.id));
  const { opened } = await openUrls(items, newWindow ? null : windowId, items.length === 1);
  await store.archive(opened.filter((i) => !i.archived).map((i) => i.id));
  return { opened: opened.length, failed: items.length - opened.length };
}

async function openManager() {
  const tab = (await chrome.tabs.query({})).find((t) => t.url?.startsWith(MANAGER));
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: MANAGER });
  }
}

// --- Dispatch -------------------------------------------------------------

const actions = {
  save: ({ scope, ...target }) => save(scope, target),
  undo,
  restore,
  openManager,
  archive: ({ ids }) => store.archive(ids),
  unarchive: ({ ids }) => store.unarchive(ids),
  move: ({ ids, categoryId }) => store.moveToCategory(ids, categoryId),
  remove: ({ ids }) => store.removeLinks(ids),
  rename: ({ id, title }) => store.rename(id, title),
  createCategory: ({ name }) => store.createCategory(name),
  renameCategory: ({ id, name }) => store.renameCategory(id, name),
  deleteCategory: ({ id }) => store.deleteCategory(id),
};

// One at a time, so rapid shortcuts can't interleave bookmark writes.
let queue = Promise.resolve();
function run(action, args = {}) {
  const result = queue.then(() => actions[action](args));
  queue = result.catch(() => {});
  return result;
}

async function badge(text, color, title = 'Tab Saver') {
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title });
  if (color !== '#b3261e') setTimeout(() => chrome.action.setBadgeText({ text: '' }), 2000);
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
  else saveWithBadge({ scope: SCOPES[id], tabId: tab?.id, windowId: tab?.windowId }).catch(console.error);
}

chrome.commands.onCommand.addListener(trigger);
chrome.contextMenus.onClicked.addListener((info, tab) => trigger(info.menuItemId, tab));

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  for (const [id, title] of [
    ['save-tab', 'Save and close this tab'],
    ['save-window', 'Save and close this window'],
    ['save-all', 'Save and close everything'],
    ['open-manager', 'Open manager'],
  ]) chrome.contextMenus.create({ id, title, contexts: ['page'] });
  await store.ensureLayout();
});
