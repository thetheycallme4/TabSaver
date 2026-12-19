# Tab Saver

A Brave/Chromium extension that saves and closes a tab, a window, or everything into bookmarks, with a manager for organizing what you saved.

- Saved windows stay grouped together.
- Restored tabs move to an archive until you save them again.
- Pinned tabs are saved but left open. Private windows are ignored.
- All saved tabs live in a `Tab Saver` bookmarks folder, so they remain usable without the extension.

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
