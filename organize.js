// Sort Inbox tabs from the keyboard, one window group or single tab at a time.
// Opened as a tab it covers the whole Inbox. Opened with ?just-saved it is the
// prompt shown after closing a window and covers only the tabs just saved.
import { $, send, el, plural, faviconOf } from './ui.js';
import { readModel, INBOX, COLORS } from './store.js';

const prompt = location.search === '?just-saved';

let scope = null;      // IDs to show in prompt mode, or null for the whole Inbox
let categories = [];
let units = [];        // [{ key, title, group, items }], a group or a single tab
const startByTab = prompt; // a window just saved starts tab by tab, the Inbox by group
let byTab = startByTab; // sorting the current group one tab at a time
let cursor = null;     // highlighted tab in that mode
let focus = null;      // unit to show first, such as after an undo
let mode = 'type';     // or 'navigate'
let pick = null;       // highlighted category ID in navigate mode
let typedAt = null;    // highlighted position in type mode, once an arrow key is used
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
    byTab = startByTab;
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

// --- Choosing a category --------------------------------------------------

// Two ways to choose, swapped with Tab. "type", the default, filters by name and
// uses the arrow keys; "navigate" moves a highlight with hjkl.
// Choosing happens right away; only filing waits in the queue.

function setMode(next) {
  mode = next;
  typedAt = null;
  $('#find').value = '';
  render();
}

// Matches for the typed text, best first, then the option to create it.
function typedOptions() {
  const name = $('#find').value.trim();
  const text = name.toLowerCase();
  if (!text) return categories;
  const rank = (c) => {
    const title = c.title.toLowerCase();
    if (title === text) return 0;
    if (title.startsWith(text)) return 1;
    if (title.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(text))) return 2;
    return title.includes(text) ? 3 : 4;
  };
  const found = categories.filter((c) => rank(c) < 4).sort((a, b) => rank(a) - rank(b));
  return found.some((c) => rank(c) === 0) ? found : [...found, { id: null, title: name }];
}

// With nothing typed, nothing is highlighted until an arrow key is used, so a
// stray second Enter can't file the next tab.
function highlighted() {
  if (mode === 'navigate') return categories.find((c) => c.id === pick) ?? categories[0];
  const options = typedOptions();
  return options[typedAt ?? ($('#find').value.trim() ? 0 : -1)];
}

function moveTyped(step) {
  const last = typedOptions().length - 1;
  const from = typedAt ?? ($('#find').value.trim() ? 0 : -1);
  typedAt = Math.max(0, Math.min(last, from + step));
  render();
}

function movePick(key) {
  const at = categories.indexOf(highlighted());
  if (at < 0) return;
  const columns = getComputedStyle($('#categories')).gridTemplateColumns.split(' ').length;
  const last = categories.length - 1;
  const onLastRow = Math.floor(at / columns) === Math.floor(last / columns);
  const to = {
    h: Math.max(0, at - 1),
    l: Math.min(last, at + 1),
    k: at >= columns ? at - columns : at,
    j: onLastRow ? at : Math.min(last, at + columns),
  }[key];
  pick = categories[to].id;
  render();
}

function choose(category) {
  if (!category) return;
  $('#find').value = '';
  typedAt = null;
  enqueue(async () => {
    if (!current()) return;
    const id = category.id ?? (await send('createCategory', { name: category.title }));
    await assign({ ...category, id });
  });
}

$('#find').oninput = () => {
  typedAt = null;
  render();
};
$('#navigate').onclick = () => setMode('navigate');
$('#type').onclick = () => setMode('type');

// --- Rendering ------------------------------------------------------------

const say = (text) => ($('#status').textContent = text);
// 1 to 9, then 0, for the first ten categories.
const digitFor = (category) => {
  const at = categories.indexOf(category);
  return at >= 0 && at < 10 ? String((at + 1) % 10) : null;
};
const byDigit = (digit) => categories[(Number(digit) + 9) % 10];

const key = (text) => el('kbd', { className: 'key', textContent: text });

function button(label, keyName, task) {
  return el('button', { className: 'plain', onclick: () => enqueue(task) }, key(keyName), ` ${label}`);
}

