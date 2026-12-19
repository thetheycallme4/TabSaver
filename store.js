// Bookmarks are the database. Layout:
//   Tab Saver/<Category>/<tab>            a single saved tab
//   Tab Saver/<Category>/<Group>/<tab>    a saved window
//   Tab Saver/Archive/<Category>/...      restored tabs, mirroring the same layout

export const ROOT = 'Tab Saver';
export const INBOX = 'Inbox';
export const ARCHIVE = 'Archive';

// Bookmarks can't hold a color, so colors live in extension storage, keyed by
// category name because bookmark IDs differ between synced devices.
export const COLORS = {
  blue: '#3b78d8', green: '#3f9152', orange: '#d9772b', purple: '#8a5cd0', red: '#d14343',
  cyan: '#1f95a8', pink: '#cf4f91', yellow: '#c99a06', grey: '#6b7280',
};

const readColors = async () => (await chrome.storage.sync.get('colors')).colors ?? {};
const writeColors = (colors) => chrome.storage.sync.set({ colors });

function colorFor(title, colors) {
  if (COLORS[colors[title]]) return colors[title];
  if (title === INBOX) return 'grey';
  const names = Object.keys(COLORS).filter((n) => n !== 'grey');
  const hash = [...title].reduce((h, ch) => (h * 31 + ch.codePointAt(0)) >>> 0, 0);
  return names[hash % names.length];
}

const bm = chrome.bookmarks;
const isFolder = (node) => !node.url;

async function childFolder(parentId, title) {
  return (await bm.getChildren(parentId)).find((n) => isFolder(n) && n.title === title);
}

async function ensureFolder(parentId, title) {
  return (await childFolder(parentId, title)) ?? bm.create({ parentId, title });
}

async function otherBookmarksId() {
  const [tree] = await bm.getTree();
  const other =
    tree.children.find((n) => n.folderType === 'other') ??
    tree.children.find((n) => n.id === '2') ??
    tree.children[0];
  return other.id;
}

// The root is remembered by ID so it can be moved or renamed in the bookmark
// manager. If the ID is unknown (new profile, synced device), match by title.
async function findRoot() {
  const { rootId } = await chrome.storage.local.get('rootId');
  if (rootId) {
    const [node] = await bm.get(rootId).catch(() => []);
    if (node && isFolder(node)) return node;
  }
  return childFolder(await otherBookmarksId(), ROOT);
}

export async function ensureLayout() {
  const root = (await findRoot()) ?? (await bm.create({ parentId: await otherBookmarksId(), title: ROOT }));
  await chrome.storage.local.set({ rootId: root.id });
  const inbox = await ensureFolder(root.id, INBOX);
  const archive = await ensureFolder(root.id, ARCHIVE);
  return { rootId: root.id, inboxId: inbox.id, archiveId: archive.id };
}

export function siteOf(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '') || u.protocol.replace(':', '');
  } catch {
    return '';
  }
}

function linksUnder(node) {
  return (node.children ?? []).flatMap((c) => (isFolder(c) ? linksUnder(c) : [c]));
}

// Read everything into flat lists. Never writes.
export async function readModel() {
  const root = await findRoot();
  if (!root) return { categories: [], groups: [], items: [] };
  const [tree] = await bm.getSubTree(root.id);
  const colors = await readColors();
  const items = [];
  const groups = [];

  const addItem = (n, category, group, archived) =>
    items.push({
      id: n.id,
      title: n.title || n.url,
      url: n.url,
      site: siteOf(n.url),
      date: n.dateAdded ?? 0,
      category,
      groupId: group?.id ?? null,
      groupTitle: group?.title ?? null,
      archived,
    });

  const walkCategory = (folder, archived) => {
    for (const child of folder.children) {
      if (!isFolder(child)) {
        addItem(child, folder.title, null, archived);
        continue;
      }
      const links = linksUnder(child);
      groups.push({
        id: child.id, title: child.title, category: folder.title, archived,
        date: child.dateAdded ?? 0, count: links.length,
      });
      for (const link of links) addItem(link, folder.title, child, archived);
    }
  };

  const categories = [];
  for (const node of tree.children) {
    if (!isFolder(node)) {
      addItem(node, INBOX, null, false); // dropped straight into the root by hand
    } else if (node.title === ARCHIVE) {
      for (const child of node.children) {
        if (isFolder(child)) walkCategory(child, true);
        else addItem(child, INBOX, null, true);
      }
    } else {
      categories.push({ id: node.id, title: node.title, color: colorFor(node.title, colors) });
      walkCategory(node, false);
    }
  }
  // Categories keep their folder order, with the Inbox always first.
  categories.sort((a, b) => (b.title === INBOX) - (a.title === INBOX));
  return { categories, groups, items };
}

