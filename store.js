// Bookmarks are the database. Layout:
//   Tab Saver/<Category>/<tab>            a single saved tab
//   Tab Saver/<Category>/<Group>/<tab>    a saved window
//   Tab Saver/Archive/<Category>/...      restored tabs, mirroring the same layout

export const ROOT = 'Tab Saver';
export const INBOX = 'Inbox';
export const ARCHIVE = 'Archive';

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
      categories.push({ id: node.id, title: node.title });
      walkCategory(node, false);
    }
  }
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
export async function moveToCategory(ids, categoryId) {
  const layout = await ensureLayout();
  const [target] = await bm.get(categoryId);
  if (target.parentId !== layout.rootId || target.id === layout.archiveId) {
    throw new Error('That is not a category.');
  }
  const { model, items } = await selectedItems(ids);
  const selectedPerGroup = Map.groupBy(items.filter((i) => i.groupId), (i) => i.groupId);
  const whole = new Set(
    model.groups.filter((g) => g.count && selectedPerGroup.get(g.id)?.length === g.count).map((g) => g.id),
  );
  for (const groupId of whole) await moveLink(groupId, categoryId, layout);
  for (const item of items) {
    if (!whole.has(item.groupId)) await moveLink(item.id, categoryId, layout);
  }
  return items.length;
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
  return (await ensureFolder(layout.rootId, clean)).id;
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
  await bm.update(id, { title: clean });
  // Keep archived tabs pointing at the renamed category.
  const twin = await childFolder(layout.archiveId, node.title);
  if (twin && !(await childFolder(layout.archiveId, clean))) await bm.update(twin.id, { title: clean });
}

// Deleting a category keeps its contents by moving them to the Inbox.
export async function deleteCategory(id) {
  const { layout } = await editableCategory(id);
  for (const child of await bm.getChildren(id)) await bm.move(child.id, { parentId: layout.inboxId });
  await bm.remove(id);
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

// batches: [{ groupTitle: string | null, tabs: [{ title, url }] }]
// All or nothing: a failed write rolls back, so callers may close tabs on success.
export async function saveBatches(batches, categoryId) {
  const layout = await ensureLayout();
  const [category] = categoryId ? await bm.get(categoryId).catch(() => []) : [];
  const usable = category && category.parentId === layout.rootId && category.id !== layout.archiveId;
  const parentId = usable ? category.id : layout.inboxId;
  const linkIds = [];
  const folderIds = [];
  try {
    for (const { groupTitle, tabs } of batches) {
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

// Saving a URL again supersedes its archived copies. Returns them so undo can put them back.
export async function dropFromArchive(urls) {
  // Round-trip through URL so both sides use the same normalized form.
  const norm = (u) => (URL.canParse(u) ? new URL(u).href : u);
  const wanted = new Set(urls.map(norm));
  const stale = (await readModel()).items.filter((i) => i.archived && wanted.has(norm(i.url)));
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
