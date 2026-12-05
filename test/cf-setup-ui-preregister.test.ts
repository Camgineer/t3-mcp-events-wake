import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setupCopy } from "../src/cf/setup-i18n.ts";
import { renderSetupHtml } from "../src/cf/setup-ui.ts";

const SECRET_KEYS = [
  "channelNeedsSecret",
  "completeSecretLabel",
  "completeSecretHint",
  "completeTelegramHint",
  "saveAndTestSecret",
  "completeSecretOk",
  "completeSecretFail",
] as const;

const NODE_IMPORT = /(?:from\s+|require\(\s*|import\(\s*)["']node:/;

test("v0.9.1 setup UI completes a pre-registered extra channel secret inline", () => {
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
  for (const key of SECRET_KEYS) {
    const en = setupCopy.en[key];
    const zh = setupCopy.zh[key];
    assert.equal(typeof en, "string", key);
    assert.equal(typeof zh, "string", key);
    assert.equal(en.length > 0, true, key);
    assert.notEqual(en, zh, key);
    assert.equal(html.includes(en), true, en);
    assert.equal(html.includes(zh), true, zh);
    assert.equal(html.includes(`"${key}"`), true, key);
  }

  assert.match(html, /Needs secret/);
  assert.match(html, /待补密钥/);
  assert.match(html, /Save & Test/);
  assert.match(html, /保存并测试/);
  assert.match(html, /complete-secret-/);
  assert.match(html, /className: "complete-secret-form"/);
  assert.match(html, /row\.configured === false/);
  assert.match(html, /badge\("warn", t\("channelNeedsSecret"\)\)/);
  assert.match(html, /passwordField\(\s*"complete-secret-" \+ name/);
  assert.match(html, /secretField\.input\.required = true/);
  assert.match(html, /kind === "telegram" \? "completeTelegramHint" : "completeSecretHint"/);
  assert.match(html, /kind === "telegram" \? t\("botToken"\) : t\("completeSecretLabel"\)/);
  assert.match(html, /text: t\("saveAndTestSecret"\)/);
  assert.match(html, /say\(t\("completeSecretOk"\)\)/);
  assert.match(html, /say\(t\("channelFail"\)\)/);
  assert.match(html, /t\("testFailedAuth"\)/);
  assert.match(html, /t\("testFailedHttp"\)/);
  assert.match(html, /t\("testFailed"\)/);
  assert.match(html, /text: t\("deleteChannel"\)/);
  assert.match(
    html,
    /api\("\/setup\/api\/channels", \{ name: name, webhookSecret: secretField\.input\.value, test: true \}\)/,
  );
});

test("v0.9.1 setup UI sources do not import node builtins", async () => {
  for (const rel of ["src/cf/setup-ui.ts", "src/cf/setup-i18n.ts"]) {
    const text = await readFile(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");
    assert.equal(NODE_IMPORT.test(text), false, rel);
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(text), false, rel);
  }
});
