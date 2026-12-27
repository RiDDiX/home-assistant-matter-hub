function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const obj = error as Record<string, unknown>;
    // HA WebSocket error: { type: 'result', success: false, error: { code: N, message: '...' } }
    if (typeof obj.error === "object" && obj.error !== null) {
      const inner = obj.error as Record<string, unknown>;
      if (typeof inner.message === "string") return inner.message;
    }
    if (typeof obj.message === "string") return obj.message;
  }
  return String(error);
}

// Aggregator construction errors may end at <bridgeId>.aggregator. Legacy IDs can be names or dashed UUIDs (#435).
const AGGREGATOR_PATH_RE =
  /(?:[0-9a-f]{32}|(?:Error initializing part |reactor<)[\w-]+)\.aggregator\b/i;

// Check if an error should be suppressed (not crash the process)
export function shouldSuppressError(error: unknown): boolean {
  const msg = extractErrorMessage(error);
  return (
    msg.includes("Connection lost") ||
    msg.includes("Endpoint storage inaccessible") ||
    msg.includes("Invalid interval") ||
    msg.includes("generalDiagnostics") ||
    msg.includes("Behaviors have errors") ||
    msg.includes("TransactionDestroyedError") ||
    msg.includes("DestroyedDependencyError") ||
    msg.includes("UninitializedDependencyError") ||
    msg.includes("mutex-closed") ||
    msg.includes("mutex is closed") ||
    msg.includes("not a node and is not owned") ||
    msg.includes("aggregator.") ||
    AGGREGATOR_PATH_RE.test(msg)
  );
}

// Check if an error is isolatable (can isolate the entity causing it)
export function isIsolatableError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("Invalid interval") ||
    msg.includes("Behaviors have errors") ||
    msg.includes("TransactionDestroyedError") ||
    msg.includes("DestroyedDependencyError") ||
    msg.includes("UninitializedDependencyError") ||
    msg.includes("Endpoint storage inaccessible") ||
    msg.includes("aggregator.") ||
    AGGREGATOR_PATH_RE.test(msg)
  );
}
