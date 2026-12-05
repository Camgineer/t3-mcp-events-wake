import assert from "node:assert/strict";
import test from "node:test";

import {
  extraChannelView,
  matchExtraChannelTarget,
  MAX_CHANNEL_ROUTING_RULES,
  MAX_CHANNEL_RULE_LENGTH,
  parseExtraChannels,
  prepareExtraChannel,
  type ExtraChannel,
} from "../src/cf/extra-channels.ts";

const HOOK = "https://alpha.example/hook";
const TOKEN = "token-alpha";

function bearer(name: string, overrides: Partial<ExtraChannel> = {}): ExtraChannel {
  return {
    id: overrides.id ?? `id-${name}`,
    name,
    kind: overrides.kind ?? "bearer",
    url: overrides.url ?? HOOK,
    secret: overrides.secret ?? TOKEN,
    fanOut: overrides.fanOut ?? false,
    ownerClientId: overrides.ownerClientId ?? null,
    ...(overrides.chatId ? { chatId: overrides.chatId } : {}),
    ...(overrides.projectIds ? { projectIds: overrides.projectIds } : {}),
    ...(overrides.titlePrefixes ? { titlePrefixes: overrides.titlePrefixes } : {}),
  };
}

function prepare(body: Record<string, unknown>, existing: readonly ExtraChannel[] = []) {
  return prepareExtraChannel({ kind: "bearer", url: HOOK, secret: TOKEN, ...body }, existing, "id-new");
}

function expectChannel(result: ReturnType<typeof prepareExtraChannel>): ExtraChannel {
  if (!result.ok) assert.fail(result.error);
  return result.channel;
}

test("routing rule limits are fixed", () => {
  assert.equal(MAX_CHANNEL_ROUTING_RULES, 16);
  assert.equal(MAX_CHANNEL_RULE_LENGTH, 128);
});

