import { extraChannelView } from "./extra-channels.ts";
import type { SetupApiHost } from "./setup-api.ts";
import { json, readJson } from "./worker-util.ts";

export async function setupOAuthRevoke(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const clientId = body.clientId;
  if (typeof clientId !== "string" || clientId.length === 0) return json({ error: "clientId is required" }, 400);
  if (!host.store.getMcpOAuthClient(clientId)) return json({ error: "client not found" }, 404);
  const revokedTokens = host.store.transaction(() => {
    const count = host.store.revokeMcpOAuthTokensByClient(clientId);
    host.store.revokeMcpOAuthRefreshesByClient(clientId);
    return count;
  });
  return json({ ok: true, revokedTokens });
}

export async function setupDeleteBot(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const clientId = body.clientId;
  if (typeof clientId !== "string" || clientId.length === 0) return json({ error: "clientId is required" }, 400);
  if (!host.store.getMcpOAuthClient(clientId)) return json({ error: "client not found" }, 404);
  const removed = host.store.transaction(() => {
    const revokedTokens = host.store.revokeMcpOAuthTokensByClient(clientId);
    host.store.revokeMcpOAuthRefreshesByClient(clientId);
    host.store.deleteMcpOAuthClient(clientId);
    const channels = host.store.getExtraChannels();
    const kept = channels.filter((channel) => channel.ownerClientId !== clientId);
    host.store.setExtraChannels(kept);
    return { revokedTokens, deletedChannels: channels.length - kept.length };
  });
  return json({ ok: true, revokedTokens: removed.revokedTokens, deletedChannels: removed.deletedChannels });
}

export function botState(host: SetupApiHost): Array<{
  name: string;
  ownerClientId: string | null;
  configured: boolean;
  needsSecret: boolean;
  host: string;
  pendingWakes: number;
  lastWakeAt: string | null;
  lastDeliveryStatus: string | null;
}> {
  return host.store.getExtraChannels().map((channel) => {
    const view = extraChannelView(channel);
    const summary = host.store.wakeInboxSummary(channel.name);
    return {
      name: channel.name,
      ownerClientId: channel.ownerClientId,
      configured: view.configured,
      needsSecret: !view.configured,
      host: view.webhookHost,
      pendingWakes: summary.pending,
      lastWakeAt: summary.lastAt,
      lastDeliveryStatus: summary.lastStatus,
    };
  });
}

export function oauthClientState(host: SetupApiHost, nowMs: number): Array<{
  clientId: string;
  clientName: string;
  tokenCount: number;
  createdAt: string;
  lastUsedAt: string;
}> {
  host.store.pruneExpiredMcpOAuth(nowMs);
  const activeTokenCounts = new Map<string, number>();
  const latestTokenUse = new Map<string, number>();
  for (const token of host.store.listMcpOAuthTokens()) {
    if (token.expiresAt <= nowMs) continue;
    activeTokenCounts.set(token.clientId, (activeTokenCounts.get(token.clientId) ?? 0) + 1);
    const prev = latestTokenUse.get(token.clientId) ?? 0;
    if (token.lastUsedAt > prev) latestTokenUse.set(token.clientId, token.lastUsedAt);
  }
  return host.store.listMcpOAuthClients().map((client) => ({
    clientId: client.clientId,
    clientName: client.clientName,
    tokenCount: activeTokenCounts.get(client.clientId) ?? 0,
    createdAt: new Date(client.createdAt).toISOString(),
    lastUsedAt: new Date(Math.max(client.lastUsedAt, latestTokenUse.get(client.clientId) ?? 0)).toISOString(),
  }));
}
