import { spawn } from 'node:child_process'

/** Launch the same signed application without the background-only argument. */
export function launchGui(): void {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  try {
    const child = spawn(process.execPath, [], { detached: true, stdio: 'ignore', env })
    child.on('error', () => {})
    child.unref()
  } catch { /* A later Finder open can retry. */ }
}

/** LaunchServices may promote an accessory app when opening it. Undo that
 * promotion both now and after the activation event has been processed. */
export function forwardBackgroundActivation(
  app: { setActivationPolicy(policy: 'accessory'): void; dock?: { hide(): void } },
  open: () => void = launchGui,
): void {
  const hide = () => {
    try { app.setActivationPolicy('accessory') } catch { /* retry on the next tick */ }
    try { app.dock?.hide() } catch { /* the GUI can still open */ }
  }
  hide()
  open()
  setImmediate(hide).unref()
}

export function focusOrCreateWindow(
  windows: Array<{ isMinimized(): boolean; restore(): void; focus(): void }>,
  create: () => unknown,
): void {
  const [win] = windows
  if (!win) { create(); return }
  if (win.isMinimized()) win.restore()
  win.focus()
}