// Remove folders left empty by a move or delete, but never a category itself.
async function prune(folderId, layout) {
  let id = folderId;
  while (id && id !== layout.rootId && id !== layout.archiveId) {
    const [node] = await bm.get(id).catch(() => []);
    if (!node || node.parentId === layout.rootId) return;
    if ((await bm.getChildren(id)).length) return;
    await bm.remove(id);
    id = node.parentId;
  }
}

async function moveLink(id, parentId, layout) {
  const [node] = await bm.get(id);
  if (node.parentId === parentId) return;
  await bm.move(id, { parentId });
  await prune(node.parentId, layout);
}

async function selectedItems(ids) {
  const wanted = new Set(ids);
  const model = await readModel();
  return { model, items: model.items.filter((i) => wanted.has(i.id)) };
}

// Archive and unarchive both rebuild the same category/group path on the other side.
async function mirror(ids, toArchive) {
  const layout = await ensureLayout();
  const { items } = await selectedItems(ids);
  const base = toArchive ? layout.archiveId : layout.rootId;
  const todo = items.filter((i) => i.archived !== toArchive);
  for (const item of todo) {
    let dest = await ensureFolder(base, item.category);
    if (item.groupId) dest = await ensureFolder(dest.id, item.groupTitle);
    await moveLink(item.id, dest.id, layout);
  }
  return todo.length;
}

export const archive = (ids) => mirror(ids, true);
export const unarchive = (ids) => mirror(ids, false);

// Move tabs to a category. A group whose tabs are all selected moves intact.
// With keepArchived, archived tabs change category but stay in the archive.
// With split, tabs always leave their group, even the last one in it.
export async function moveToCategory(ids, categoryId, { keepArchived = false, split = false } = {}) {
  const layout = await ensureLayout();
  const [target] = await bm.get(categoryId);
  if (target.parentId !== layout.rootId || target.id === layout.archiveId) {
    throw new Error('That is not a category.');
  }
  const { model, items } = await selectedItems(ids);
  const selectedPerGroup = Map.groupBy(items.filter((i) => i.groupId), (i) => i.groupId);
  const whole = new Set(
    model.groups.filter((g) => !split && g.count && selectedPerGroup.get(g.id)?.length === g.count).map((g) => g.id),
  );
  const archivedDest = keepArchived && items.some((i) => i.archived)
    ? (await ensureFolder(layout.archiveId, target.title)).id
    : categoryId;
  const destFor = (entry) => (entry.archived ? archivedDest : categoryId);
  for (const group of model.groups) {
    if (whole.has(group.id)) await moveLink(group.id, destFor(group), layout);
  }
  for (const item of items) {
    if (!whole.has(item.groupId)) await moveLink(item.id, destFor(item), layout);
  }
  return items.length;
}

// Undo for organizing: return tabs to the Inbox, in their original group if they
// had one. Returns the group's ID, which is new if the group had been emptied.
export async function putBack(entries, group) {
  const layout = await ensureLayout();
  let dest = layout.inboxId;
  if (group) {
    const [folder] = await bm.get(group.id).catch(() => []);
    if (folder) await moveLink(folder.id, layout.inboxId, layout);
    dest = (folder ?? (await ensureFolder(layout.inboxId, group.title))).id;
  }
  for (const { id, index } of entries) {
    const [node] = await bm.get(id);
    if (node.parentId === dest) continue;
    const count = (await bm.getChildren(dest)).length;
    await bm.move(id, { parentId: dest, index: Math.min(index, count) });
    await prune(node.parentId, layout);
  }
  return group ? dest : null;
}

export async function removeLinks(ids) {
  const layout = await ensureLayout();
  let removed = 0;
  for (const id of ids) {
    const [node] = await bm.get(id).catch(() => []);
    if (!node || isFolder(node)) continue;
    await bm.remove(id);
    removed++;
    await prune(node.parentId, layout);
  }
  return removed;
}

export async function rename(id, title) {
  const clean = title.trim();
  if (!clean) throw new Error('The name cannot be empty.');
  await bm.update(id, { title: clean });
}

function checkCategoryName(name) {
  const clean = name.trim();
  if (!clean) throw new Error('The name cannot be empty.');
  if (clean === ARCHIVE || clean === INBOX) throw new Error(`"${clean}" is a reserved name.`);
  return clean;
}