function scopeButton(label, on) {
  return el('button', {
    tabIndex: -1, textContent: label, ariaPressed: String(on), onclick: () => { if (!on) enqueue(toggleTabs); },
  });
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
      el('div', { className: 'switch', role: 'group', ariaLabel: 'What to assign' },
        scopeButton('One tab at a time', !!tab), scopeButton('Whole window', !tab), key('←')),
      el('h2', { textContent: unit.title }),
      el('p', { id: 'target' }, 'Next category applies to ', el('strong', {
        textContent: tab ? `this tab: ${tab.title}` : unit.items.length === 1 ? 'the whole window (1 tab)' : `all ${unit.items.length} tabs`,
      })),
      el('ol', { className: tab ? '' : 'whole' }, ...unit.items.map((i) => {
        const li = el('li', { className: tab && skipped.has(i.id) ? 'skipped' : '', title: i.url },
          el('img', { src: faviconOf(i.url), alt: '' }),
          el('span', { textContent: i.title }), el('small', { textContent: i.site }));
        if (i === tab) li.setAttribute('aria-current', 'true');
        li.onclick = () => enqueue(() => { byTab = true; focus = unit.key; cursor = i.id; });
        return li;
      })),
    );
    $('#unit [aria-current]')?.scrollIntoView({ block: 'nearest' });
  }

  const typing = mode === 'type';
  const chosen = unit && highlighted();
  $('#chooser').hidden = !unit;
  $('#navigate').ariaPressed = String(!typing);
  $('#type').ariaPressed = String(typing);
  $('#find').hidden = !typing;
  $('#categories').className = typing ? 'list' : 'grid';
  $('#categories').replaceChildren(...(typing ? typedOptions() : categories).map((c) => {
    const digit = digitFor(c);
    // Numbers work while typing only until there is some text.
    const node = el('button', { tabIndex: -1, onclick: () => choose(c) },
      digit && !(typing && $('#find').value) ? key(digit) : null, c.id ? c.title : `+ Create "${c.title}"`);
    node.style.setProperty('--c', COLORS[c.color] ?? 'var(--line)');
    if (c.id === chosen?.id && chosen) node.setAttribute('aria-current', 'true');
    return node;
  }));
  if (!typing && !categories.length) {
    $('#categories').append(el('p', { textContent: 'No categories yet. Press I and type a name to create one.' }));
  }
  $('#categories [aria-current]')?.scrollIntoView({ block: 'nearest' });

  $('#actions').replaceChildren(...[
    unit && button('Assign', typing ? '↑ ↓ Enter' : 'H J K L Enter', () => choose(highlighted())),
    unit?.group && button(tab ? 'Whole window' : 'One tab at a time', '←', toggleTabs),
    unit && button('Skip', typing ? '→' : 'S', skip),
    unit && !typing && button('Archive', 'A', archive),
    history.length && button('Undo', typing && unit ? '⌘Z / Ctrl+Z' : 'U', undo),
    button(!unit ? 'Close' : prompt ? 'Not now' : 'Exit', 'Esc', leave),
  ].filter(Boolean));

  if (typing && unit) $('#find').focus();
  else $('#find').blur();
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

const navigateKeys = {
  t: toggleTabs, ArrowLeft: toggleTabs, s: skip, ArrowRight: skip, a: archive, u: undo,
  ArrowDown: () => moveCursor(1), ArrowUp: () => moveCursor(-1),
};
const REPEATS = new Set(['h', 'j', 'k', 'l', 'ArrowDown', 'ArrowUp']);

document.onkeydown = (e) => {
  if (e.isComposing) return;
  const typing = mode === 'type' && !!current();
  const empty = !$('#find').value;
  const name = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const digit = e.code.match(/^(?:Digit|Numpad)(\d)$/)?.[1];

  let task;
  if ((e.metaKey || e.ctrlKey) && name === 'z') {
    if (!typing || empty) task = () => enqueue(undo); // otherwise undo the typing
  } else if (e.metaKey || e.ctrlKey || e.altKey) {
    return;
  } else if (digit && (!typing || empty)) {
    task = () => choose(byDigit(digit));
  } else if (name === 'Enter') {
    task = () => (current() ? choose(highlighted()) : enqueue(leave));
  } else if (name === 'Escape') {
    task = () => enqueue(leave);
  } else if (name === 'Tab') {
    task = () => current() && setMode(typing ? 'navigate' : 'type');
  } else if (typing) {
    if (name === 'ArrowDown') task = () => moveTyped(1);
    else if (name === 'ArrowUp') task = () => moveTyped(-1);
    else if (name === 'ArrowRight' && empty) task = () => enqueue(skip);
    else if (name === 'ArrowLeft' && empty) task = () => enqueue(toggleTabs);
  } else if (name === 'i' || name === '/') {
    task = () => current() && setMode('type');
  } else if (['h', 'j', 'k', 'l'].includes(name)) {
    task = () => movePick(name);
  } else if (Object.hasOwn(navigateKeys, name)) {
    task = () => enqueue(navigateKeys[name]);
  }
  if (!task) return;
  e.preventDefault();
  // Holding a key must not file a whole Inbox; only movement repeats.
  if (!e.repeat || REPEATS.has(name)) task();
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
