import { $, send, el, shortcuts, editShortcuts } from './ui.js';
import { readModel, INBOX } from './store.js';

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

function say(text) {
  $('#status').textContent = text;
  $('#status').hidden = false;
}

for (const button of document.querySelectorAll('[data-scope]')) {
  button.onclick = async () => {
    try {
      const { saved, closed } = await send('save', {
        scope: button.dataset.scope,
        tabId: tab.id,
        windowId: tab.windowId,
        categoryId: $('#category').value || undefined,
      });
      if (!saved) say('Nothing to save here. Browser pages and private windows are skipped.');
      else if (!closed) say('Saved. Pinned tabs stay open.');
      else window.close();
    } catch (err) {
      say(`Save failed, nothing was closed. ${err.message}`);
    }
  };
}

$('#manager').onclick = async () => { await send('openManager'); window.close(); };
$('#keys').onclick = async () => { await editShortcuts(); window.close(); };
$('#undo').onclick = async () => {
  try { await send('undo'); window.close(); } catch (err) { say(err.message); }
};

const { lastSave } = await chrome.storage.local.get('lastSave');
$('#undo').disabled = !lastSave;

const { categories } = await readModel();
const inbox = categories.find((c) => c.title === INBOX);
$('#category').append(
  el('option', { value: inbox?.id ?? '', textContent: INBOX }),
  ...categories.filter((c) => c !== inbox).map((c) => el('option', { value: c.id, textContent: c.title })),
);

const keys = await shortcuts();
for (const node of document.querySelectorAll('[data-key]')) node.textContent = keys[node.dataset.key] || 'Not set';
