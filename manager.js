import { $, send, el, plural, shortcuts, editShortcuts, faviconOf } from './ui.js';
import { readModel, INBOX, COLORS } from './store.js';

const ALL = '*all';
const ARCHIVE_VIEW = '*archive';
const NEW = '*new';

let model = { categories: [], groups: [], items: [] };
let view = ALL; // ALL, ARCHIVE_VIEW, or a category folder ID
const selected = new Set();
const collapsed = new Set(JSON.parse(localStorage.collapsed ?? '[]'));

// --- Actions --------------------------------------------------------------

let toastTimer;
function toast(text) {
  $('#toast').textContent = text;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('#toast').hidden = true), 4000);
}

async function act(action, args, message) {
  try {
    const result = await send(action, args);
    if (message) toast(typeof message === 'function' ? message(result) : message);
    await refresh();
    return result;
  } catch (err) {
    toast(err.message);
  }
}

async function restore(items, newWindow) {
  const { id: windowId } = await chrome.windows.getCurrent();
  const fromArchive = items.every((i) => i.archived);
  await act('restore', { ids: items.map((i) => i.id), windowId, newWindow }, ({ opened, failed }) =>
    `Opened ${plural(opened, 'tab')}${fromArchive ? '' : ', moved to Archive'}.` +
    (failed ? ` ${plural(failed, 'tab')} could not be opened.` : ''));
}

function remove(items) {
  const what = items.length === 1 ? `"${items[0].title}"` : plural(items.length, 'tab');
  if (confirm(`Permanently delete ${what}?`)) {
    act('remove', { ids: items.map((i) => i.id) }, (n) => `Deleted ${plural(n, 'tab')}.`);
  }
}

function rename(id, current) {
  const title = prompt('New name', current);
  if (title != null && title.trim() !== current) act('rename', { id, title });
}

// --- Filtering ------------------------------------------------------------

const viewItems = () => model.items.filter((i) => {
  if (view === ARCHIVE_VIEW) return i.archived;
  if (i.archived) return false;
  return view === ALL || i.category === categoryTitle(view);
});

const categoryTitle = (id) => model.categories.find((c) => c.id === id)?.title;

