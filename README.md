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
- Lock a window to a category and new tabs opened in it join automatically.
- A tab saves to the category it has while open, then to the one it had before it was last restored, then to the Inbox.
- A window whose tabs have different categories is saved as one group per category.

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

Change them at `brave://extensions/shortcuts`.

## Test

Requires Node 22 or later and Brave. Runs headless with a temporary profile.

```
node test/e2e.mjs
```

Set `BRAVE` to the browser's path if it isn't in the default macOS location.

## License

[MIT](LICENSE)
