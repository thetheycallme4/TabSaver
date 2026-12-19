import { $, send, el, shortcuts, editShortcuts } from './ui.js';
import { readModel, sameForm, INBOX, COLORS } from './store.js';
import { readOpen } from './open.js';

const NEW = '*new';
const MIXED = '*mixed';
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

function say(text) {
  $('#status').textContent = text;
  $('#status').hidden = false;
}

// --- Saving ---------------------------------------------------------------

for (const button of document.querySelectorAll('[data-scope]')) {
  button.onclick = async () => {
    try {
      const { saved, closed, skipped } = await send('save', {
        scope: button.dataset.scope, tabId: tab.id, windowId: tab.windowId,
      });
      if (!saved && skipped) say('Already saved. Pinned tabs are only saved once.');
      else if (!saved) say('Nothing to save here. Browser pages and private windows are skipped.');
      else if (!closed) say('Saved. Pinned tabs stay open.');
      else window.close();
    } catch (err) {
      say(`Save failed, nothing was closed. ${err.message}`);
    }
  };
}

// --- Categories for open tabs ---------------------------------------------

function fill(select, value, noneLabel, categories) {
  select.replaceChildren(
    el('option', { value: '', textContent: noneLabel }),
    ...(value === MIXED ? [el('option', { value: MIXED, textContent: 'Mixed', disabled: true })] : []),
    ...categories.map((c) => el('option', { value: c.id, textContent: c.title })),
    el('option', { value: NEW, textContent: '+ New category…' }),
  );
  select.value = value;
  const color = categories.find((c) => c.id === value)?.color;
  select.style.setProperty('--c', color ? COLORS[color] : 'var(--line)');
}

async function refresh() {
  const { categories, items } = await readModel();
  const { tabs, locks } = await readOpen();
  categories.sort((a, b) => (b.title === INBOX) - (a.title === INBOX) || a.title.localeCompare(b.title));
  const categoryOf = (id) => categories.find((c) => c.id === tabs[id]?.cat)?.id ?? '';

  // Say where an unassigned tab will go.
  const old = items.filter((i) => i.archived && sameForm(i.url) === sameForm(tab.url ?? ''))
    .sort((a, b) => b.date - a.date)[0]?.category;
  const fallback = categories.some((c) => c.title === old) ? old : INBOX;
  fill($('#tab-category'), categoryOf(tab.id), `None (saves to ${fallback})`, categories);

  const lock = categories.find((c) => c.id === locks[tab.windowId]?.cat)?.id;
  const inWindow = new Set((await chrome.tabs.query({ windowId: tab.windowId })).map((t) => categoryOf(t.id)));
  const shared = lock ?? (inWindow.size === 1 ? [...inWindow][0] : MIXED);
  fill($('#window-category'), shared, 'None', categories);

  $('#lock').checked = !!lock;
  $('#lock').disabled = shared === '' || shared === MIXED;
  $('#assign').disabled = tab.incognito;
}

async function change(action, args) {
  try {
    await send(action, args);
  } catch (err) {
    say(err.message);
  }
  await refresh();
}

const assignTab = (id) => change('assignTab', { tabId: tab.id, categoryId: id || null });
const assignWindow = (id) => change('assignWindow', { windowId: tab.windowId, categoryId: id || null });

let afterNew;
function wire(select, assign) {
  select.onchange = () => {
    $('#new').hidden = select.value !== NEW;
    if (select.value !== NEW) return assign(select.value);
    afterNew = assign;
    $('#new-name').focus();
  };
}
wire($('#tab-category'), assignTab);
wire($('#window-category'), assignWindow);

$('#new').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const id = await send('createCategory', { name: $('#new-name').value });
    $('#new').hidden = true;
    $('#new').reset();
    await afterNew(id);
  } catch (err) {
    say(err.message);
  }
};

$('#lock').onchange = () =>
  change('lockWindow', { windowId: tab.windowId, categoryId: $('#lock').checked ? $('#window-category').value : null });

// --- Footer ---------------------------------------------------------------

$('#manager').onclick = async () => { await send('openManager'); window.close(); };
$('#keys').onclick = async () => { await editShortcuts(); window.close(); };
$('#undo').onclick = async () => {
  try { await send('undo'); window.close(); } catch (err) { say(err.message); }
};

const { lastSave } = await chrome.storage.local.get('lastSave');
$('#undo').disabled = !lastSave;
const keys = await shortcuts();
for (const node of document.querySelectorAll('[data-key]')) node.textContent = keys[node.dataset.key] || 'Not set';
await refresh();
