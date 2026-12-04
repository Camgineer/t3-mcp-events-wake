import { isHttpsNoUserinfo } from "./auth-crypto.ts";
import {
  isChannelConfigured,
  isReceiverKind,
  normalizeNtfyUrl,
  normalizeWebhookSecret,
  type ChannelConfig,
  type ReceiverKind,
} from "./channels.ts";

export const EXTRA_CHANNELS_META = "setup:extra_channels";
export const MAX_EXTRA_CHANNELS = 16;
export const MAX_CHANNEL_ROUTING_RULES = 16;
export const MAX_CHANNEL_RULE_LENGTH = 128;
export const EXTRA_CHANNEL_NAME = /^[a-zA-Z0-9._-]{1,64}$/;
export const CONTEXT_TEXT_MAX = 200;

export type ExtraChannel = {
  id: string;
  name: string;
  kind: ReceiverKind;
  url: string;
  secret: string;
  chatId?: string;
  conversationId?: string;
  sessionId?: string;
  replyTo?: string;
  fanOut: boolean;
  projectIds?: string[];
  titlePrefixes?: string[];
  ownerClientId: string | null;
};

export type ExtraChannelView = {
  id: string;
  name: string;
  kind: ReceiverKind;
  fanOut: boolean;
  configured: boolean;
  secretSet: boolean;
  chatIdSet: boolean;
  mcpPath: string;
  projectIds: string[];
  titlePrefixes: string[];
  webhookHost: string;
  ownerClientId: string | null;
};

export type PrepareExtraChannelOptions = {
  allowPendingSecret?: boolean;
  ownerClientId?: string | null;
  restrictOwner?: boolean;
};

export function sanitizeChannelName(raw: string): string {
  const cleaned = raw
    .normalize("NFKC")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 64);
  if (EXTRA_CHANNEL_NAME.test(cleaned)) return cleaned;
  return "bot";
}

