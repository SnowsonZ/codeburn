import { watch, type FSWatcher } from 'node:fs'
import path from 'node:path'

/** Watch only published usage files, never sync cursors, metadata or temp files.
 * An unchanged atomic rewrite can produce a redundant refresh; it cannot loop,
 * because renderer queries do not write these mirror files. */
export function watchMirrorChanges(root: string, emit: () => void): () => void {
  let watcher: FSWatcher | undefined
  let pending: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let wasMissing = false
  const queue = () => {
    if (!pending) pending = setTimeout(() => { pending = undefined; emit() }, 300)
  }
  const arm = () => {
    if (stopped || watcher) return
    try {
      const next = watch(root, { recursive: true }, (_event, filename) => {
        const name = filename?.toString().replaceAll('\\', '/')
        if (!name || /^[^/.]+(?:\/sessions)?$/.test(name) || /^[^/]+\/(?:daily\.json|sessions\/\d{4}-\d{2}\.json)$/.test(name)) queue()
      })
      next.on('error', () => { next.close(); if (watcher === next) watcher = undefined; wasMissing = true })
      watcher = next
      if (wasMissing) queue()
    } catch { wasMissing = true }
  }
  arm()
  const retry = setInterval(arm, 2000)
  retry.unref?.()
  return () => { stopped = true; clearInterval(retry); if (pending) clearTimeout(pending); watcher?.close() }
}

export function mirrorDirectory(home: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.CODEBURN_CACHE_DIR?.trim() || path.join(home, '.cache', 'codeburn'), 'mirrors')
}
