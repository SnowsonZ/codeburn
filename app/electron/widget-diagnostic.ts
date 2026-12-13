import { writeSync } from 'node:fs'
import type { WidgetDiagnostic } from './widget-snapshot'

export const widgetDiagnostic: WidgetDiagnostic = reason => {
  try {
    writeSync(2, `${JSON.stringify(reason)}\n`)
  } catch {
    // Diagnostics are optional; stderr may be closed in a detached app.
  }
}
