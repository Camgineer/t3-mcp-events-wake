import { isHttpsNoUserinfo, randomHex } from "./auth-crypto.ts";
import {
  isChannelConfigured,
  isReceiverKind,
  normalizeNtfyUrl,
  normalizeT3McpUrl,
  normalizeWebhookSecret,
  type ChannelConfig,
  type ReceiverKind,
} from "./channels.ts";
import { extraChannelView, prepareExtraChannel, removeExtraChannel } from "./extra-channels.ts";
import type { SetupApiHost } from "./setup-api.ts";
import type { SetupOverrides } from "./sql-store.ts";
import { json, readJson } from "./worker-util.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function setupT3(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const rawT3 = typeof body.t3McpUrl === "string" ? body.t3McpUrl : "";
  const t3McpUrl = normalizeT3McpUrl(rawT3);
  if (!t3McpUrl) return json({ error: "t3McpUrl must be https" }, 400);
  if (Object.prototype.hasOwnProperty.call(body, "autoEnrollAll") && typeof body.autoEnrollAll !== "boolean") {
    return json({ error: "autoEnrollAll must be a boolean" }, 400);
  }
  let environmentId: string | undefined;
  if (body.environmentId !== undefined && body.environmentId !== null && body.environmentId !== "") {
    if (typeof body.environmentId !== "string" || !UUID.test(body.environmentId)) {
      return json({ error: "environmentId must be a UUID" }, 400);
    }
    environmentId = body.environmentId;
  }
  const patch: SetupOverrides = { t3McpUrl };
  if (typeof body.autoEnrollAll === "boolean") patch.autoEnrollAll = body.autoEnrollAll ? "true" : "false";
  if (environmentId) patch.environmentId = environmentId;
  host.store.setSetupOverrides(patch);
  const response: { ok: true; oauthStartUrl: "/oauth/start"; t3McpUrl?: string } = {
    ok: true,
    oauthStartUrl: "/oauth/start",
  };
  if (t3McpUrl !== rawT3.trim()) response.t3McpUrl = t3McpUrl;
  return json(response);
}

export async function setupWebhook(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  if (body.kind !== undefined && !isReceiverKind(body.kind)) return json({ error: "invalid kind" }, 400);
  if (body.chatId !== undefined && typeof body.chatId !== "string") return json({ error: "chatId must be a string" }, 400);
  const saved = host.store.getSetupOverrides();
  const kind: ReceiverKind = body.kind === undefined ? (saved.webhookKind ?? "bearer") : body.kind;
  if (kind === "bearer") return saveBearerWebhook(host, body);
  return savePresetWebhook(host, body, kind, saved);
}

async function saveBearerWebhook(host: SetupApiHost, body: Record<string, unknown>): Promise<Response> {
  const current = host.live();
  const already = current.webhookUrl.length > 0 && current.webhookSecret.length > 0;
  const urlField = typeof body.webhookUrl === "string" ? body.webhookUrl.trim() : undefined;
  const secretField = typeof body.webhookSecret === "string" ? normalizeWebhookSecret(body.webhookSecret) : undefined;
  if (urlField !== undefined && urlField.length > 0 && !isHttpsNoUserinfo(urlField)) {
    return json({ error: "webhookUrl must be https" }, 400);
  }
  if (secretField !== undefined && secretField.length === 0) {
    return json({ error: "webhookSecret must be a non-empty string" }, 400);
  }
  const nextUrl = urlField && urlField.length > 0 ? urlField : undefined;
  const nextSecret = secretField && secretField.length > 0 ? secretField : undefined;
  if (!nextUrl && !current.webhookUrl) return json({ error: "webhookUrl must be https" }, 400);
  if (!nextSecret && current.webhookSecret.length === 0) {
    return json({ error: "webhookSecret must be a non-empty string" }, 400);
  }
  if (!already && (!nextUrl || !nextSecret)) {
    return json({ error: "webhookUrl and webhookSecret are required" }, 400);
  }
  const patch: SetupOverrides = { webhookKind: "bearer" };
  if (nextUrl) patch.webhookUrl = nextUrl;
  if (nextSecret) patch.webhookSecret = nextSecret;
  host.store.setSetupOverrides(patch);
  return finishWebhookSave(host, body.test === true);
}

