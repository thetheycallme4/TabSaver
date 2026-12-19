// Sort Inbox tabs from the keyboard, one window group or single tab at a time.
// Opened as a tab it covers the whole Inbox. Opened with ?just-saved it is the
// prompt shown after closing a window and covers only the tabs just saved.
import { $, send, el, plural, faviconOf } from './ui.js';
import { readModel, INBOX, COLORS } from './store.js';

const prompt = location.search === '?just-saved';

let scope = null;      // IDs to show in prompt mode, or null for the whole Inbox
let categories = [];
let units = [];        // [{ key, title, group, items }], a group or a single tab
let byTab = false;     // sorting the current group one tab at a time
let cursor = null;     // highlighted tab in that mode
let focus = null;      // unit to show first, such as after an undo
const skipped = new Set();
const history = [];    // undo steps, newest last

// --- State ----------------------------------------------------------------

async function load() {
  if (prompt) scope = new Set((await chrome.storage.session.get('toOrganize')).toOrganize ?? []);
  const model = await readModel();
  categories = model.categories.filter((c) => c.title !== INBOX);
  const inbox = model.items.filter((i) => !i.archived && i.category === INBOX && (!scope || scope.has(i.id)));
  units = [...Map.groupBy(inbox, (i) => i.groupId ?? i.id)].map(([key, items]) => ({
    key,
    items,
    title: items[0].groupTitle ?? items[0].title,
    group: items[0].groupId ? { id: items[0].groupId, title: items[0].groupTitle } : null,
  })).sort((a, b) => b.items[0].date - a.items[0].date);
}

const waiting = () => units.filter((u) => !skipped.has(u.key));
const current = () => waiting().find((u) => u.key === focus) ?? waiting()[0];

// The tab being sorted, or null when the whole unit is.
function currentTab(unit) {
  if (!byTab || !unit?.group) return null;
  return unit.items.find((i) => i.id === cursor) ?? unit.items.find((i) => !skipped.has(i.id)) ?? null;
}

// --- Actions --------------------------------------------------------------

async function file(action, describe) {
  const unit = current();
  if (!unit) return;
  const tab = currentTab(unit);
  const items = tab ? [tab] : unit.items;
  const step = { entries: [], group: unit.group, byTab, label: tab?.title ?? unit.title };
  for (const { id } of items) step.entries.push({ id, index: (await chrome.bookmarks.get(id))[0].index });
  await action(items.map((i) => i.id), !!tab);
  history.push(step);
  advance(unit, tab);
  say(`${describe}: ${step.label}`);
}

const assign = (category) =>
  file((ids, split) => send('move', { ids, categoryId: category.id, split }), category.title);
const archive = () => file((ids) => send('archive', { ids }), 'Archived');

// Stay on this group while it has tabs left to sort, then go to the next unit.
function advance(unit, tab) {
  focus = null;
  const rest = tab ? unit.items.filter((i) => i.id !== tab.id) : [];
  const next = rest.slice(unit.items.indexOf(tab)).concat(rest).find((i) => !skipped.has(i.id));
  cursor = next?.id ?? null;
  if (next) {
    focus = unit.key;
  } else {
    byTab = false;
    if (rest.length) skipped.add(unit.key); // only skipped tabs remain
  }
}

function skip() {
  const unit = current();
  if (!unit) return;
  const tab = currentTab(unit);
  const before = new Set(skipped);
  skipped.add(tab?.id ?? unit.key);
  history.push({ skipped: before, focus: unit.key, cursor: tab?.id ?? null, byTab, label: tab?.title ?? unit.title });
  advance(unit, tab);
  say(`Left in Inbox: ${tab?.title ?? unit.title}`);
}

async function undo() {
  const step = history.at(-1);
  if (!step) return say('Nothing to undo.');
  byTab = step.byTab;
  if (step.skipped) {
    skipped.clear();
    for (const key of step.skipped) skipped.add(key);
    ({ focus, cursor } = step);
  } else {
    const groupId = await send('putBack', { entries: step.entries, group: step.group });
    focus = groupId ?? step.entries[0].id;
    cursor = step.byTab ? step.entries[0].id : null;
    skipped.delete(step.group?.id);
    skipped.delete(focus);
  }
  history.pop();
  say(`Undone: ${step.label}`);
}

function toggleTabs() {
  const unit = current();
  if (!unit?.group) return;
  byTab = !byTab;
  focus = unit.key;
  cursor = null;
}

function moveCursor(step) {
  const unit = current();
  if (!unit?.group) return;
  const at = unit.items.indexOf(currentTab(unit));
  byTab = true;
  focus = unit.key;
  cursor = unit.items[Math.max(0, Math.min(unit.items.length - 1, at + step))].id;
}

async function leave() {
  if (!prompt) {
    location.href = 'manager.html';
    return;
  }
  await chrome.storage.session.remove('toOrganize');
  await chrome.tabs.remove((await chrome.tabs.getCurrent()).id);
}

const back = () => (byTab && current() ? toggleTabs() : leave());

// --- Finding or creating a category ---------------------------------------

function findCategory() {
  const text = $('#find').value.trim().toLowerCase();
  if (!text) return null;
  return categories.find((c) => c.title.toLowerCase() === text)
    ?? categories.find((c) => c.title.toLowerCase().startsWith(text))
    ?? categories.find((c) => c.title.toLowerCase().includes(text))
    ?? null;
}

