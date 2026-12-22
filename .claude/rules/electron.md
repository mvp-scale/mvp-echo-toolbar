---
paths:
  - "mvp-echo-toolbar/app/main/**"
---

# Electron Main Process Rules

**Applies to**: `app/main/`

## Patterns

- Use CommonJS (`require`) in main process files
- Entry point is `main-simple.js` for production

## IPC Guidelines

- Use `ipcMain.handle()` for async operations
- Always return structured responses: `{ success, data, error }`

## Security

- Never expose Node.js APIs directly to renderer
- All filesystem access through main process
- Validate all IPC inputs

## Process Lifecycle

- Handle `app.on('window-all-closed')` for cleanup
- Clean temp files before exit
