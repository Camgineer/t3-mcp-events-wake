import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assertCallbackState, FileOAuthClientProvider } from "../src/oauth-file.ts";
import { waitForCallback } from "../src/sdk-session.ts";

const metadata = {
  redirect_uris: ["http://127.0.0.1:9/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

function provider(path: string): FileOAuthClientProvider {
  return new FileOAuthClientProvider(path, metadata, () => undefined);
}

test("oauth state is a new persisted value for each authorize URL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-state-"));
  try {
    const path = join(dir, "oauth-tokens.json");
    const file = provider(path);
    const first = file.state();
    const second = file.state();
    assert.notEqual(first, second);
    assert.equal(first.length > 0, true);
    assert.equal(file.currentState(), second);
    const reloaded = provider(path);
    assert.equal(reloaded.currentState(), second);
    const mode = (await stat(path)).mode & 0o777;
    assert.equal(mode, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("callback state rejects missing, empty, and mismatched values", () => {
  const expected = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  assert.throws(() => assertCallbackState(new URLSearchParams(), expected), /OAuth state mismatch/);
  assert.throws(() => assertCallbackState(new URLSearchParams("state="), expected), /OAuth state mismatch/);
  assert.throws(
    () => assertCallbackState(new URLSearchParams("state=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), expected),
    /OAuth state mismatch/,
  );
  assert.throws(() => assertCallbackState(new URLSearchParams("state=short"), expected), /OAuth state mismatch/);
  assert.doesNotThrow(() => assertCallbackState(new URLSearchParams(`state=${expected}`), expected));
});

test("a bad callback does not finish auth and a later matching callback does", async () => {
  const expected = { value: undefined as string | undefined };
  const listener = await waitForCallback(0, 5_000, () => expected.value);
  let finishCalls = 0;
  const finishAuth = async () => {
    finishCalls += 1;
  };
  const attempt = async (params: URLSearchParams) => {
    assertCallbackState(params, expected.value);
    await finishAuth();
  };
  try {
    const base = `http://127.0.0.1:${listener.port}/callback`;
    const premature = await fetch(`${base}?state=premature`);
    assert.equal(premature.status, 400);
    assert.equal(finishCalls, 0);
    await assert.rejects(attempt(new URLSearchParams("state=premature")), /OAuth state mismatch/);
    assert.equal(finishCalls, 0);

    expected.value = "matching-state-value-0123456789abcdef";
    for (const query of ["", "?state=", "?state=malicious-state-value-0123456789abcde"]) {
      const response = await fetch(`${base}${query}`);
      assert.equal(response.status, 400);
      const body = await response.text();
      assert.equal(body.includes("malicious-state-value"), false);
      const raw = query.startsWith("?") ? query.slice(1) : "";
      await assert.rejects(attempt(new URLSearchParams(raw)), /OAuth state mismatch/);
      assert.equal(finishCalls, 0);
    }

    let resolved = false;
    const pending = listener.done.then((params) => {
      resolved = true;
      return params;
    });
    const accepted = await fetch(`${base}?code=fixture-code&state=${expected.value}`);
    assert.equal(accepted.status, 200);
    const params = await pending;
    assert.equal(resolved, true);
    await attempt(params);
    assert.equal(finishCalls, 1);
    assert.equal(params.get("state"), expected.value);
  } finally {
    listener.close();
  }
});

test("issuer stamps stay isolated and round-trip through the token file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "t3-wake-issuer-"));
  try {
    const path = join(dir, "oauth-tokens.json");
    const file = provider(path);
    const issuerA = "https://as-a.example";
    file.saveClientInformation({ client_id: "client-a", issuer: issuerA }, { issuer: issuerA });
    file.saveTokens(
      { access_token: "token-a", token_type: "Bearer", issuer: issuerA },
      { issuer: issuerA },
    );
    const reloaded = provider(path);
    assert.equal(reloaded.tokens({ issuer: "https://as-b.example" }), undefined);
    assert.equal(reloaded.clientInformation({ issuer: "https://as-b.example" }), undefined);
    assert.equal(reloaded.tokens({ issuer: issuerA })?.access_token, "token-a");
    assert.equal(reloaded.tokens({ issuer: `${issuerA}/` })?.issuer, issuerA);
    assert.equal(reloaded.clientInformation({ issuer: issuerA })?.client_id, "client-a");
    assert.equal(reloaded.clientInformation({ issuer: `${issuerA}/` })?.client_id, "client-a");
    assert.equal(reloaded.tokens()?.access_token, "token-a");
    assert.equal(reloaded.tokens()?.issuer, issuerA);
    const stored = await readFile(path, "utf8");
    assert.equal(stored.includes(issuerA), true);
    assert.equal((await stat(path)).mode & 0o777, 0o600);

    reloaded.saveTokens(
      { access_token: "token-b", token_type: "Bearer", issuer: "https://as-b.example" },
      { issuer: "https://as-b.example" },
    );
    assert.equal(reloaded.tokens()?.access_token, "token-b");
    assert.equal(reloaded.tokens({ issuer: issuerA })?.access_token, "token-a");
    assert.equal(reloaded.clientInformation({ issuer: issuerA })?.client_id, "client-a");
    const again = provider(path);
    assert.equal(again.tokens({ issuer: issuerA })?.issuer, issuerA);
    assert.equal(again.tokens({ issuer: "https://as-b.example" })?.access_token, "token-b");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
