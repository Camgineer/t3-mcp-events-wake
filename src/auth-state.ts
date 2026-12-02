import type { Store } from "./store.ts";

export const REAUTH_HINT = "run npm start -- auth";

export function noteAuth(
  store: Store,
  outcome: { kind: "ok" } | { kind: "reauth"; status: 401 | 403; at: string },
): void {
  if (outcome.kind === "ok") {
    store.clearAuthStatus();
    return;
  }
  store.setAuthFailure(outcome.status, outcome.at);
}