async function savePresetWebhook(
  host: SetupApiHost,
  body: Record<string, unknown>,
  kind: Exclude<ReceiverKind, "bearer">,
  saved: SetupOverrides,
): Promise<Response> {
  const current = host.live();
  const rawUrl = typeof body.webhookUrl === "string" ? body.webhookUrl : undefined;
  const rawSecret = typeof body.webhookSecret === "string" ? body.webhookSecret : undefined;
  const rawChat = typeof body.chatId === "string" ? body.chatId : undefined;
  let nextUrl: string | undefined;
  if (rawUrl !== undefined && rawUrl.trim().length > 0 && kind !== "telegram") {
    if (kind === "ntfy") {
      const normalized = normalizeNtfyUrl(rawUrl);
      if (!normalized) return json({ error: "webhookUrl must be https" }, 400);
      nextUrl = normalized;
    } else {
      const trimmed = rawUrl.trim();
      if (!isHttpsNoUserinfo(trimmed)) return json({ error: "webhookUrl must be https" }, 400);
      nextUrl = trimmed;
    }
  }
  let nextSecret: string | undefined;
  if (rawSecret !== undefined) {
    const normalized = normalizeWebhookSecret(rawSecret);
    if (normalized.length === 0) {
      if (kind === "telegram") return json({ error: "webhookSecret must be a non-empty string" }, 400);
    } else {
      nextSecret = normalized;
    }
  }
  let nextChat: string | undefined;
  if (rawChat !== undefined) {
    const trimmed = rawChat.trim();
    if (trimmed.length === 0) {
      if (kind === "telegram") return json({ error: "chatId is required" }, 400);
    } else {
      nextChat = trimmed;
    }
  }
  const kindChanged = (saved.webhookKind ?? "bearer") !== kind;
  const existingUrl = kindChanged ? "" : (saved.webhookUrl ?? "");
  const existingSecret = kindChanged ? "" : (saved.webhookSecret ?? "");
  const existingChat = kindChanged ? "" : (saved.webhookChatId ?? "");
  const secret = nextSecret ?? existingSecret;
  const chatId = nextChat ?? existingChat;
  const channelUrl = nextUrl ?? (kind === "ntfy" ? (normalizeNtfyUrl(existingUrl) ?? existingUrl) : existingUrl);
  const channel: ChannelConfig = {
    kind,
    url: channelUrl,
    secret,
    ...(chatId.length > 0 ? { chatId } : {}),
  };
  if (!isChannelConfigured(channel)) {
    if (kind === "telegram") {
      if (channel.secret.trim().length === 0) return json({ error: "webhookSecret must be a non-empty string" }, 400);
      return json({ error: "chatId is required" }, 400);
    }
    return json({ error: "webhookUrl must be https" }, 400);
  }
  const patch: SetupOverrides = { webhookKind: kind };
  if (nextUrl) patch.webhookUrl = nextUrl;
  else if (kindChanged) patch.webhookUrl = "";
  if (kind === "telegram") {
    if (nextSecret) patch.webhookSecret = nextSecret;
    if (nextChat) patch.webhookChatId = nextChat;
  } else if (nextSecret) {
    patch.webhookSecret = nextSecret;
  } else if (kindChanged) {
    patch.webhookSecret = "";
  }
  if (kindChanged && kind !== "telegram") patch.webhookChatId = "";
  host.store.setSetupOverrides(patch);
  return finishWebhookSave(host, body.test === true);
}

async function finishWebhookSave(host: SetupApiHost, test: boolean): Promise<Response> {
  if (!test) return json({ ok: true });
  const result = await host.deliverPing(null);
  const ping: { outcome: "accepted" | "failed"; status?: number } = {
    outcome: result.outcome === "accepted" ? "accepted" : "failed",
  };
  if (result.outcome === "failed" && result.status !== undefined) ping.status = result.status;
  return json({ ok: true, ping });
}

export async function setupProxy(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  if (typeof body.enableMcpProxy !== "boolean") return json({ error: "enableMcpProxy must be a boolean" }, 400);
  if (body.denyTools !== undefined) {
    if (!Array.isArray(body.denyTools) || body.denyTools.some((item) => typeof item !== "string")) {
      return json({ error: "denyTools must be an array of strings" }, 400);
    }
  }
  if (body.rotateSecret !== undefined && typeof body.rotateSecret !== "boolean") {
    return json({ error: "rotateSecret must be a boolean" }, 400);
  }
  const denyTools = Array.isArray(body.denyTools)
    ? [...new Set(body.denyTools.map((item) => item.trim()).filter((item) => item.length > 0))]
    : undefined;
  const saved = host.store.getSetupOverrides();
  const envSecret = host.config.mcpProxySecret;
  const envIsAdminFallback =
    envSecret.length > 0 && envSecret === host.config.adminSecret && host.config.enableMcpProxy === false;
  const existingDedicated = (saved.mcpProxySecret?.length ?? 0) > 0 || (envSecret.length > 0 && !envIsAdminFallback);
  const patch: SetupOverrides = { enableMcpProxy: body.enableMcpProxy };
  if (denyTools) patch.mcpProxyDenyTools = denyTools;
  let generated: string | undefined;
  if ((body.enableMcpProxy && !existingDedicated) || body.rotateSecret === true) {
    generated = randomHex(32);
    patch.mcpProxySecret = generated;
  }
  host.store.setSetupOverrides(patch);
  if (!generated) return json({ ok: true });
  const base = host.live().publicBaseUrl.replace(/\/+$/, "");
  return json({ ok: true, generatedSecret: generated, mcpUrl: `${base}/mcp` });
}

export async function setupChannels(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const prepared = prepareExtraChannel(body, host.store.getExtraChannels(), randomHex(16));
  if (!prepared.ok) return json({ error: prepared.error }, 400);
  host.store.setExtraChannels(prepared.channels);
  const channel = extraChannelView(prepared.channel);
  if (body.test !== true) return json({ ok: true, channel });
  const result = await host.deliverPing(prepared.channel.name);
  const ping: { outcome: "accepted" | "failed" | "unresolved"; status?: number } = { outcome: result.outcome };
  if (result.outcome === "failed" && result.status !== undefined) ping.status = result.status;
  return json({ ok: true, channel, ping });
}

export async function setupChannelsDelete(host: SetupApiHost, request: Request): Promise<Response> {
  const body = await readJson(request);
  if (!body) return json({ error: "invalid json" }, 400);
  const removed = removeExtraChannel(host.store.getExtraChannels(), body);
  if (!removed.ok) return json({ error: removed.error }, removed.status);
  host.store.setExtraChannels(removed.channels);
  return json({ ok: true });
}