function visibleItems() {
  const words = $('#search').value.toLowerCase().split(/\s+/).filter(Boolean);
  const site = $('#site').value;
  const since = $('#age').value ? Date.now() - $('#age').value * 864e5 : 0;
  return viewItems().filter((i) => {
    if (site && i.site !== site) return false;
    if (i.date < since) return false;
    const text = `${i.title} ${i.url} ${i.groupTitle ?? ''} ${i.category}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

const byName = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
const itemSorts = {
  new: (a, b) => b.date - a.date,
  old: (a, b) => a.date - b.date,
  name: byName,
  site: (a, b) => a.site.localeCompare(b.site) || byName(a, b),
};
const groupSorts = { ...itemSorts, site: itemSorts.new };

// --- Rendering ------------------------------------------------------------

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });

function plainButton(text, onclick, className = '') {
  return el('button', { className: `plain ${className}`, textContent: text, onclick });
}

function checkbox(items, label) {
  const on = items.filter((i) => selected.has(i.id)).length;
  const box = el('input', {
    type: 'checkbox',
    checked: on > 0 && on === items.length,
    indeterminate: on > 0 && on < items.length,
    onchange: () => {
      for (const i of items) box.checked ? selected.add(i.id) : selected.delete(i.id);
      render();
    },
  });
  box.setAttribute('aria-label', label);
  return box;
}

const colorOf = (title) => COLORS[model.categories.find((c) => c.title === title)?.color ?? 'grey'];

async function newCategory() {
  const name = prompt('Category name');
  return name == null ? undefined : act('createCategory', { name });
}

const categoryOptions = () => [
  ...model.categories.map((c) => el('option', { value: c.id, textContent: c.title })),
  el('option', { value: NEW, textContent: '+ New category…' }),
];

// A colored label that is also the control for changing the category.
function chip(title, items, label) {
  const node = el('select', { className: 'chip', title: label });
  node.setAttribute('aria-label', label);
  node.style.setProperty('--c', colorOf(title));
  const current = model.categories.find((c) => c.title === title);
  // An archived tab's category may have been deleted since.
  if (!current) node.append(el('option', { value: '', textContent: title }));
  node.append(...categoryOptions());
  node.value = current?.id ?? '';
  node.onchange = () => pickCategory(node.value, items.map((i) => i.id));
  return node;
}

async function pickCategory(value, ids) {
  const categoryId = value === NEW ? await newCategory() : value;
  if (categoryId) await moveTo(ids, categoryId, true);
  else render();
}

function draggable(node, getIds) {
  node.draggable = true;
  node.ondragstart = (e) => {
    e.stopPropagation();
    e.dataTransfer.setData('application/x-tab-saver', JSON.stringify(getIds()));
    e.dataTransfer.effectAllowed = 'move';
  };
}

function row(item) {
  const node = el('div', { className: 'row' },
    checkbox([item], `Select ${item.title}`),
    el('img', { src: faviconOf(item.url), alt: '', loading: 'lazy', draggable: false }),
    el('button', { className: 'plain title', textContent: item.title, title: item.url, onclick: () => restore([item], false) }),
    chip(item.category, [item], item.groupId
      ? 'Change category (moves this tab out of its window group)' : 'Change category'),
    el('span', { className: 'site', textContent: item.site, title: item.site }),
    el('span', { className: 'date', textContent: dateFormat.format(item.date), title: fullFormat.format(item.date) }),
    el('span', { className: 'tools' },
      item.archived ? plainButton('Move back', () => act('unarchive', { ids: [item.id] }, 'Moved back to saved.')) : null,
      plainButton('Rename', () => rename(item.id, item.title)),
      plainButton('Delete', () => remove([item]), 'danger')),
  );
  // Dragging a selected row drags the whole selection.
  draggable(node, () => (selected.has(item.id) ? [...selected] : [item.id]));
  return node;
}

function card(key, title, items, group) {
  const open = !collapsed.has(key);
  const head = el('div', { className: 'card-head' },
    checkbox(items, `Select all in ${title}`),
    el('button', {
      className: 'plain toggle', textContent: title, ariaExpanded: String(open),
      onclick: () => {
        open ? collapsed.add(key) : collapsed.delete(key);
        localStorage.collapsed = JSON.stringify([...collapsed]);
        render();
      },
    }),
    el('span', { className: 'tag', textContent: plural(items.length, 'tab') }),
    group ? chip(group.category, items, 'Change category for these tabs') : null,
    group ? plainButton(group.archived ? 'Open window' : 'Restore window', () => restore(items, true)) : null,
    group ? plainButton('Rename', () => rename(group.id, group.title)) : null,
  );
  if (group) draggable(head, () => items.map((i) => i.id));
  return el('section', { className: 'card' }, head, ...(open ? items.map(row) : []));
}

const CATEGORY_DRAG = 'application/x-tab-saver-category';
const reorderable = () => model.categories.filter((c) => c.title !== INBOX);

// Listeners rather than on* handlers, because dropping tabs here uses those.
function makeReorderable(node, id) {
  node.draggable = true;
  const clear = () => node.classList.remove('before', 'after');
  const inLowerHalf = (e) => {
    const box = node.getBoundingClientRect();
    return e.clientY > box.top + box.height / 2;
  };
  node.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(CATEGORY_DRAG, id);
    e.dataTransfer.effectAllowed = 'move';
  });
  node.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(CATEGORY_DRAG)) return;
    e.preventDefault();
    clear();
    node.classList.add(inLowerHalf(e) ? 'after' : 'before');
  });
  node.addEventListener('dragleave', clear);
  node.addEventListener('drop', (e) => {
    clear();
    const moved = e.dataTransfer.getData(CATEGORY_DRAG);
    if (!moved || moved === id) return;
    const list = reorderable().filter((c) => c.id !== moved);
    const at = list.findIndex((c) => c.id === id) + (inLowerHalf(e) ? 1 : 0);
    act('reorderCategory', { id: moved, beforeId: list[at]?.id ?? null });
  });
}

// Moves the focused category, or the one being viewed, up or down one place.
function nudgeCategory(step) {
  const focused = document.activeElement?.closest('#nav button')?.dataset.id;
  const list = reorderable();
  const from = list.findIndex((c) => c.id === (focused ?? view));
  const to = from + step;
  if (from < 0 || to < 0 || to >= list.length) return;
  const [moved] = list.splice(from, 1);
  return act('reorderCategory', { id: moved.id, beforeId: list[to]?.id ?? null });
}

function renderNav() {
  const saved = model.items.filter((i) => !i.archived);
  const entry = (id, title, count, onDrop, className = '', color = null) => {
    const node = el('button', { className, onclick: () => { view = id; selected.clear(); render(); } },
      el('span', { className: 'name', textContent: title }), el('span', { className: 'num', textContent: count }));
    if (color) {
      const dot = el('span', { className: 'dot' });
      dot.style.setProperty('--c', color);
      node.prepend(dot);
    }
    node.dataset.id = id;
    if (id === view) node.setAttribute('aria-current', 'page');
    if (onDrop) {
      node.ondragover = (e) => {
        if (!e.dataTransfer.types.includes('application/x-tab-saver')) return;
        e.preventDefault();
        node.classList.add('drop');
      };
      node.ondragleave = () => node.classList.remove('drop');
      node.ondrop = (e) => {
        e.preventDefault();
        node.classList.remove('drop');
        const data = e.dataTransfer.getData('application/x-tab-saver');
        if (data) onDrop(JSON.parse(data));
      };
    }
    return node;
  };
  const focused = document.activeElement?.closest('#nav button')?.dataset.id;
  $('#nav').replaceChildren(
    entry(ALL, 'All saved', saved.length),
    ...model.categories.map((c) => {
      const node = entry(c.id, c.title, saved.filter((i) => i.category === c.title).length,
        (ids) => moveTo(ids, c.id, false), '', COLORS[c.color]);
      if (c.title !== INBOX) makeReorderable(node, c.id);
      return node;
    }),
    entry(ARCHIVE_VIEW, 'Archive', model.items.length - saved.length,
      (ids) => act('archive', { ids }, (n) => `Archived ${plural(n, 'tab')}.`), 'archive'),
  );
  if (focused) [...$('#nav').children].find((n) => n.dataset.id === focused)?.focus();
  $('#bulk-move').replaceChildren(
    el('option', { value: '', textContent: 'Set category…' }),
    ...categoryOptions(),
  );
}

// Dropping archived tabs on a category takes them out of the archive;
// changing their category with keepArchived leaves them there.
async function moveTo(ids, categoryId, keepArchived) {
  selected.clear();
  await act('move', { ids, categoryId, keepArchived }, (n) => `Moved ${plural(n, 'tab')} to ${categoryTitle(categoryId)}.`);
}

function renderSwatches() {
  const category = model.categories.find((c) => c.id === view);
  $('#swatches').replaceChildren(...(category ? Object.entries(COLORS) : []).map(([name, hex]) => {
    const node = el('button', {
      className: 'swatch', title: name, ariaLabel: `Color: ${name}`, ariaPressed: String(name === category.color),
      onclick: () => act('setColor', { id: category.id, color: name }),
    });
    node.style.setProperty('--c', hex);
    return node;
  }));
}

function renderSites() {
  const current = $('#site').value;
  const sites = [...new Set(viewItems().map((i) => i.site))].filter(Boolean).sort();
  if (current && !sites.includes(current)) sites.unshift(current);
  $('#site').replaceChildren(
    el('option', { value: '', textContent: 'All sites' }),
    ...sites.map((s) => el('option', { value: s, textContent: s })),
  );
  $('#site').value = current;
}

function render() {
  if (view !== ALL && view !== ARCHIVE_VIEW && !categoryTitle(view)) view = ALL;
  renderNav();
  renderSites();
  renderSwatches();

  const items = visibleItems();
  // Never keep hidden rows selected: bulk actions must match what is on screen.
  const shown = new Set(items.map((i) => i.id));
  for (const id of selected) if (!shown.has(id)) selected.delete(id);

  const title = view === ALL ? 'All saved' : view === ARCHIVE_VIEW ? 'Archive' : categoryTitle(view);
  $('#heading').textContent = title;
  $('#category-tools').hidden = view === ALL || view === ARCHIVE_VIEW || title === INBOX;

  $('#bulk').hidden = !selected.size;
  $('#count').textContent = `${selected.size} selected`;
  $('#bulk-open').textContent = view === ARCHIVE_VIEW ? 'Open' : 'Restore';
  $('#bulk-unarchive').hidden = view !== ARCHIVE_VIEW;

  const sort = $('#sort').value;
  const perGroup = Map.groupBy(items, (i) => i.groupId);
  const loose = (perGroup.get(null) ?? []).sort(itemSorts[sort]);
  const groups = model.groups.filter((g) => perGroup.has(g.id)).sort(groupSorts[sort]);
  const cards = groups.map((g) => {
    const members = perGroup.get(g.id);
    // Sorting by date keeps a window's tabs in their original order.
    if (sort === 'name' || sort === 'site') members.sort(itemSorts[sort]);
    return card(g.id, g.title, members, g);
  });
  if (loose.length) cards.unshift(card('loose', 'Single tabs', loose, null));
  if (!cards.length) {
    const text = viewItems().length ? 'No tabs match these filters.'
      : view === ARCHIVE_VIEW ? 'Tabs you restore are kept here until you save them again.'
      : 'Nothing saved here yet.';
    cards.push(el('p', { className: 'empty', textContent: text }));
  }
  $('#list').replaceChildren(...cards);
}

async function refresh() {
  model = await readModel();
  const { lastSave } = await chrome.storage.local.get('lastSave');
  $('#undo').disabled = !lastSave;
  render();
}

async function renderKeys() {
  const keys = await shortcuts();
  const labels = { 'save-tab': 'Save tab', 'save-window': 'Save window', 'save-all': 'Save everything', 'open-manager': 'Open manager', organize: 'Organize Inbox' };
  $('#keys').replaceChildren(...Object.entries(labels).flatMap(([id, label]) => [
    el('dt', { textContent: label }), el('dd', {}, el('kbd', { textContent: keys[id] || 'Not set' })),
  ]));
}

// --- Wiring ---------------------------------------------------------------

const selectedItems = () => model.items.filter((i) => selected.has(i.id));

$('#search').oninput = render;
for (const id of ['#site', '#age', '#sort']) $(id).onchange = render;

$('#bulk-open').onclick = () => { const items = selectedItems(); selected.clear(); restore(items, false); };
$('#bulk-unarchive').onclick = () => {
  const ids = [...selected];
  selected.clear();
  act('unarchive', { ids }, (n) => `Moved ${plural(n, 'tab')} back to saved.`);
};
$('#bulk-move').onchange = (e) => pickCategory(e.target.value, [...selected]);
$('#bulk-delete').onclick = () => remove(selectedItems());
$('#bulk-clear').onclick = () => { selected.clear(); render(); };

$('#undo').onclick = () => act('undo', {}, ({ reopened }) => `Undid the last save. Reopened ${plural(reopened, 'tab')}.`);
$('#new-category').onclick = async () => {
  const id = await newCategory();
  if (id) { view = id; selected.clear(); render(); }
};
$('#rename-category').onclick = () => {
  const name = prompt('New name', categoryTitle(view));
  if (name != null) act('renameCategory', { id: view, name });
};
$('#delete-category').onclick = () => {
  if (confirm(`Delete "${categoryTitle(view)}"? Its tabs move to the Inbox.`)) {
    act('deleteCategory', { id: view }, 'Category deleted. Its tabs are in the Inbox.');
  }
};
$('#edit-keys').onclick = editShortcuts;

const organize = () => (location.href = 'organize.html');
$('#organize').onclick = organize;

$('#prompt-on-close').checked = (await chrome.storage.local.get('promptOnClose')).promptOnClose ?? true;
$('#prompt-on-close').onchange = (e) => chrome.storage.local.set({ promptOnClose: e.target.checked });

let nudges = Promise.resolve();
document.onkeydown = (e) => {
  if (e.target.matches('input:not([type=checkbox]), select')) return;
  if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    nudges = nudges.then(() => nudgeCategory(e.key === 'ArrowUp' ? -1 : 1));
  } else if (e.key.toLowerCase() === 'o' && !e.altKey && !e.metaKey && !e.ctrlKey) {
    organize();
  }
};
window.addEventListener('focus', renderKeys);

let pending;
function refreshSoon() {
  clearTimeout(pending);
  pending = setTimeout(refresh, 100);
}
for (const event of ['onCreated', 'onRemoved', 'onChanged', 'onMoved']) chrome.bookmarks[event].addListener(refreshSoon);
chrome.storage.onChanged.addListener((changes) => {
  if (changes.lastSave || changes.colors) refreshSoon();
});

await Promise.all([refresh(), renderKeys()]);
