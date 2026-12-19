# Tab Saver

A Brave/Chromium extension that saves and closes a tab, a window, or everything into bookmarks, with a manager for organizing what you saved.

- Saved windows stay grouped together.
- Restored tabs move to an archive until you save them again.
- Pinned tabs are saved once and left open. Private windows are ignored.
- All saved tabs live in a `Tab Saver` bookmarks folder, so they remain usable without the extension.

## Categories

- Each category is a folder inside `Tab Saver`, with a color you choose in the manager.
- In the manager, use the colored label on any tab or window group to change its category.
- From the toolbar popup, give the current tab or the whole window a category while it is still open.
- Drag categories in the sidebar to reorder them, or press Alt+Up and Alt+Down.
- Lock a window to a category and new tabs opened in it join automatically.
- A tab saves to the category it has while open, then to the one it had before it was last restored, then to the Inbox.
- A window whose tabs have different categories is saved as one group per category.

## Organize from the keyboard

Press `O` in the manager to sort the Inbox one window group or single tab at a time. After you save a window, the same organizer opens for that window's uncategorized tabs. Press `Esc` to leave them in the Inbox, or turn the prompt off in the manager.

A window you just saved starts one tab at a time; the Inbox starts with whole windows. Press `←` to switch.

It opens in type mode:

| Key | Action |
|---|---|
| Type a name, then `Enter` | Assign the best match, or create the category |
| `↑` `↓` | Choose a different match |
| `1`–`9`, `0` | Assign one of the first ten categories (box empty) |
| `→` | Skip, leaving it in the Inbox (box empty) |
| `Cmd+Z` or `Ctrl+Z` | Undo (box empty) |
| `←` | Switch between the whole window and one tab at a time (box empty) |
| `Tab` | Navigate mode |
| `Esc` | Exit |

Navigate mode:

| Key | Action |
|---|---|
| `h` `j` `k` `l`, then `Enter` | Move through the categories and assign one |
| `1`–`9`, `0` | Assign one of the first ten categories |
| `←` or `T` | Switch between the whole window and one tab at a time |
| `↑` `↓` | Pick a tab in the group |
| `S` or `→` | Skip, leaving it in the Inbox |
| `A` | Archive |
| `U` | Undo |
| `Tab`, `I` or `/` | Type mode |
| `Esc` | Exit |

## Install

1. Open `brave://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose this folder.

## Shortcuts

| Action | Default |
|---|---|
| Save tab | Alt+Shift+S |
| Save window | Alt+Shift+W |
| Save everything | Alt+Shift+A |
| Open manager | Alt+Shift+M |
| Organize Inbox | Not set |

Change them at `brave://extensions/shortcuts`.

## Test

Requires Node 22 or later and Brave. Runs headless with a temporary profile.

```
node test/e2e.mjs
```

Set `BRAVE` to the browser's path if it isn't in the default macOS location.

## License

[MIT](LICENSE)