export async function createCategory(name) {
  const clean = checkCategoryName(name);
  const layout = await ensureLayout();
  const existing = await childFolder(layout.rootId, clean);
  if (existing) return existing.id;
  // Start with a color no other category is using, if there is one.
  const used = new Set((await readModel()).categories.map((c) => c.color));
  const free = Object.keys(COLORS).find((name) => !used.has(name));
  if (free) await writeColors({ ...(await readColors()), [clean]: free });
  return (await bm.create({ parentId: layout.rootId, title: clean })).id;
}

// Place a category before another one, or last when beforeId is null.
export async function reorderCategory(id, beforeId) {
  const { layout } = await editableCategory(id);
  const siblings = await bm.getChildren(layout.rootId);
  const at = beforeId ? siblings.findIndex((n) => n.id === beforeId) : siblings.length;
  if (at < 0) throw new Error('That is not a category.');
  // The index counts positions before the folder is taken out of the list.
  await bm.move(id, { parentId: layout.rootId, index: at });
}

export async function setColor(id, color) {
  if (!COLORS[color]) throw new Error('Unknown color.');
  const category = (await readModel()).categories.find((c) => c.id === id);
  if (!category) throw new Error('That is not a category.');
  await writeColors({ ...(await readColors()), [category.title]: color });
}

async function editableCategory(id) {
  const layout = await ensureLayout();
  const [node] = await bm.get(id);
  if (node.parentId !== layout.rootId || id === layout.inboxId || id === layout.archiveId) {
    throw new Error('That category cannot be changed.');
  }
  return { layout, node };
}

export async function renameCategory(id, name) {
  const clean = checkCategoryName(name);
  const { layout, node } = await editableCategory(id);
  if (clean === node.title) return;
  if (await childFolder(layout.rootId, clean)) throw new Error(`"${clean}" already exists.`);
  const { [node.title]: _old, ...colors } = await readColors();
  await writeColors({ ...colors, [clean]: colorFor(node.title, await readColors()) });
  await bm.update(id, { title: clean });
  // Keep archived tabs pointing at the renamed category.
  const twin = await childFolder(layout.archiveId, node.title);
  if (twin && !(await childFolder(layout.archiveId, clean))) await bm.update(twin.id, { title: clean });
}

// Deleting a category keeps its contents by moving them to the Inbox.
export async function deleteCategory(id) {
  const { layout, node } = await editableCategory(id);
  for (const child of await bm.getChildren(id)) await bm.move(child.id, { parentId: layout.inboxId });
  await bm.remove(id);
  const { [node.title]: _old, ...colors } = await readColors();
  await writeColors(colors);
}

const pad = (n) => String(n).padStart(2, '0');
export function stamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function uniqueTitle(parentId, title) {
  const taken = new Set((await bm.getChildren(parentId)).map((n) => n.title));
  let name = title;
  for (let n = 2; taken.has(name); n++) name = `${title} (${n})`;
  return name;
}

// batches: [{ parentId, groupTitle: string | null, tabs: [{ title, url }] }]
// All or nothing: a failed write rolls back, so callers may close tabs on success.
export async function saveBatches(batches) {
  const linkIds = [];
  const folderIds = [];
  try {
    for (const { parentId, groupTitle, tabs } of batches) {
      let dest = parentId;
      if (groupTitle) {
        dest = (await bm.create({ parentId, title: await uniqueTitle(parentId, groupTitle) })).id;
        folderIds.push(dest);
      }
      for (const t of tabs) {
        linkIds.push((await bm.create({ parentId: dest, title: t.title || t.url, url: t.url })).id);
      }
    }
  } catch (err) {
    for (const id of [...linkIds, ...folderIds]) await bm.remove(id).catch(() => {});
    throw err;
  }
  return linkIds;
}

// Round-trip through URL so bookmarks and tabs compare in the same form.
export const sameForm = (u) => (URL.canParse(u) ? new URL(u).href : u);

// Saving a URL again supersedes its archived copies. Returns them so undo can put them back.
export async function dropFromArchive(urls) {
  const wanted = new Set(urls.map(sameForm));
  const stale = (await readModel()).items.filter((i) => i.archived && wanted.has(sameForm(i.url)));
  await removeLinks(stale.map((i) => i.id));
  return stale.map(({ title, url, category, groupTitle }) => ({ title, url, category, groupTitle }));
}

export async function putBackInArchive(entries) {
  const { archiveId } = await ensureLayout();
  for (const e of entries) {
    let dest = await ensureFolder(archiveId, e.category);
    if (e.groupTitle) dest = await ensureFolder(dest.id, e.groupTitle);
    await bm.create({ parentId: dest.id, title: e.title, url: e.url });
  }
}
