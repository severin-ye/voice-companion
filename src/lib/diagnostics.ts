import { DIAGNOSTIC_PREFIX, normalizeDiagnostic, diagnosticError } from "../../shared/diagnostics.js";

/** Electron persists only this structured channel; ordinary console text stays out. */
export function reportDiagnostic(event: string, fields: Record<string, unknown> = {}): void {
  try {
    const record = normalizeDiagnostic({ event, fields });
    if (record) console.info(DIAGNOSTIC_PREFIX + JSON.stringify(record));
  } catch { /* Diagnostics must never interrupt a conversation. */ }
}

export function installDiagnosticErrors(): void {
  window.addEventListener("error", (event) => reportDiagnostic("app.error", { stage: "renderer", error: diagnosticError(event.error) }));
  window.addEventListener("unhandledrejection", (event) => reportDiagnostic("app.error", { stage: "renderer-promise", error: diagnosticError(event.reason) }));
}
