// Categories for tabs that are still open, and windows locked to a category.
//
//   open.tabs[tabId]     = { cat, url, windowId, auto?, closedAt? }
//   open.locks[windowId] = { cat, since, closedAt? }
//
// Tab and window IDs change when the browser restarts, so entries also record
// URLs and are matched back up as the previous session's tabs reappear.
// Only the service worker writes here, one call at a time.

const MATCH_FOR = 60_000; // how long after startup to keep matching
const QUIT_SPAN = 30_000; // windows closed this close together count as one quit

export async function readOpen() {
  return (await chrome.storage.local.get('open')).open ?? { tabs: {}, locks: {} };
}
const write = (open) => chrome.storage.local.set({ open });
const urlOf = (tab) => tab.url || tab.pendingUrl || '';

async function load() {
  const open = await readOpen();
  const { openReady } = await chrome.storage.session.get('openReady');
  if (!openReady) {
    await chrome.storage.session.set({ openReady: true });
    await startSession(open);
    await write(open);
  }
  return open;
}

// First use since a browser restart or an extension reload. IDs that are still
// live (a reload) stay as they are; the rest wait to be matched by URL.
async function startSession(open) {
  const liveTabs = new Set((await chrome.tabs.query({})).map((t) => String(t.id)));
  const liveWindows = new Set((await chrome.windows.getAll()).map((w) => String(w.id)));
  const all = [...Object.values(open.tabs), ...Object.values(open.locks)];
  const quitAt = Math.max(0, ...all.map((e) => e.closedAt ?? 0));
  const stillOpenAtQuit = (e) => !e.closedAt || e.closedAt > quitAt - QUIT_SPAN;

  const previous = { until: Date.now() + MATCH_FOR, tabs: [], locks: {} };
  for (const [id, entry] of Object.entries(open.tabs)) {
    if (liveTabs.has(id)) continue;
    delete open.tabs[id];
    if (stillOpenAtQuit(entry)) previous.tabs.push(entry);
  }
  for (const [id, lock] of Object.entries(open.locks)) {
    if (liveWindows.has(id)) continue;
    delete open.locks[id];
    if (stillOpenAtQuit(lock)) previous.locks[id] = lock.cat;
  }
  if (previous.tabs.length) open.previous = previous;
  else delete open.previous;
}

// Returns the IDs of tabs that got their category back.
async function matchPrevious(open) {
  const { previous } = open;
  if (!previous) return [];
  if (Date.now() > previous.until || !previous.tabs.length) {
    delete open.previous;
    return [];
  }
  const matched = [];
  const tabs = (await chrome.tabs.query({})).filter((t) => !t.incognito);
  previous.tabs = previous.tabs.filter((old) => {
    const tab = tabs.find((t) => urlOf(t) === old.url && (!open.tabs[t.id] || open.tabs[t.id].auto));
    if (!tab) return true;
    open.tabs[tab.id] = { cat: old.cat, url: old.url, windowId: tab.windowId };
    const lock = previous.locks[old.windowId];
    if (lock) {
      open.locks[tab.windowId] ??= { cat: lock, since: Date.now() };
      delete previous.locks[old.windowId];
    }
    matched.push(tab.id);
    return false;
  });
  return matched;
}

function purge(open) {
  const cutoff = Date.now() - QUIT_SPAN;
  for (const map of [open.tabs, open.locks]) {
    for (const [id, e] of Object.entries(map)) if (e.closedAt && e.closedAt < cutoff) delete map[id];
  }
}

// --- Assigning ------------------------------------------------------------

export async function assignTabs(tabIds, cat) {
  const open = await load();
  purge(open);
  for (const id of tabIds) {
    const tab = await chrome.tabs.get(id).catch(() => null);
    if (!tab || tab.incognito) continue;
    if (cat) open.tabs[id] = { cat, url: urlOf(tab), windowId: tab.windowId };
    else delete open.tabs[id];
  }
  await write(open);
}

// Sets every tab in the window. A lock follows the new category.
export async function assignWindow(windowId, cat) {
  const tabs = await chrome.tabs.query({ windowId });
  await assignTabs(tabs.map((t) => t.id), cat);
  if ((await readOpen()).locks[windowId]) await lockWindow(windowId, cat);
  return tabs.map((t) => t.id);
}

export async function lockWindow(windowId, cat) {
  const open = await load();
  if (cat) open.locks[windowId] = { cat, since: Date.now() };
  else delete open.locks[windowId];
  await write(open);
}

// --- Browser events: each returns the tab IDs whose category changed ------

export async function sessionStarted() {
  const open = await load();
  const matched = await matchPrevious(open);
  await write(open);
  return matched;
}

// A tab was created in, or dragged into, a window at the given time. Events wait
// in a queue, so a lock must ignore tabs that arrived before it was set.
export async function tabArrived(tabId, windowId, at) {
  const open = await load();
  const changed = await matchPrevious(open);
  const entry = open.tabs[tabId];
  const lock = open.locks[windowId];
  if (entry) {
    entry.windowId = windowId;
  } else if (lock && lock.since <= at) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && !tab.incognito) {
      open.tabs[tabId] = { cat: lock.cat, url: urlOf(tab), windowId, auto: true };
      changed.push(tabId);
    }
  }
  if (entry || changed.length) await write(open);
  return changed;
}

export async function tabNavigated(tabId, url) {
  const open = await load();
  const changed = await matchPrevious(open);
  const entry = open.tabs[tabId];
  if (entry) entry.url = url;
  if (entry || changed.length) await write(open);
  return changed;
}

export async function tabClosed(tabId, isWindowClosing) {
  const open = await load();
  if (!open.tabs[tabId]) return;
  // A closing window may be the browser quitting, so keep its entries for now.
  if (isWindowClosing) open.tabs[tabId].closedAt = Date.now();
  else delete open.tabs[tabId];
  await write(open);
}

export async function windowClosed(windowId) {
  const open = await load();
  if (!open.locks[windowId]) return;
  open.locks[windowId].closedAt = Date.now();
  await write(open);
}
