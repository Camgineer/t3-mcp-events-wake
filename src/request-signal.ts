export function openRequestSignal(
  timeoutMs: number,
  caller?: AbortSignal,
): { signal: AbortSignal; close: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`request timed out after ${timeoutMs}ms`, "TimeoutError"));
  }, timeoutMs);
  // Stay referenced until close(). Node 22 drops a pending fetch that has no
  // other ref'd handle, so an unref'd timer never fires and the event loop ends.
  const onAbort = () => controller.abort(caller?.reason);
  if (caller?.aborted) controller.abort(caller.reason);
  else caller?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer);
      caller?.removeEventListener("abort", onAbort);
    },
  };
}

export function mergeSignals(left?: AbortSignal | null, right?: AbortSignal): AbortSignal | undefined {
  if (left && right) return AbortSignal.any([left, right]);
  return left ?? right;
}