export function uniqueChannelName(base: string, existing: readonly { name: string }[]): string {
  const root = sanitizeChannelName(base);
  if (!existing.some((item) => item.name === root)) return root;
  for (let index = 2; index <= MAX_EXTRA_CHANNELS + 2; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${root.slice(0, 64 - suffix.length)}${suffix}`;
    if (EXTRA_CHANNEL_NAME.test(candidate) && !existing.some((item) => item.name === candidate)) return candidate;
  }
  return "bot";
}

export function extraChannelView(channel: ExtraChannel): ExtraChannelView {
  return {
    id: channel.id,
    name: channel.name,
    kind: channel.kind,
    fanOut: channel.fanOut === true,
    configured: isChannelConfigured(channelConfig(channel)),
    secretSet: channel.secret.trim().length > 0,
    chatIdSet: (channel.chatId ?? "").trim().length > 0,
    mcpPath: `/mcp/${encodeURIComponent(channel.name)}`,
    projectIds: channel.projectIds ? [...channel.projectIds] : [],
    titlePrefixes: channel.titlePrefixes ? [...channel.titlePrefixes] : [],
    webhookHost: webhookHost(channel.url),
    ownerClientId: channel.ownerClientId ?? null,
  };
}

export function parseExtraChannels(raw: string | null): ExtraChannel[] {
  if (raw === null || raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const channels: ExtraChannel[] = [];
  for (const item of parsed) {
    const channel = asExtraChannel(item);
    if (!channel) continue;
    if (channels.some((existing) => existing.name === channel.name || existing.id === channel.id)) continue;
    channels.push(channel);
    if (channels.length >= MAX_EXTRA_CHANNELS) break;
  }
  return channels;
}

export function prepareExtraChannel(
  body: Record<string, unknown>,
  existing: readonly ExtraChannel[],
  newId: string,
  options?: PrepareExtraChannelOptions,
): { ok: true; channels: ExtraChannel[]; channel: ExtraChannel } | { ok: false; error: string } {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!EXTRA_CHANNEL_NAME.test(name)) return { ok: false, error: "invalid name" };
  const previous = existing.find((channel) => channel.name === name);
  const callerOwner = ownerId(options?.ownerClientId);
  if (options?.restrictOwner === true && previous && (previous.ownerClientId ?? null) !== callerOwner) {
    return { ok: false, error: "channel owned by another client" };
  }
  if (body.kind !== undefined && !isReceiverKind(body.kind)) return { ok: false, error: "invalid kind" };
  const kind = body.kind === undefined ? previous?.kind : body.kind;
  if (!isReceiverKind(kind)) return { ok: false, error: "invalid kind" };
  if (body.fanOut !== undefined && typeof body.fanOut !== "boolean") {
    return { ok: false, error: "fanOut must be a boolean" };
  }
  const fanOut = typeof body.fanOut === "boolean" ? body.fanOut : (previous?.fanOut ?? true);
  const urlField = readString(body, ["url", "webhookUrl"]);
  const secretField = readString(body, ["secret", "webhookSecret"]);
  const chatField = readString(body, ["chatId"]);
  if (urlField.invalid) return { ok: false, error: "webhookUrl must be https" };
  if (secretField.invalid) return { ok: false, error: "webhookSecret must be a non-empty string" };
  if (chatField.invalid) return { ok: false, error: "chatId must be a string" };
  const normalized = normalizeFields(
    kind,
    urlField,
    secretField,
    chatField,
    previous,
    options?.allowPendingSecret === true,
  );
  if (!normalized.ok) return normalized;
  const projectIds = readRoutingRules(body, "projectIds", previous?.projectIds);
  if (!projectIds.ok) return projectIds;
  const titlePrefixes = readRoutingRules(body, "titlePrefixes", previous?.titlePrefixes);
  if (!titlePrefixes.ok) return titlePrefixes;
  const conversationId = readContext(body, "conversationId", previous?.conversationId);
  if (!conversationId.ok) return conversationId;
  const sessionId = readContext(body, "sessionId", previous?.sessionId);
  if (!sessionId.ok) return sessionId;
  const replyTo = readContext(body, "replyTo", previous?.replyTo);
  if (!replyTo.ok) return replyTo;
  if (!previous && existing.length >= MAX_EXTRA_CHANNELS) return { ok: false, error: "too many channels" };
  const channel: ExtraChannel = {
    id: previous?.id ?? newId,
    name,
    kind,
    url: normalized.url,
    secret: normalized.secret,
    fanOut,
    ...(normalized.chatId ? { chatId: normalized.chatId } : {}),
    ...(conversationId.value ? { conversationId: conversationId.value } : {}),
    ...(sessionId.value ? { sessionId: sessionId.value } : {}),
    ...(replyTo.value ? { replyTo: replyTo.value } : {}),
    ...(projectIds.values ? { projectIds: projectIds.values } : {}),
    ...(titlePrefixes.values ? { titlePrefixes: titlePrefixes.values } : {}),
    ownerClientId: previous ? (previous.ownerClientId ?? null) : options?.restrictOwner === true ? callerOwner : null,
  };
  const channels = previous
    ? existing.map((item) => (item.name === name ? channel : item))
    : [...existing, channel];
  return { ok: true, channels, channel };
}

export function removeExtraChannel(
  existing: readonly ExtraChannel[],
  body: Record<string, unknown>,
): { ok: true; channels: ExtraChannel[] } | { ok: false; error: string; status: 400 | 404 } {
  const hasId = Object.prototype.hasOwnProperty.call(body, "id");
  const hasName = Object.prototype.hasOwnProperty.call(body, "name");
  if (!hasId && !hasName) return { ok: false, error: "id or name is required", status: 400 };
  if (hasId && (typeof body.id !== "string" || body.id.length === 0)) {
    return { ok: false, error: "id must be a string", status: 400 };
  }
  if (hasName && (typeof body.name !== "string" || body.name.length === 0)) {
    return { ok: false, error: "name must be a string", status: 400 };
  }
  const id = typeof body.id === "string" ? body.id : undefined;
  const name = typeof body.name === "string" ? body.name : undefined;
  const channels = existing.filter((channel) => {
    if (id && name) return channel.id !== id && channel.name !== name;
    if (id) return channel.id !== id;
    return channel.name !== name;
  });
  if (channels.length === existing.length) return { ok: false, error: "not found", status: 404 };
  return { ok: true, channels };
}

export function matchExtraChannelTarget(
  channels: readonly ExtraChannel[],
  input: { projectId: string | null; title: string | null },
): string | undefined {
  const projectId = input.projectId?.trim() ?? "";
  if (projectId.length > 0) {
    for (const channel of channels) {
      if (!isChannelConfigured(channelConfig(channel))) continue;
      if (channel.projectIds?.includes(projectId)) return channel.name;
    }
  }
  const title = input.title?.trim() ?? "";
  if (title.length > 0) {
    const haystack = title.toLowerCase();
    for (const channel of channels) {
      if (!isChannelConfigured(channelConfig(channel))) continue;
      for (const prefix of channel.titlePrefixes ?? []) {
        if (prefix.length === 0) continue;
        if (haystack.startsWith(prefix.toLowerCase())) return channel.name;
      }
    }
  }
  return undefined;
}

function channelConfig(channel: ExtraChannel): ChannelConfig {
  return {
    kind: channel.kind,
    url: channel.url,
    secret: channel.secret,
    ...(channel.chatId ? { chatId: channel.chatId } : {}),
  };
}

function asExtraChannel(value: unknown): ExtraChannel | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.length === 0 || record.id.length > 128) return undefined;
  if (typeof record.name !== "string" || !EXTRA_CHANNEL_NAME.test(record.name)) return undefined;
  if (!isReceiverKind(record.kind)) return undefined;
  if (typeof record.url !== "string" || typeof record.secret !== "string") return undefined;
  if (record.chatId !== undefined && typeof record.chatId !== "string") return undefined;
  if (typeof record.fanOut !== "boolean") return undefined;
  const projectIds = storedRoutingRules(record.projectIds);
  const titlePrefixes = storedRoutingRules(record.titlePrefixes);
  const channel: ExtraChannel = {
    id: record.id,
    name: record.name,
    kind: record.kind,
    url: record.url,
    secret: record.secret,
    fanOut: record.fanOut,
    ownerClientId: ownerId(record.ownerClientId),
  };
  const chatId = storedContext(record.chatId);
  const conversationId = storedContext(record.conversationId);
  const sessionId = storedContext(record.sessionId);
  const replyTo = storedContext(record.replyTo);
  if (chatId) channel.chatId = chatId;
  if (conversationId) channel.conversationId = conversationId;
  if (sessionId) channel.sessionId = sessionId;
  if (replyTo) channel.replyTo = replyTo;
  if (projectIds) channel.projectIds = projectIds;
  if (titlePrefixes) channel.titlePrefixes = titlePrefixes;
  return channel;
}

function stripControls(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]/g, "");
}

function storedContext(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = stripControls(value).trim();
  if (cleaned.length === 0 || cleaned.length > 512) return undefined;
  return cleaned;
}

function readContext(
  body: Record<string, unknown>,
  key: "conversationId" | "sessionId" | "replyTo",
  previous: string | undefined,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (!Object.prototype.hasOwnProperty.call(body, key)) return { ok: true, value: previous };
  const raw = body[key];
  if (typeof raw !== "string") return { ok: false, error: `${key} must be a string` };
  const cleaned = stripControls(raw).trim();
  if (cleaned.length > CONTEXT_TEXT_MAX) return { ok: false, error: `${key} exceeds ${CONTEXT_TEXT_MAX} characters` };
  return { ok: true, value: cleaned.length > 0 ? cleaned : undefined };
}

function ownerId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return null;
  return trimmed;
}

function webhookHost(url: string): string {
  if (url.trim().length === 0) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

type RoutingKey = "projectIds" | "titlePrefixes";

function storedRoutingRules(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === "string") parts.push(item);
  }
  const normalized = normalizeRoutingParts(parts, "projectIds", false);
  if (!normalized.ok || normalized.values.length === 0) return undefined;
  return normalized.values;
}

function readRoutingRules(
  body: Record<string, unknown>,
  key: RoutingKey,
  previous: readonly string[] | undefined,
): { ok: true; values: string[] | undefined } | { ok: false; error: string } {
  if (body[key] === undefined) {
    return { ok: true, values: previous && previous.length > 0 ? [...previous] : undefined };
  }
  const parsed = routingParts(body[key], key);
  if (!parsed.ok) return parsed;
  const normalized = normalizeRoutingParts(parsed.parts, key, true);
  if (!normalized.ok) return normalized;
  return { ok: true, values: normalized.values.length > 0 ? normalized.values : undefined };
}

function routingParts(
  value: unknown,
  key: RoutingKey,
): { ok: true; parts: string[] } | { ok: false; error: string } {
  const error = `${key} must be a string or string array`;
  if (typeof value === "string") return { ok: true, parts: value.split(/[,\r\n]+/) };
  if (!Array.isArray(value)) return { ok: false, error };
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return { ok: false, error };
    parts.push(item);
  }
  return { ok: true, parts };
}

function normalizeRoutingParts(
  parts: readonly string[],
  key: RoutingKey,
  strict: boolean,
): { ok: true; values: string[] } | { ok: false; error: string } {
  const values: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    if (strict && trimmed.length > MAX_CHANNEL_RULE_LENGTH) {
      return { ok: false, error: `${key} entry exceeds ${MAX_CHANNEL_RULE_LENGTH} characters` };
    }
    seen.add(trimmed);
    values.push(trimmed);
    if (!strict && values.length >= MAX_CHANNEL_ROUTING_RULES) break;
  }
  if (strict && values.length > MAX_CHANNEL_ROUTING_RULES) {
    return { ok: false, error: `too many ${key}` };
  }
  return { ok: true, values };
}

type StringField = { present: boolean; value?: string; invalid: boolean };

function readString(body: Record<string, unknown>, keys: readonly string[]): StringField {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = body[key];
    if (typeof value !== "string") return { present: true, invalid: true };
    return { present: true, value, invalid: false };
  }
  return { present: false, invalid: false };
}

function normalizeFields(
  kind: ReceiverKind,
  urlField: StringField,
  secretField: StringField,
  chatField: StringField,
  previous: ExtraChannel | undefined,
  allowPendingSecret: boolean,
): { ok: true; url: string; secret: string; chatId?: string } | { ok: false; error: string } {
  const sameKind = previous !== undefined && previous.kind === kind;
  const prevUrl = sameKind && previous ? previous.url : "";
  const prevSecret = sameKind && previous ? previous.secret : "";
  const prevChat = sameKind && previous ? (previous.chatId ?? "") : "";
  const kindChanged = previous !== undefined && previous.kind !== kind;
  if (kind === "telegram") {
    let secret = prevSecret;
    if (secretField.present) {
      const normalized = normalizeWebhookSecret(secretField.value ?? "");
      if (normalized.length === 0) return { ok: false, error: "webhookSecret must be a non-empty string" };
      secret = normalized;
    }
    let chatId = prevChat;
    if (chatField.present) {
      const trimmed = stripControls(chatField.value ?? "").trim();
      if (trimmed.length === 0) return { ok: false, error: "chatId is required" };
      if (trimmed.length > CONTEXT_TEXT_MAX) return { ok: false, error: `chatId exceeds ${CONTEXT_TEXT_MAX} characters` };
      chatId = trimmed;
    }
    const chatChanged = previous !== undefined && chatId !== (previous.chatId ?? "");
    if ((kindChanged || chatChanged) && !secretField.present) secret = "";
    if (chatId.length === 0) return { ok: false, error: "chatId is required" };
    if (secret.length === 0) {
      const bindingChanged = previous !== undefined && (kindChanged || chatChanged);
      if (allowPendingSecret || bindingChanged) return { ok: true, url: "", secret, chatId };
      return { ok: false, error: "webhookSecret must be a non-empty string" };
    }
    return { ok: true, url: "", secret, chatId };
  }
  let url = prevUrl;
  if (urlField.present && (urlField.value ?? "").trim().length > 0) {
    const raw = urlField.value ?? "";
    if (kind === "ntfy") {
      const normalized = normalizeNtfyUrl(raw);
      if (!normalized) return { ok: false, error: "webhookUrl must be https" };
      url = normalized;
    } else {
      const trimmed = raw.trim();
      if (!isHttpsNoUserinfo(trimmed)) return { ok: false, error: "webhookUrl must be https" };
      url = trimmed;
    }
  }
  let secret = prevSecret;
  if (secretField.present) {
    const normalized = normalizeWebhookSecret(secretField.value ?? "");
    if (kind === "bearer" && normalized.length === 0) {
      return { ok: false, error: "webhookSecret must be a non-empty string" };
    }
    secret = normalized;
  }
  let chatId = prevChat;
  if (chatField.present) {
    const trimmed = stripControls(chatField.value ?? "").trim();
    if (trimmed.length > CONTEXT_TEXT_MAX) return { ok: false, error: `chatId exceeds ${CONTEXT_TEXT_MAX} characters` };
    chatId = trimmed;
  }
  const urlChanged = previous !== undefined && url !== previous.url;
  if ((kindChanged || urlChanged) && !secretField.present) secret = "";
  const channel: ChannelConfig = { kind, url, secret };
  const bindingChanged = previous !== undefined && (kindChanged || urlChanged);
  const withChat = (value: { ok: true; url: string; secret: string }) =>
    chatId.length > 0 ? { ...value, chatId } : value;
  if (kind === "bearer" && secret.length === 0 && (allowPendingSecret || bindingChanged)) {
    if (isHttpsNoUserinfo(url)) return withChat({ ok: true, url, secret });
    return { ok: false, error: "webhookUrl must be https" };
  }
  if (!isChannelConfigured(channel)) {
    if (kind === "bearer" && secret.length === 0) return { ok: false, error: "webhookSecret must be a non-empty string" };
    return { ok: false, error: "webhookUrl must be https" };
  }
  return withChat({ ok: true, url, secret });
}