test("legacy extra channel JSON without routing rules parses and views as empty arrays", () => {
  const raw = JSON.stringify([
    {
      id: "id-alpha",
      name: "bot-alpha",
      kind: "bearer",
      url: HOOK,
      secret: TOKEN,
      fanOut: true,
    },
  ]);
  const channels = parseExtraChannels(raw);
  assert.equal(channels.length, 1);
  const channel = channels[0];
  assert.ok(channel);
  assert.equal(channel.projectIds, undefined);
  assert.equal(channel.titlePrefixes, undefined);
  assert.equal(channel.ownerClientId, null);
  assert.equal(Object.prototype.hasOwnProperty.call(channel, "projectIds"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(channel, "titlePrefixes"), false);
  assert.deepEqual(extraChannelView(channel).projectIds, []);
  assert.deepEqual(extraChannelView(channel).titlePrefixes, []);
  const roundTrip = JSON.parse(JSON.stringify(channel)) as Record<string, unknown>;
  assert.equal(roundTrip.projectIds, undefined);
  assert.equal(roundTrip.titlePrefixes, undefined);
});

test("parseExtraChannels sanitizes routing arrays and tolerates malformed rule fields", () => {
  const noisy = [
    " proj-alpha-0 ",
    "",
    "proj-alpha-0",
    4,
    null,
    ...Array.from({ length: 20 }, (_, index) => `proj-alpha-${index}`),
  ];
  const raw = JSON.stringify([
    {
      id: "id-alpha",
      name: "bot-alpha",
      kind: "bearer",
      url: HOOK,
      secret: TOKEN,
      fanOut: false,
      projectIds: noisy,
      titlePrefixes: [" [alpha] ", "", "[alpha]", " [beta] "],
    },
    {
      id: "id-beta",
      name: "bot-beta",
      kind: "bearer",
      url: HOOK,
      secret: TOKEN,
      fanOut: true,
      projectIds: "proj-alpha",
      titlePrefixes: { prefix: "[alpha]" },
    },
  ]);
  const channels = parseExtraChannels(raw);
  assert.equal(channels.length, 2);
  const alpha = channels[0];
  const beta = channels[1];
  assert.ok(alpha);
  assert.ok(beta);
  assert.deepEqual(
    alpha.projectIds,
    Array.from({ length: MAX_CHANNEL_ROUTING_RULES }, (_, index) => `proj-alpha-${index}`),
  );
  assert.deepEqual(alpha.titlePrefixes, ["[alpha]", "[beta]"]);
  assert.equal(beta.projectIds, undefined);
  assert.equal(beta.titlePrefixes, undefined);
  assert.deepEqual(extraChannelView(beta).projectIds, []);
  assert.deepEqual(extraChannelView(beta).titlePrefixes, []);
});

test("prepareExtraChannel accepts arrays and comma or newline strings", () => {
  const channel = expectChannel(
    prepare({
      name: "bot-alpha",
      projectIds: [" proj-alpha ", "", "proj-alpha", "proj-beta"],
      titlePrefixes: " [alpha] , [alpha]\n[beta] ",
    }),
  );
  assert.deepEqual(channel.projectIds, ["proj-alpha", "proj-beta"]);
  assert.deepEqual(channel.titlePrefixes, ["[alpha]", "[beta]"]);
  const view = extraChannelView(channel);
  assert.deepEqual(view.projectIds, ["proj-alpha", "proj-beta"]);
  assert.deepEqual(view.titlePrefixes, ["[alpha]", "[beta]"]);
  assert.equal(view.configured, true);
});

test("prepareExtraChannel keeps routing rules on partial update and clears them on blank input", () => {
  const created = expectChannel(
    prepare({
      name: "bot-alpha",
      fanOut: true,
      projectIds: ["proj-alpha", "proj-beta"],
      titlePrefixes: ["[alpha]", "[beta]"],
    }),
  );
  const kept = expectChannel(prepare({ name: "bot-alpha", fanOut: false }, [created]));
  assert.equal(kept.id, created.id);
  assert.equal(kept.fanOut, false);
  assert.equal(kept.url, HOOK);
  assert.equal(kept.secret, TOKEN);
  assert.deepEqual(kept.projectIds, ["proj-alpha", "proj-beta"]);
  assert.deepEqual(kept.titlePrefixes, ["[alpha]", "[beta]"]);

  const clearedIds = expectChannel(prepare({ name: "bot-alpha", projectIds: "" }, [kept]));
  assert.equal(clearedIds.projectIds, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(clearedIds, "projectIds"), false);
  assert.deepEqual(clearedIds.titlePrefixes, ["[alpha]", "[beta]"]);
  assert.deepEqual(extraChannelView(clearedIds).projectIds, []);

  const clearedPrefixes = expectChannel(prepare({ name: "bot-alpha", titlePrefixes: [] }, [clearedIds]));
  assert.equal(clearedPrefixes.titlePrefixes, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(clearedPrefixes, "titlePrefixes"), false);
  assert.deepEqual(extraChannelView(clearedPrefixes).titlePrefixes, []);

  const blankLists = expectChannel(
    prepare({ name: "bot-beta", projectIds: [], titlePrefixes: " \n, " }),
  );
  assert.equal(blankLists.projectIds, undefined);
  assert.equal(blankLists.titlePrefixes, undefined);
});

test("prepareExtraChannel rejects invalid routing rule types, counts, and lengths", () => {
  const typeCases: Array<[Record<string, unknown>, string]> = [
    [{ name: "bot-alpha", projectIds: 1 }, "projectIds must be a string or string array"],
    [{ name: "bot-alpha", projectIds: null }, "projectIds must be a string or string array"],
    [{ name: "bot-alpha", projectIds: { id: "proj-alpha" } }, "projectIds must be a string or string array"],
    [{ name: "bot-alpha", projectIds: ["proj-alpha", 2] }, "projectIds must be a string or string array"],
    [{ name: "bot-alpha", titlePrefixes: false }, "titlePrefixes must be a string or string array"],
    [{ name: "bot-alpha", titlePrefixes: ["[alpha]", null] }, "titlePrefixes must be a string or string array"],
  ];
  for (const [body, error] of typeCases) {
    const result = prepare(body);
    assert.equal(result.ok, false, JSON.stringify(body));
    if (result.ok) continue;
    assert.equal(result.error, error);
  }

  const maxRule = `[alpha]${"x".repeat(MAX_CHANNEL_RULE_LENGTH - "[alpha]".length)}`;
  assert.equal(maxRule.length, MAX_CHANNEL_RULE_LENGTH);
  const accepted = expectChannel(prepare({ name: "bot-alpha", titlePrefixes: [maxRule] }));
  assert.deepEqual(accepted.titlePrefixes, [maxRule]);

  const tooLong = prepare({ name: "bot-alpha", titlePrefixes: `${maxRule}x` });
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) assert.equal(tooLong.error, "titlePrefixes entry exceeds 128 characters");
  const padded = prepare({ name: "bot-alpha", projectIds: `  ${"p".repeat(MAX_CHANNEL_RULE_LENGTH + 4)}  ` });
  assert.equal(padded.ok, false);
  if (!padded.ok) assert.equal(padded.error, "projectIds entry exceeds 128 characters");

  const sixteen = Array.from({ length: MAX_CHANNEL_ROUTING_RULES }, (_, index) => `proj-alpha-${index}`);
  const atCap = expectChannel(
    prepare({
      name: "bot-alpha",
      projectIds: [...sixteen, "proj-alpha-0", "  "],
    }),
  );
  assert.deepEqual(atCap.projectIds, sixteen);

  const tooMany = prepare({
    name: "bot-alpha",
    projectIds: Array.from({ length: MAX_CHANNEL_ROUTING_RULES + 1 }, (_, index) => `proj-alpha-${index}`).join("\n"),
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.equal(tooMany.error, "too many projectIds");
});

test("prepareExtraChannel without routing fields stays compatible", () => {
  const channel = expectChannel(prepare({ name: "bot-alpha", fanOut: true }));
  assert.equal(channel.fanOut, true);
  assert.equal(channel.projectIds, undefined);
  assert.equal(channel.titlePrefixes, undefined);
  assert.deepEqual(extraChannelView(channel).projectIds, []);
  assert.deepEqual(extraChannelView(channel).titlePrefixes, []);
});

test("matchExtraChannelTarget prefers an exact project id over a title prefix", () => {
  const channels = [
    bearer("bot-alpha", { titlePrefixes: ["[alpha]", "[beta]"] }),
    bearer("bot-beta", { projectIds: ["proj-alpha"], titlePrefixes: ["[beta]"] }),
  ];
  assert.equal(
    matchExtraChannelTarget(channels, { projectId: "  proj-alpha  ", title: "[alpha] nightly" }),
    "bot-beta",
  );
  assert.equal(
    matchExtraChannelTarget(channels, { projectId: "proj-alpha-extra", title: "[alpha] nightly" }),
    "bot-alpha",
  );
  assert.equal(
    matchExtraChannelTarget(
      [bearer("bot-alpha", { projectIds: ["proj-alpha"] }), bearer("bot-beta", { projectIds: ["proj-alpha"] })],
      { projectId: "proj-alpha", title: null },
    ),
    "bot-alpha",
  );
});

test("matchExtraChannelTarget matches title prefixes case-insensitively after trimming", () => {
  const channels = [
    bearer("bot-alpha", { titlePrefixes: ["[beta]", "[alpha]"] }),
    bearer("bot-beta", { titlePrefixes: ["[alpha]"] }),
  ];
  assert.equal(matchExtraChannelTarget(channels, { projectId: null, title: "  [ALPHA] nightly" }), "bot-alpha");
  assert.equal(matchExtraChannelTarget(channels, { projectId: "", title: "[alpha]" }), "bot-alpha");
  assert.equal(matchExtraChannelTarget(channels, { projectId: null, title: "nightly [alpha]" }), undefined);
  assert.equal(
    matchExtraChannelTarget(channels, { projectId: "   ", title: "[beta] note" }),
    "bot-alpha",
  );
  assert.equal(matchExtraChannelTarget(channels, { projectId: null, title: "   " }), undefined);
  assert.equal(matchExtraChannelTarget(channels, { projectId: null, title: null }), undefined);
});

test("matchExtraChannelTarget skips unconfigured channels", () => {
  assert.equal(
    matchExtraChannelTarget(
      [
        bearer("bot-alpha", {
          kind: "telegram",
          url: "",
          secret: TOKEN,
          projectIds: ["proj-alpha"],
          titlePrefixes: ["[alpha]"],
        }),
        bearer("bot-beta", { titlePrefixes: ["[alpha]"] }),
      ],
      { projectId: "proj-alpha", title: "[alpha] nightly" },
    ),
    "bot-beta",
  );
  assert.equal(
    matchExtraChannelTarget(
      [
        bearer("bot-alpha", { url: "", secret: "", projectIds: ["proj-alpha"], titlePrefixes: ["[alpha]"] }),
        bearer("bot-beta", { titlePrefixes: ["[beta]"] }),
      ],
      { projectId: "proj-alpha", title: "[alpha] nightly" },
    ),
    undefined,
  );
  assert.equal(
    matchExtraChannelTarget(
      [
        bearer("bot-alpha", { url: "", projectIds: ["proj-alpha"] }),
        bearer("bot-beta", { titlePrefixes: ["[alpha]"] }),
      ],
      { projectId: "proj-alpha", title: "[Alpha] nightly" },
    ),
    "bot-beta",
  );
  assert.equal(matchExtraChannelTarget([], { projectId: "proj-alpha", title: "[alpha]" }), undefined);
  assert.equal(
    matchExtraChannelTarget([bearer("bot-alpha", { projectIds: ["proj-beta"] })], {
      projectId: "proj-alpha",
      title: "other",
    }),
    undefined,
  );
});

test("changing the webhook binding without a new secret clears the saved secret", () => {
  const created = expectChannel(prepare({ name: "bot-alpha" }));
  const moved = prepareExtraChannel(
    { name: "bot-alpha", kind: "bearer", webhookUrl: "https://other.example/hook/path?token=1" },
    [created],
    "id-moved",
  );
  const movedChannel = expectChannel(moved);
  assert.equal(movedChannel.secret, "");
  assert.equal(movedChannel.url, "https://other.example/hook/path?token=1");
  assert.equal(extraChannelView(movedChannel).webhookHost, "other.example");
  assert.equal(extraChannelView(movedChannel).configured, false);

  const sameUrl = expectChannel(
    prepareExtraChannel({ name: "bot-alpha", fanOut: true }, [created], "id-same"),
  );
  assert.equal(sameUrl.secret, TOKEN);
  assert.equal(sameUrl.url, HOOK);

  const blankSecret = prepareExtraChannel({ name: "bot-alpha", webhookSecret: "" }, [created], "id-blank");
  assert.equal(blankSecret.ok, false);
  if (!blankSecret.ok) assert.equal(blankSecret.error, "webhookSecret must be a non-empty string");

  const kindChange = expectChannel(
    prepareExtraChannel(
      { name: "bot-alpha", kind: "ntfy", webhookUrl: "https://ntfy.example/desk" },
      [created],
      "id-kind",
    ),
  );
  assert.equal(kindChange.kind, "ntfy");
  assert.equal(kindChange.secret, "");

  const telegram = expectChannel(
    prepareExtraChannel(
      { name: "bot-tg", kind: "telegram", chatId: "100", webhookSecret: "tg-secret" },
      [],
      "id-tg",
    ),
  );
  const chatChange = expectChannel(
    prepareExtraChannel({ name: "bot-tg", kind: "telegram", chatId: "200" }, [telegram], "id-tg2"),
  );
  assert.equal(chatChange.chatId, "200");
  assert.equal(chatChange.secret, "");

  const fresh = prepareExtraChannel({ name: "bot-new", kind: "bearer", webhookUrl: HOOK }, [], "id-new");
  assert.equal(fresh.ok, false);
  if (!fresh.ok) assert.equal(fresh.error, "webhookSecret must be a non-empty string");
});

test("oauth callers can only change channels they own", () => {
  const owned = expectChannel(
    prepareExtraChannel(
      { name: "bot-alpha", kind: "bearer", url: HOOK, secret: TOKEN },
      [],
      "id-owned",
      { restrictOwner: true, ownerClientId: "client-a" },
    ),
  );
  assert.equal(owned.ownerClientId, "client-a");
  const stolen = prepareExtraChannel(
    { name: "bot-alpha", fanOut: true },
    [owned],
    "id-stolen",
    { restrictOwner: true, ownerClientId: "client-b" },
  );
  assert.deepEqual(stolen, { ok: false, error: "channel owned by another client" });
  const kept = expectChannel(
    prepareExtraChannel({ name: "bot-alpha", fanOut: true }, [owned], "id-kept", {
      restrictOwner: true,
      ownerClientId: "client-a",
    }),
  );
  assert.equal(kept.ownerClientId, "client-a");
  assert.equal(kept.secret, TOKEN);

  const ownerCreated = expectChannel(prepare({ name: "bot-owner" }));
  assert.equal(ownerCreated.ownerClientId, null);
  const oauthTouch = prepareExtraChannel(
    { name: "bot-owner", fanOut: false },
    [ownerCreated],
    "id-touch",
    { restrictOwner: true, ownerClientId: "client-a" },
  );
  assert.deepEqual(oauthTouch, { ok: false, error: "channel owned by another client" });
  const managed = expectChannel(prepareExtraChannel({ name: "bot-owner", fanOut: false }, [ownerCreated], "id-ui"));
  assert.equal(managed.ownerClientId, null);
  assert.equal(managed.secret, TOKEN);

  const legacy = parseExtraChannels(JSON.stringify([{ ...owned, ownerClientId: undefined }]));
  assert.equal(legacy[0]?.ownerClientId, null);
  const noisy = parseExtraChannels(JSON.stringify([{ ...owned, ownerClientId: "x".repeat(129) }]));
  assert.equal(noisy[0]?.ownerClientId, null);
});
