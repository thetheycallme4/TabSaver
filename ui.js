// Helpers shared by the popup and the manager.
export const $ = (sel) => document.querySelector(sel);

export async function send(action, args) {
  const reply = await chrome.runtime.sendMessage({ action, args });
  if (reply?.error) throw new Error(reply.error);
  return reply?.result;
}

export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function faviconOf(url) {
  const src = new URL(chrome.runtime.getURL('/_favicon/'));
  src.searchParams.set('pageUrl', url);
  src.searchParams.set('size', '32');
  return src.href;
}

export async function shortcuts() {
  const all = await chrome.commands.getAll();
  return Object.fromEntries(all.map((c) => [c.name, c.shortcut]));
}

// Extensions can't set shortcuts themselves; the browser owns this page.
export const editShortcuts = () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