function showMatch() {
  const text = $('#find').value.trim();
  const found = findCategory();
  $('#match').textContent = found ? `Enter: ${found.title}`
    : text ? `Enter: create "${text}"` : 'Type a name, then press Enter. Esc cancels.';
}

function openFinder() {
  if (!current()) return;
  $('#finder').hidden = false;
  $('#find').value = '';
  showMatch();
  $('#find').focus();
}

function closeFinder() {
  $('#finder').hidden = true;
  $('#find').blur();
}

$('#find').oninput = showMatch;
$('#find').onkeydown = (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') closeFinder();
};
$('#finder').onsubmit = (e) => {
  e.preventDefault();
  const name = $('#find').value.trim();
  if (!name) return;
  const found = findCategory();
  closeFinder();
  enqueue(async () => assign(found ?? { id: await send('createCategory', { name }), title: name }));
};

// --- Rendering ------------------------------------------------------------

const say = (text) => ($('#status').textContent = text);
const key = (text) => el('kbd', { className: 'key', textContent: text });

function button(label, keyName, task) {
  return el('button', { className: 'plain', onclick: () => enqueue(task) }, key(keyName), ` ${label}`);
}

function render() {
  const unit = current();
  const tab = currentTab(unit);
  const left = waiting();
  $('#heading').textContent = prompt ? 'Window saved. Organize it now?' : 'Organize Inbox';
  $('#left').textContent = `${plural(left.reduce((n, u) => n + u.items.length, 0), 'tab')} left`;

  if (!unit) {
    const kept = units.reduce((n, u) => n + u.items.length, 0);
    $('#heading').textContent = 'Done';
    $('#unit').replaceChildren(el('p', {
      textContent: kept ? `${plural(kept, 'tab')} left in the Inbox for later.` : 'Nothing left to organize.',
    }));
  } else if (!unit.group) {
    $('#unit').replaceChildren(el('h2', { textContent: unit.title }), el('p', { textContent: unit.items[0].url }));
  } else {
    $('#unit').replaceChildren(
      el('h2', { textContent: unit.title }),
      el('p', { textContent: tab ? 'Sorting one tab at a time' : `Sorting the whole group of ${plural(unit.items.length, 'tab')}` }),
      el('ol', {}, ...unit.items.map((i) => {
        const li = el('li', { className: skipped.has(i.id) ? 'skipped' : '', title: i.url },
          el('img', { src: faviconOf(i.url), alt: '' }),
          el('span', { textContent: i.title }), el('small', { textContent: i.site }));
        if (i === tab) li.setAttribute('aria-current', 'true');
        li.onclick = () => enqueue(() => { byTab = true; focus = unit.key; cursor = i.id; });
        return li;
      })),
    );
    $('#unit [aria-current]')?.scrollIntoView({ block: 'nearest' });
  }

  $('#categories').replaceChildren(...(unit ? categories : []).map((c, i) => {
    const node = el('button', { onclick: () => enqueue(() => assign(c)) }, i < 9 ? key(i + 1) : null, c.title);
    node.style.setProperty('--c', COLORS[c.color]);
    return node;
  }));
  $('#actions').replaceChildren(...[
    unit && button('Find or create category', '/', openFinder),
    unit?.group && button(tab ? 'Whole group' : 'Tab by tab', 'T', toggleTabs),
    unit && button('Skip', 'S', skip),
    unit && button('Archive', 'A', archive),
    history.length && button('Undo', 'U', undo),
    button(tab ? 'Back to group' : !unit ? 'Close' : prompt ? 'Not now' : 'Exit', 'Esc', back),
  ].filter(Boolean));
}

// --- Input ----------------------------------------------------------------

// Run in order, so fast typing is never dropped or applied to the wrong tab.
let queue = Promise.resolve();
function enqueue(task) {
  queue = queue.then(async () => {
    await task?.();
    await load();
    render();
  }).catch((err) => say(err.message));
  return queue;
}

const keys = {
  t: toggleTabs, s: skip, ArrowRight: skip, a: archive, u: undo, Escape: back,
  ArrowDown: () => moveCursor(1), ArrowUp: () => moveCursor(-1),
  Enter: () => (current() ? toggleTabs() : leave()),
};

document.onkeydown = (e) => {
  const undoChord = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z';
  if (!undoChord && (e.metaKey || e.ctrlKey || e.altKey)) return;
  if (e.target.closest?.('button') && (e.key === 'Enter' || e.key === ' ')) return;
  const digit = e.code.match(/^(?:Digit|Numpad)([1-9])$/)?.[1];
  const name = e.key.length === 1 ? e.key.toLowerCase() : e.key;

  if (e.key === '/') {
    e.preventDefault();
    openFinder();
  } else if (undoChord || digit || Object.hasOwn(keys, name)) {
    e.preventDefault();
    // Holding a key must not file a whole Inbox; only the arrows up and down repeat.
    if (e.repeat && name !== 'ArrowDown' && name !== 'ArrowUp') return;
    enqueue(undoChord ? undo : digit ? () => categories[digit - 1] && assign(categories[digit - 1]) : keys[name]);
  }
};

let pending;
function refreshSoon() {
  clearTimeout(pending);
  pending = setTimeout(() => enqueue(), 150);
}
for (const event of ['onCreated', 'onRemoved', 'onChanged', 'onMoved']) chrome.bookmarks[event].addListener(refreshSoon);
chrome.storage.session.onChanged.addListener(refreshSoon);

await enqueue();
// A prompt brought back by session restore has nothing to ask about.
if (prompt && !scope.size) leave();
