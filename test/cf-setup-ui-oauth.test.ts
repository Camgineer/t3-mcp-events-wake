import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setupCopy } from "../src/cf/setup-i18n.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";

const NEW_KEYS = [
  "proxyHint",
  "denyIntro",
  "denyMerge",
  "denyCreate",
  "denyDelete",
  "staticBearer",
  "staticBearerHint",
  "rotateWarn",
  "oauthClientsTitle",
  "oauthClientsEmpty",
  "oauthTokenCount",
  "oauthLastUsed",
  "revokeClient",
  "revokedClient",
  "revokeFail",
  "extraProjectIds",
  "extraProjectIdsHint",
  "extraTitlePrefixes",
  "extraTitlePrefixesHint",
] as const;

const NODE_IMPORT = /(?:from\s+|require\(\s*|import\(\s*)["']node:/;

test("v0.9 setup UI is text-only and explains OAuth, deny tools, and channel routing", () => {
  const html = renderSetupHtml({ initialized: true, adminSecretConfigured: true });
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1] ?? "";
  assert.equal(script.length > 0, true);
  new Function(script);

  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(html), false);
  assert.equal(html.includes("innerHTML"), false);
  assert.equal(html.includes("outerHTML"), false);
  assert.equal(html.includes("insertAdjacentHTML"), false);

  const enKeys = Object.keys(setupCopy.en);
  const zhKeys = Object.keys(setupCopy.zh);
  assert.deepEqual(enKeys, zhKeys);
  for (const key of NEW_KEYS) {
    const en = setupCopy.en[key];
    const zh = setupCopy.zh[key];
    assert.equal(typeof en, "string", key);
    assert.equal(typeof zh, "string", key);
    assert.equal(en.length > 0, true, key);
    assert.equal(zh.length > 0, true, key);
    assert.notEqual(en, zh, key);
    assert.equal(html.includes(en), true, en);
    assert.equal(html.includes(zh), true, zh);
    assert.equal(html.includes(`"${key}"`), true, key);
  }

  assert.match(html, /No custom HTTP headers are needed/);
  assert.match(html, /无需自定义 HTTP 请求头/);
  assert.match(html, /Recommended: block bots from merging PRs automatically/);
  assert.match(html, /Optional: block bots from opening new PRs/);
  assert.match(html, /Recommended: block bots from deleting T3 projects/);
  assert.match(html, /推荐勾选：禁止 Bot 自动合并 PR/);
  assert.match(html, /可选：禁止 Bot 自动创建 PR/);
  assert.match(html, /推荐勾选：禁止 Bot 删除 T3 项目/);
  assert.match(html, /pull_request_merge/);
  assert.match(html, /pull_request_create/);
  assert.match(html, /t3_project_delete/);
  assert.match(html, /check\("deny-" \+ name, name, checked\)/);
  assert.match(html, /textField\("extra-project-ids"/);
  assert.match(html, /textField\("extra-title-prefixes"/);
  assert.equal(html.includes("extra-project-ids"), true);
  assert.equal(html.includes("extra-title-prefixes"), true);
  assert.match(html, /payload\.projectIds/);
  assert.match(html, /payload\.titlePrefixes/);
  assert.match(html, /row\.projectIds/);
  assert.match(html, /row\.titlePrefixes/);
  assert.match(html, /proj-alpha/);
  assert.match(html, /\[bot-alpha\]/);
  assert.match(html, /state\.oauthClients/);
  assert.match(html, /id: "extra-channel-list"/);
  assert.match(html, /\/setup\/api\/oauth\/revoke/);
  assert.match(html, /clientId: clientId/);
  assert.match(html, /No OAuth clients connected yet\. Add the \/mcp URL in your bot and click Connect\./);
  assert.match(html, /暂无已授权的 OAuth 客户端。在 Bot 里添加上方 \/mcp 地址并点「连接」完成授权。/);
  assert.match(html, /id: "static-bearer"/);
  assert.match(html, /if \(oneTime\) advanced\.open = true/);
  assert.match(html, /Rotating invalidates old static tokens/);
  assert.match(html, /不会踢掉已授权的 OAuth 客户端/);
  assert.match(html, /action: "\/setup\/api\/channels"/);
  assert.match(html, /action: "\/setup\/api\/proxy"/);
});

test("v0.9 setup UI sources do not import node builtins", async () => {
  for (const rel of ["src/cf/setup-ui.ts", "src/cf/setup-i18n.ts"]) {
    const text = await readFile(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");
    assert.equal(NODE_IMPORT.test(text), false, rel);
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(text), false, rel);
  }
});
