import { setupCopy } from "./setup-i18n.ts";
function escapeAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderSetupHtml(input: {
  initialized: boolean;
  adminSecretConfigured?: boolean;
  claimCodeRequired?: boolean;
  passwordCreatedAt?: string;
}): string {
  const copyJson = JSON.stringify(setupCopy).replace(/</g, "\\u003c");
  const configured = input.adminSecretConfigured ? "true" : "false";
  const mode = input.initialized ? "login" : "bootstrap";
  const claimRequired = input.claimCodeRequired ? "true" : "false";
  const passwordCreatedAt = escapeAttr(input.passwordCreatedAt ?? "");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Wake Bridge Setup</title>
<style>
:root {
  --bg: #f4f6f8;
  --card: #ffffff;
  --text: #14202b;
  --muted: #526170;
  --line: #d5dde5;
  --accent: #0b6e4f;
  --accent-text: #ffffff;
  --danger: #9f1239;
  --ok: #0b6e4f;
  --warn: #8a5a00;
  --input: #ffffff;
  color-scheme: light dark;
  accent-color: var(--accent);
  background: var(--bg);
  color: var(--text);
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 1rem;
  line-height: 1.5;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0e141b;
    --card: #18222d;
    --text: #e8eef5;
    --muted: #a8b6c4;
    --line: #2c3b4a;
    --accent: #3ddc97;
    --accent-text: #06281c;
    --danger: #ff8b8b;
    --ok: #3ddc97;
    --warn: #f5c16c;
    --input: #0e141b;
  }
}
@supports (color: light-dark(white, black)) {
  :root {
    --bg: light-dark(#f4f6f8, #0e141b);
    --card: light-dark(#ffffff, #18222d);
    --text: light-dark(#14202b, #e8eef5);
    --muted: light-dark(#526170, #a8b6c4);
    --line: light-dark(#d5dde5, #2c3b4a);
    --accent: light-dark(#0b6e4f, #3ddc97);
    --accent-text: light-dark(#ffffff, #06281c);
    --danger: light-dark(#9f1239, #ff8b8b);
    --ok: light-dark(#0b6e4f, #3ddc97);
    --warn: light-dark(#8a5a00, #f5c16c);
    --input: light-dark(#ffffff, #0e141b);
  }
}
* { box-sizing: border-box; }
body { margin: 0; }
main { max-inline-size: 40rem; margin-inline: auto; padding: 1.5rem 1rem 3rem; }
h1, h2, p { margin-block: 0; }
h1 { font-size: 1.75rem; line-height: 1.2; }
h2 { font-size: 1.15rem; line-height: 1.3; }
.kicker { color: var(--muted); font-size: 0.85rem; letter-spacing: 0.04em; text-transform: uppercase; }
.mast, .card, footer { margin-block-end: 1rem; }
.card, footer {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 0.75rem;
  padding: 1rem;
}
.steps { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; margin-block-end: 1rem; color: var(--muted); }
.steps [aria-current="step"] { color: var(--text); font-weight: 650; }
.field { margin-block-end: 1rem; }
.field label { display: block; margin-block-end: 0.25rem; }
.check { display: flex; align-items: center; gap: 0.75rem; min-block-size: 3rem; margin-block-end: 0.5rem; }
.check input { inline-size: 1.25rem; block-size: 1.25rem; }
input, button, select { font: inherit; font-size: max(1rem, 1em); }
input[type="url"], input[type="password"], input[type="text"], select {
  inline-size: 100%;
  min-block-size: 3rem;
  padding-inline: 0.75rem;
  border: 1px solid var(--line);
  border-radius: 0.5rem;
  background: var(--input);
  color: var(--text);
}
input:user-invalid, input[aria-invalid="true"] { border-color: var(--danger); }
button { min-block-size: 3rem; padding-inline: 1rem; border-radius: 0.5rem; border: 1px solid transparent; cursor: pointer; }
button.primary { background: var(--accent); color: var(--accent-text); }
button.ghost { background: transparent; color: var(--text); border-color: var(--line); }
button.lang { margin-inline-start: auto; }
.secret-row, .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.secret-row input { flex: 1 1 12rem; }
.hint, footer p { color: var(--muted); }
.error { color: var(--danger); }
.badge { display: flex; align-items: center; gap: 0.5rem; font-weight: 650; }
.badge.ok { color: var(--ok); }
.badge.warn { color: var(--warn); }
.badge.bad { color: var(--danger); }
.dot { inline-size: 0.7rem; block-size: 0.7rem; border-radius: 50%; background: currentColor; }
.banner { padding: 0.75rem 1rem; border-radius: 0.5rem; background: var(--card); border: 1px solid var(--line); margin-block-end: 1rem; }
.banner.ok { border-color: var(--ok); color: var(--ok); font-weight: 650; }
.banner.warn { border-color: var(--warn); color: var(--warn); font-weight: 600; }
.event { padding-block-start: 0.75rem; margin-block-start: 0.75rem; border-block-start: 1px solid var(--line); }
.event p { margin: 0; }
.event a { color: var(--accent); }
.visually-hidden {
  position: absolute;
  inline-size: 1px;
  block-size: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
summary { cursor: pointer; font-weight: 650; min-block-size: 3rem; display: flex; align-items: center; }
details .field:first-of-type { margin-block-start: 1rem; }
.deny-tool .check { margin-block-end: 0; }
.deny-hint { margin-block: 0 0.75rem; margin-inline-start: 2rem; }
.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; }
.pill {
  display: inline-block;
  max-inline-size: 100%;
  padding: 0.1rem 0.5rem;
  border: 1px solid var(--line);
  border-radius: 999px;
  font-size: 0.85rem;
  overflow-wrap: anywhere;
}
details details {
  margin-block: 0.75rem;
  border: 1px solid var(--line);
  border-radius: 0.5rem;
  padding-inline: 0.75rem;
}
details details > summary { font-weight: 600; }
</style>
</head>
<body data-setup-mode="${mode}" data-admin-configured="${configured}" data-claim-code-required="${claimRequired}" data-password-created-at="${passwordCreatedAt}">
<main id="app"></main>
<div id="status" role="status" aria-live="polite" class="visually-hidden"></div>
<noscript><p>This setup page needs JavaScript.</p></noscript>
<script>
(function () {
  var app = document.querySelector("#app");
  var live = document.querySelector("#status");
  var mode = document.body.dataset.setupMode === "bootstrap" ? "bootstrap" : "login";
  var claimRequired = document.body.dataset.claimCodeRequired === "true";
  var passwordCreatedAt = document.body.dataset.passwordCreatedAt || "";
  var oauthOk = new URLSearchParams(location.search).get("oauth") === "ok";
  var oneTime = "";
  var QUICK = ["pull_request_merge", "pull_request_create", "t3_project_delete"];
  var lang = "en";
  try {
    lang = /^zh\\b/i.test(navigator.language || "") ? "zh" : "en";
  } catch (err) {
    lang = "en";
  }
  try {
    var storedLang = localStorage.getItem("wake-setup-lang");
    if (storedLang === "zh" || storedLang === "en") lang = storedLang;
  } catch (err2) {}

  var COPY = ${copyJson};
  function t(key) {
    var table = COPY[lang] || COPY.en;
    return table[key] || COPY.en[key] || key;
  }

  function paintLang() {
    document.documentElement.lang = lang === "zh" ? "zh-Hans" : "en";
  }

  function el(tag, props) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        var value = props[key];
        if (value == null || value === false) return;
        if (key === "className") node.className = value;
        else if (key === "text") node.textContent = String(value);
        else if (key === "htmlFor") node.htmlFor = value;
        else node.setAttribute(key, value === true ? "" : String(value));
      });
    }
    for (var i = 2; i < arguments.length; i += 1) {
      var child = arguments[i];
      if (child == null || child === false) continue;
      node.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function say(message) {
    if (!live) return;
    live.textContent = "";
    live.textContent = message;
  }

  function api(path, body) {
    var headers = { accept: "application/json" };
    var init = { method: "GET", headers: headers, credentials: "same-origin" };
    if (body) {
      init.method = "POST";
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    return fetch(path, init).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        return { ok: response.ok, status: response.status, data: data };
      });
    });
  }

  function langButton() {
    var button = el("button", { type: "button", className: "ghost lang", text: "中文 / EN" });
    button.setAttribute("aria-label", t("langLabel"));
    button.addEventListener("click", function () {
      lang = lang === "zh" ? "en" : "zh";
      try { localStorage.setItem("wake-setup-lang", lang); } catch (err) {}
      load();
    });
    return button;
  }

  function passwordField(id, labelText, autocomplete, revealedWarning) {
    var input = el("input", {
      id: id,
      name: id,
      type: "password",
      autocomplete: autocomplete,
      autocapitalize: "none",
      autocorrect: "off",
      spellcheck: "false",
      enterkeyhint: "done"
    });
    var toggle = el("button", { type: "button", className: "ghost", text: t("showPassword") });
    toggle.setAttribute("aria-pressed", "false");
    var warning = el("span", {
      id: id + "-warn",
      className: "visually-hidden",
      text: revealedWarning || t("revealSecret")
    });
    toggle.setAttribute("aria-describedby", id + "-warn");
    toggle.addEventListener("click", function () {
      var show = input.type === "password";
      input.type = show ? "text" : "password";
      var next = show ? t("hidePassword") : t("showPassword");
      toggle.textContent = next;
      toggle.setAttribute("aria-label", next);
      toggle.setAttribute("aria-pressed", show ? "true" : "false");
    });
    var label = el("label", { htmlFor: id, text: labelText });
    var wrap = el("div", { className: "field" },
      label,
      el("div", { className: "secret-row" }, input, toggle),
      warning
    );
    return { wrap: wrap, input: input, label: label };
  }

  function urlField(id, labelText, value) {
    var input = el("input", {
      id: id,
      name: id,
      type: "url",
      autocomplete: "url",
      autocapitalize: "none",
      autocorrect: "off",
      spellcheck: "false",
      enterkeyhint: "next",
      placeholder: "https://"
    });
    input.value = value || "";
    var label = el("label", { htmlFor: id, text: labelText });
    return {
      wrap: el("div", { className: "field" }, label, input),
      input: input,
      label: label
    };
  }

  function textField(id, labelText) {
    var input = el("input", {
      id: id,
      name: id,
      type: "text",
      autocomplete: "off",
      autocapitalize: "none",
      autocorrect: "off",
      spellcheck: "false",
      enterkeyhint: "next"
    });
    var label = el("label", { htmlFor: id, text: labelText });
    return {
      wrap: el("div", { className: "field" }, label, input),
      input: input,
      label: label
    };
  }

  function check(id, labelText, checked) {
    var input = el("input", { id: id, name: id, type: "checkbox" });
    input.checked = !!checked;
    return {
      wrap: el("div", { className: "check" }, input, el("label", { htmlFor: id, text: labelText })),
      input: input
    };
  }

  function denyTool(name, hintKey, checked) {
    var box = check("deny-" + name, name, checked);
    var hintId = "deny-hint-" + name;
    var hint = el("p", { id: hintId, className: "hint deny-hint", text: t(hintKey) });
    box.input.setAttribute("aria-describedby", hintId);
    return {
      wrap: el("div", { className: "deny-tool" }, box.wrap, hint),
      input: box.input
    };
  }

  function tagRow(label, values) {
    if (!Array.isArray(values) || values.length === 0) return null;
    var pills = [];
    values.forEach(function (value) {
      if (typeof value !== "string") return;
      var trimmed = value.trim();
      if (!trimmed) return;
      pills.push(trimmed);
    });
    if (pills.length === 0) return null;
    var line = el("p", { className: "meta" }, el("span", { className: "hint", text: label }));
    pills.forEach(function (value) {
      line.append(el("span", { className: "pill", text: value }));
    });
    return line;
  }

  function oauthClientsSection(state) {
    var clients = state && Array.isArray(state.oauthClients) ? state.oauthClients : [];
    var enabled = !!(state && state.mcpProxyEnabled);
    if (!enabled && clients.length === 0) return null;
    var block = el("div", { id: "oauth-clients" });
    block.append(el("p", { className: "badge", text: t("oauthClientsTitle") }));
    if (clients.length === 0) {
      block.append(el("p", { className: "hint", text: t("oauthClientsEmpty") }));
      return block;
    }
    clients.forEach(function (client) {
      var clientId = client && typeof client.clientId === "string" ? client.clientId : "";
      var clientName = client && typeof client.clientName === "string" && client.clientName ? client.clientName : clientId;
      var tokenCount = client && typeof client.tokenCount === "number" ? client.tokenCount : 0;
      var lastUsed = client && typeof client.lastUsedAt === "string" ? client.lastUsedAt : "";
      var item = el("article", { className: "event" });
      if (clientName) item.append(el("p", { text: clientName }));
      item.append(el("p", { className: "hint", text: t("oauthTokenCount").replace("{count}", String(tokenCount)) }));
      if (lastUsed) item.append(el("p", { className: "hint", text: t("oauthLastUsed") + " " + lastUsed }));
      var revoke = el("button", { type: "button", className: "ghost", text: t("revokeClient") });
      if (clientName) revoke.setAttribute("aria-label", t("revokeClient") + " " + clientName);
      revoke.addEventListener("click", function () {
        if (!clientId) {
          say(t("revokeFail"));
          return;
        }
        revoke.disabled = true;
        api("/setup/api/oauth/revoke", { clientId: clientId }).then(function (result) {
          revoke.disabled = false;
          if (!result.ok) {
            say(t("revokeFail"));
            return;
          }
          var revoked = result.data && typeof result.data.revokedTokens === "number" ? result.data.revokedTokens : 0;
          say(t("revokedClient").replace("{count}", String(revoked)));
          return load();
        }).catch(function () {
          revoke.disabled = false;
          say(t("reachFail"));
        });
      });
      item.append(revoke);
      block.append(item);
    });
    return block;
  }

  function badge(kind, text) {
    return el("p", { className: "badge " + kind },
      el("span", { className: "dot", "aria-hidden": "true" }),
      document.createTextNode(text)
    );
  }

  function copyControl(id, value, buttonText, doneText) {
    var input = el("input", { id: id, type: "text", readonly: true, spellcheck: "false", autocomplete: "off" });
    input.value = value;
    var button = el("button", { type: "button", className: "ghost", text: buttonText });
    button.addEventListener("click", function () {
      var fail = function () {
        input.focus();
        input.select();
        say(t("selectCopy"));
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(function () { say(doneText); }, fail);
      } else {
        fail();
      }
    });
    return el("div", { className: "secret-row" }, input, button);
  }

  function httpsLink(value) {
    if (typeof value !== "string" || value.indexOf("https://") !== 0) return "";
    if (value.indexOf(" ") !== -1) return "";
    try {
      var parsed = new URL(value);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) return "";
      return value;
    } catch (err) {
      return "";
    }
  }

  function renderEvents(state) {
    var list = el("div", { id: "recent-events" });
    var rows = state && Array.isArray(state.recentEvents) ? state.recentEvents : [];
    if (rows.length === 0) {
      list.append(el("p", { className: "hint", text: t("eventsEmpty") }));
      return list;
    }
    rows.forEach(function (row) {
      var title = typeof row.title === "string" ? row.title : "";
      var notice = typeof row.noticeClass === "string" ? row.noticeClass : "";
      var eventType = typeof row.eventType === "string" ? row.eventType : "";
      var kindText = eventType;
      if (notice) kindText = kindText ? kindText + " · " + notice : notice;
      var status = typeof row.status === "string" ? row.status : "";
      var badgeKind = status === "accepted" ? "ok" : status === "failed" ? "bad" : "warn";
      var link = httpsLink(row.link);
      var item = el("article", { className: "event" });
      item.append(el("p", { className: "hint", text: row.createdAt || "" }));
      if (kindText) item.append(el("p", { text: kindText }));
      if (title) item.append(el("p", { text: title }));
      if (link) {
        item.append(el("p", {}, el("a", {
          href: link,
          rel: "noopener noreferrer",
          target: "_blank",
          text: title || link
        })));
      }
      item.append(badge(badgeKind, status));
      if (status === "failed" && typeof row.id === "number") {
        var retry = el("button", { type: "button", className: "ghost", text: t("retry") });
        retry.addEventListener("click", function () {
          retry.disabled = true;
          api("/setup/api/events/retry", { id: row.id }).then(function (result) {
            retry.disabled = false;
            if (!result.ok) {
              say(t("retryFail"));
              return;
            }
            say(t("retried"));
            return load();
          }).catch(function () {
            retry.disabled = false;
            say(t("reachFail"));
          });
        });
        item.append(retry);
      }
      list.append(item);
    });
    return list;
  }

  function extraSection(state) {
    var rows = Array.isArray(state.extraChannels) ? state.extraChannels : [];
    var clients = Array.isArray(state.oauthClients) ? state.oauthClients : [];
    var list = el("div", { id: "extra-channel-list" });
    var channelBuckets = {};
    if (rows.length === 0 && clients.length === 0) list.append(el("p", { className: "hint", text: t("botsEmpty") }));
    function botActions(clientId, clientName) {
      var revoke = el("button", { type: "button", className: "ghost", text: t("revokeAccess") });
      if (clientName) revoke.setAttribute("aria-label", t("revokeAccess") + " " + clientName);
      revoke.addEventListener("click", function () {
        if (!clientId) {
          say(t("revokeFail"));
          return;
        }
        revoke.disabled = true;
        api("/setup/api/oauth/revoke", { clientId: clientId }).then(function (result) {
          revoke.disabled = false;
          if (!result.ok) {
            say(t("revokeFail"));
            return;
          }
          var revoked = result.data && typeof result.data.revokedTokens === "number" ? result.data.revokedTokens : 0;
          say(t("revokedClient").replace("{count}", String(revoked)));
          return load();
        }).catch(function () {
          revoke.disabled = false;
          say(t("reachFail"));
        });
      });
      var removeBot = el("button", { type: "button", className: "ghost", text: t("deleteBot") });
      if (clientName) removeBot.setAttribute("aria-label", t("deleteBot") + " " + clientName);
      removeBot.addEventListener("click", function () {
        if (!clientId) {
          say(t("deleteBotFail"));
          return;
        }
        removeBot.disabled = true;
        api("/setup/api/bots/delete", { clientId: clientId }).then(function (result) {
          removeBot.disabled = false;
          if (!result.ok) {
            say(t("deleteBotFail"));
            return;
          }
          say(t("deletedBot"));
          return load();
        }).catch(function () {
          removeBot.disabled = false;
          say(t("reachFail"));
        });
      });
      return el("div", { className: "actions" }, revoke, removeBot);
    }
    rows.forEach(function (row) {
      var name = typeof row.name === "string" ? row.name : "";
      var kind = typeof row.kind === "string" ? row.kind : "";
      var item = el("article", { className: "event" });
      var needsSecret = row.configured === false;
      item.append(el("p", { text: name }));
      var host = typeof row.webhookHost === "string" ? row.webhookHost : "";
      if (host) item.append(el("p", { text: t("channelHost") + " " + host }));
      var ownerLabel = t("botsYou");
      if (typeof row.ownerClientId === "string" && row.ownerClientId) {
        var clients = Array.isArray(state.oauthClients) ? state.oauthClients : [];
        var namedOwner = "";
        for (var ownerIndex = 0; ownerIndex < clients.length; ownerIndex += 1) {
          var client = clients[ownerIndex];
          if (client && client.clientId === row.ownerClientId && typeof client.clientName === "string" && client.clientName) {
            namedOwner = client.clientName;
          }
        }
        ownerLabel = namedOwner || row.ownerClientId;
      }
      item.append(el("p", { text: t("channelOwner") + " " + ownerLabel }));
      if (kind) item.append(badge("ok", t("channel_" + kind)));
      if (needsSecret) item.append(badge("warn", t("channelNeedsSecret")));
      else item.append(badge("ok", t("botReady")));
      if (row.fanOut) item.append(el("p", { className: "badge warn", text: t("fanOutTag") }));
      var projectBadges = tagRow(t("extraProjectIds"), row.projectIds);
      var prefixBadges = tagRow(t("extraTitlePrefixes"), row.titlePrefixes);
      if (projectBadges) item.append(projectBadges);
      if (prefixBadges) item.append(prefixBadges);
      if (state.mcpProxyEnabled && typeof row.mcpPath === "string" && row.mcpPath) {
        item.append(copyControl("mcp-path-" + name, row.mcpPath, t("copyPath"), t("copiedPath")));
      }
      if (needsSecret) {
        var hintId = "complete-secret-hint-" + name;
        var statusId = "complete-secret-status-" + name;
        var hintKey = kind === "telegram" ? "completeTelegramHint" : "completeSecretHint";
        item.append(el("p", { id: hintId, className: "hint", text: t(hintKey) }));
        var secretField = passwordField(
          "complete-secret-" + name,
          kind === "telegram" ? t("botToken") : t("completeSecretLabel"),
          "off",
          t("revealSecret")
        );
        secretField.input.required = true;
        secretField.input.setAttribute("aria-describedby", hintId + " " + statusId);
        var status = el("p", { id: statusId, className: "error" });
        status.hidden = true;
        var save = el("button", { type: "submit", className: "primary", text: t("saveAndTestSecret") });
        var completeForm = el("form", {
          className: "complete-secret-form",
          method: "post",
          action: "/setup/api/channels"
        }, secretField.wrap, status, save);
        completeForm.noValidate = true;
        completeForm.addEventListener("submit", function (event) {
          event.preventDefault();
          status.hidden = true;
          status.textContent = "";
          secretField.input.removeAttribute("aria-invalid");
          if (!secretField.input.value.trim()) {
            status.hidden = false;
            status.textContent = t("completeSecretFail");
            secretField.input.setAttribute("aria-invalid", "true");
            say(t("completeSecretFail"));
            secretField.input.focus();
            return;
          }
          save.disabled = true;
          api("/setup/api/channels", { name: name, webhookSecret: secretField.input.value, test: true }).then(function (result) {
            save.disabled = false;
            if (!result.ok) {
              status.hidden = false;
              status.textContent = t("completeSecretFail");
              secretField.input.setAttribute("aria-invalid", "true");
              say(t("channelFail"));
              secretField.input.focus();
              return;
            }
            secretField.input.value = "";
            var ping = result.data && result.data.ping ? result.data.ping : {};
            var outcome = typeof ping.outcome === "string" ? ping.outcome : "";
            if (outcome === "accepted") {
              say(t("completeSecretOk"));
              return load();
            }
            var message = t("testFailed");
            if (outcome === "failed") {
              var pingStatus = typeof ping.status === "number" ? ping.status : 0;
              if (pingStatus === 401 || pingStatus === 403) {
                message = t("testFailedAuth").replace("{status}", String(pingStatus));
              } else if (pingStatus > 0) {
                message = t("testFailedHttp").replace("{status}", String(pingStatus));
              }
              status.hidden = false;
              status.textContent = message;
            }
            say(message);
            return load();
          }).catch(function () {
            save.disabled = false;
            status.hidden = false;
            status.textContent = t("reachFail");
            say(t("reachFail"));
          });
        });
        item.append(completeForm);
      }
      var stats = null;
      var botRows = Array.isArray(state.bots) ? state.bots : [];
      for (var statIndex = 0; statIndex < botRows.length; statIndex += 1) {
        if (botRows[statIndex] && botRows[statIndex].name === name) stats = botRows[statIndex];
      }
      if (stats && typeof stats.lastWakeAt === "string" && stats.lastWakeAt) {
        var delivery = typeof stats.lastDeliveryStatus === "string" ? stats.lastDeliveryStatus : "";
        item.append(el("p", { className: "hint", text: t("lastWake") + " " + stats.lastWakeAt + (delivery ? " · " + delivery : "") }));
      } else {
        item.append(el("p", { className: "hint", text: t("noWakesYet") }));
      }
      if (stats && typeof stats.pendingWakes === "number" && stats.pendingWakes > 0) {
        item.append(el("p", { className: "hint", text: t("pendingWakes").replace("{count}", String(stats.pendingWakes)) }));
      }
      var sendTest = el("button", { type: "button", className: "ghost", text: t("sendTest") });
      sendTest.addEventListener("click", function () {
        sendTest.disabled = true;
        api("/setup/api/channels", { name: name, test: true }).then(function (result) {
          sendTest.disabled = false;
          if (!result.ok) {
            say(t("channelFail"));
            return;
          }
          var testPing = result.data && result.data.ping ? result.data.ping : {};
          var testOutcome = typeof testPing.outcome === "string" ? testPing.outcome : "";
          say(testOutcome === "accepted" ? t("testAccepted") : t("testFailed"));
          return load();
        }).catch(function () {
          sendTest.disabled = false;
          say(t("reachFail"));
        });
      });
      item.append(sendTest);
      var remove = el("button", { type: "button", className: "ghost", text: t("deleteChannel") });
      remove.addEventListener("click", function () {
        remove.disabled = true;
        var payload = row.id ? { id: row.id } : { name: name };
        api("/setup/api/channels/delete", payload).then(function (result) {
          remove.disabled = false;
          if (!result.ok) {
            say(t("channelFail"));
            return;
          }
          say(t("deletedChannel"));
          return load();
        }).catch(function () {
          remove.disabled = false;
          say(t("reachFail"));
        });
      });
      item.append(remove);
      var ownerKey = typeof row.ownerClientId === "string" && row.ownerClientId ? row.ownerClientId : "";
      if (!channelBuckets[ownerKey]) channelBuckets[ownerKey] = [];
      channelBuckets[ownerKey].push(item);
    });
    var seenOwners = {};
    clients.forEach(function (client) {
      var clientId = client && typeof client.clientId === "string" ? client.clientId : "";
      var clientName = client && typeof client.clientName === "string" && client.clientName ? client.clientName : clientId;
      if (clientId) seenOwners[clientId] = true;
      var card = el("article", { className: "event" });
      if (clientName) card.append(el("p", { text: clientName }));
      var tokenCount = client && typeof client.tokenCount === "number" ? client.tokenCount : 0;
      var lastUsed = client && typeof client.lastUsedAt === "string" ? client.lastUsedAt : "";
      card.append(el("p", { className: "hint", text: t("oauthTokenCount").replace("{count}", String(tokenCount)) }));
      if (lastUsed) card.append(el("p", { className: "hint", text: t("oauthLastUsed") + " " + lastUsed }));
      var owned = clientId && channelBuckets[clientId] ? channelBuckets[clientId] : [];
      if (owned.length === 0) {
        card.append(badge("warn", t("botNoWakeMethod")));
        if (state.webhookConfigured) {
          card.append(el("p", { className: "hint", text: t("adoptDefaultHint") }));
          var adopt = el("button", { type: "button", className: "primary", text: t("adoptDefault") });
          if (clientName) adopt.setAttribute("aria-label", t("adoptDefault") + " " + clientName);
          adopt.addEventListener("click", function () {
            if (!clientId) {
              say(t("adoptDefaultFail"));
              return;
            }
            adopt.disabled = true;
            api("/setup/api/bots/adopt-default", { clientId: clientId }).then(function (result) {
              adopt.disabled = false;
              if (!result.ok) {
                say(t("adoptDefaultFail"));
                return load();
              }
              var ping = result.data && result.data.ping ? result.data.ping : {};
              var outcome = typeof ping.outcome === "string" ? ping.outcome : "accepted";
              say(outcome === "accepted" ? t("adoptDefaultOk") : t("testFailed"));
              return load();
            }).catch(function () {
              adopt.disabled = false;
              say(t("reachFail"));
            });
          });
          card.append(adopt);
        } else {
          card.append(el("p", { className: "hint", text: t("adoptDefaultNeedStep2") }));
        }
      }
      owned.forEach(function (node) { card.append(node); });
      card.append(botActions(clientId, clientName));
      list.append(card);
    });
    (channelBuckets[""] || []).forEach(function (node) {
      var card = el("article", { className: "event" });
      card.append(el("p", { text: t("botsYou") }));
      card.append(node);
      list.append(card);
    });
    Object.keys(channelBuckets).forEach(function (key) {
      if (!key || seenOwners[key]) return;
      channelBuckets[key].forEach(function (node) {
        var card = el("article", { className: "event" });
        card.append(el("p", { text: key }));
        card.append(node);
        list.append(card);
      });
    });
    var nameField = textField("extra-name", t("extraName"));
    nameField.input.maxLength = 64;
    nameField.input.required = true;
    nameField.input.setAttribute("autocapitalize", "none");
    nameField.input.setAttribute("spellcheck", "false");
    var kindSelect = el("select", { id: "extra-kind", name: "extra-kind" });
    ["ntfy", "discord", "slack", "feishu", "telegram", "bearer"].forEach(function (kind) {
      kindSelect.append(el("option", { value: kind, text: t("channel_" + kind) }));
    });
    var url = urlField("extra-url", t("webhookUrl"), "");
    var secret = passwordField("extra-secret", t("bearerSecret"), "off", t("revealSecret"));
    var token = passwordField("extra-token", t("ntfyToken"), "off", t("revealSecret"));
    var bot = passwordField("extra-bot", t("botToken"), "off", t("revealSecret"));
    var chat = textField("extra-chat", t("chatId"));
    var fan = check("extra-fanout", t("fanOut"), true);
    var projectIdsField = textField("extra-project-ids", t("extraProjectIds"));
    projectIdsField.input.setAttribute("placeholder", "proj-alpha");
    projectIdsField.input.setAttribute("aria-describedby", "extra-project-ids-hint");
    projectIdsField.wrap.append(el("p", { id: "extra-project-ids-hint", className: "hint", text: t("extraProjectIdsHint") }));
    var titlePrefixesField = textField("extra-title-prefixes", t("extraTitlePrefixes"));
    titlePrefixesField.input.setAttribute("placeholder", "[bot-alpha]");
    titlePrefixesField.input.setAttribute("aria-describedby", "extra-title-prefixes-hint");
    titlePrefixesField.wrap.append(el("p", { id: "extra-title-prefixes-hint", className: "hint", text: t("extraTitlePrefixesHint") }));
    var error = el("p", { id: "extra-error", className: "error" });
    error.hidden = true;
    function applyExtra() {
      var kind = kindSelect.value || "ntfy";
      url.wrap.hidden = kind === "telegram";
      secret.wrap.hidden = kind !== "bearer";
      token.wrap.hidden = kind !== "ntfy";
      bot.wrap.hidden = kind !== "telegram";
      chat.wrap.hidden = kind !== "telegram";
      url.label.textContent = kind === "ntfy" ? t("topicOrUrl") : t("webhookUrl");
      url.input.type = kind === "ntfy" ? "text" : "url";
      url.input.setAttribute("placeholder", kind === "ntfy" ? t("ntfyPlaceholder") : "https://");
    }
    kindSelect.addEventListener("change", applyExtra);
    kindSelect.value = "ntfy";
    applyExtra();
    var submit = el("button", { type: "submit", className: "primary", text: t("addAndTest") });
    var form = el("form", { method: "post", action: "/setup/api/channels", id: "extra-channel-form" },
      el("h2", { id: "extra-add-title", text: t("addWakeMethod") }),
      nameField.wrap,
      el("div", { className: "field" }, el("label", { htmlFor: "extra-kind", text: t("channelLabel") }), kindSelect),
      url.wrap,
      secret.wrap,
      token.wrap,
      bot.wrap,
      chat.wrap,
      projectIdsField.wrap,
      titlePrefixesField.wrap,
      fan.wrap,
      error,
      submit
    );
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      error.hidden = true;
      var kind = kindSelect.value || "ntfy";
      var slug = nameField.input.value.trim();
      if (!/^[A-Za-z0-9._-]{1,64}$/.test(slug)) {
        error.hidden = false;
        error.textContent = t("nameInvalid");
        say(t("nameInvalid"));
        nameField.input.focus();
        return;
      }
      var payload = { name: slug, kind: kind, fanOut: fan.input.checked, test: true };
      if (kind === "telegram") {
        if (!bot.input.value || !chat.input.value.trim()) {
          error.hidden = false;
          error.textContent = t("missingTelegram");
          say(t("missingSay"));
          return;
        }
        payload.secret = bot.input.value;
        payload.chatId = chat.input.value.trim();
      } else if (kind === "bearer") {
        if (!url.input.value.trim() || !secret.input.value) {
          error.hidden = false;
          error.textContent = t("missingBearer");
          say(t("missingSay"));
          return;
        }
        payload.url = url.input.value.trim();
        payload.secret = secret.input.value;
      } else if (kind === "ntfy") {
        if (!url.input.value.trim()) {
          error.hidden = false;
          error.textContent = t("missingTopic");
          say(t("missingSay"));
          return;
        }
        payload.url = url.input.value.trim();
        if (token.input.value) payload.secret = token.input.value;
      } else if (!url.input.value.trim()) {
        error.hidden = false;
        error.textContent = t("missingUrl");
        say(t("missingSay"));
        return;
      } else {
        payload.url = url.input.value.trim();
      }
      var routedProjects = projectIdsField.input.value.trim();
      var routedPrefixes = titlePrefixesField.input.value.trim();
      if (routedProjects) payload.projectIds = routedProjects;
      if (routedPrefixes) payload.titlePrefixes = routedPrefixes;
      submit.disabled = true;
      api("/setup/api/channels", payload).then(function (result) {
        submit.disabled = false;
        if (!result.ok) {
          error.hidden = false;
          error.textContent = result.status === 400 ? t("channelLimit") : t("channelFail");
          say(t("channelFail"));
          return;
        }
        var outcome = result.data && result.data.ping ? result.data.ping.outcome : "";
        say(outcome === "failed" ? t("testFailed") : t("channelSaved"));
        return load();
      }).catch(function () {
        submit.disabled = false;
        say(t("reachFail"));
      });
    });
    var block = el("details", { id: "extra-channels" });
    if (rows.length > 0 || clients.length > 0) block.open = true;
    block.append(
      el("summary", { text: t("botsTitle") }),
      el("p", { className: "hint", text: t("botsHint") }),
      list,
      form
    );
    return block;
  }

  function passwordCard() {
    var current = passwordField("password-current", t("currentPassword"), "current-password", t("revealPassword"));
    var next = passwordField("password-new", t("newPassword"), "new-password", t("revealPassword"));
    var confirm = passwordField("password-confirm", t("confirmPassword"), "new-password", t("revealPassword"));
    next.input.minLength = 8;
    next.input.maxLength = 256;
    confirm.input.minLength = 8;
    confirm.input.maxLength = 256;
    var error = el("p", { id: "password-error", className: "error" });
    error.hidden = true;
    var submit = el("button", { type: "submit", className: "primary", text: t("changePassword") });
    var form = el("form", { method: "post", action: "/setup/api/password", id: "password-form" },
      current.wrap,
      next.wrap,
      confirm.wrap,
      error,
      submit
    );
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      error.hidden = true;
      if (next.input.value.length < 8 || next.input.value.length > 256) {
        error.hidden = false;
        error.textContent = t("passwordShort");
        say(t("passwordTooShort"));
        next.input.focus();
        return;
      }
      if (next.input.value !== confirm.input.value) {
        error.hidden = false;
        error.textContent = t("passwordMismatch");
        say(t("passwordMismatchSay"));
        confirm.input.focus();
        return;
      }
      submit.disabled = true;
      api("/setup/api/password", { currentSecret: current.input.value, newPassword: next.input.value }).then(function (result) {
        submit.disabled = false;
        if (result.status === 401) {
          error.hidden = false;
          error.textContent = t("passwordCurrentBad");
          say(t("passwordChangeFail"));
          current.input.focus();
          return;
        }
        if (!result.ok) {
          error.hidden = false;
          error.textContent = t("passwordShort");
          say(t("passwordChangeFail"));
          return;
        }
        current.input.value = "";
        next.input.value = "";
        confirm.input.value = "";
        say(t("passwordChanged"));
        if (result.data && typeof result.data.generatedSecret === "string" && result.data.generatedSecret) {
          form.append(el("p", { className: "hint", text: t("proxySecretRotated") }));
          form.append(el("code", { text: result.data.generatedSecret }));
        }
      }).catch(function () {
        submit.disabled = false;
        say(t("reachFail"));
      });
    });
    var block = el("details", { id: "password-card" });
    block.append(el("summary", { text: t("changePassword") }), form);
    return block;
  }

  function renderBootstrap() {
    paintLang();
    if (!app) return;
    app.replaceChildren();
    var hint = el("p", {
      id: "bootstrap-hint",
      className: "hint",
      text: t("bootstrapHint")
    });
    var claim = null;
    if (claimRequired) {
      claim = passwordField("setup-claim-code", t("claimCode"), "off", t("revealPassword"));
      claim.input.required = true;
      claim.input.setAttribute("aria-describedby", "bootstrap-hint");
      var claimHint = el("p", { className: "hint", text: t("claimCodeHint") });
      claim.wrap.append(claimHint);
    }
    var password = passwordField("setup-password", t("newPassword"), "new-password", t("revealPassword"));
    password.input.required = true;
    password.input.minLength = 8;
    password.input.maxLength = 256;
    password.input.setAttribute("enterkeyhint", "next");
    password.input.setAttribute("aria-describedby", "bootstrap-hint");
    var confirm = passwordField("setup-password-confirm", t("confirmPassword"), "new-password", t("revealPassword"));
    confirm.input.required = true;
    confirm.input.minLength = 8;
    confirm.input.maxLength = 256;
    var error = el("p", { id: "bootstrap-error", className: "error" });
    error.hidden = true;
    var submit = el("button", { type: "submit", className: "primary", text: t("createPassword") });
    var form = el("form", { method: "post", action: "/setup/api/bootstrap", "aria-labelledby": "bootstrap-title" },
      el("h2", { id: "bootstrap-title", text: t("bootstrapTitle") }),
      hint,
      claim ? claim.wrap : null,
      password.wrap,
      confirm.wrap,
      error,
      submit
    );
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      error.hidden = true;
      password.input.removeAttribute("aria-invalid");
      confirm.input.removeAttribute("aria-invalid");
      var value = password.input.value;
      var again = confirm.input.value;
      if (value.length < 8 || value.length > 256 || value.trim().length === 0) {
        password.input.setAttribute("aria-invalid", "true");
        error.hidden = false;
        error.textContent = t("passwordShort");
        say(t("passwordTooShort"));
        password.input.focus();
        return;
      }
      if (value !== again) {
        confirm.input.setAttribute("aria-invalid", "true");
        error.hidden = false;
        error.textContent = t("passwordMismatch");
        say(t("passwordMismatchSay"));
        confirm.input.focus();
        return;
      }
      submit.disabled = true;
      var payload = { password: value };
      if (claim) payload.claimCode = claim.input.value;
      api("/setup/api/bootstrap", payload).then(function (result) {
        submit.disabled = false;
        if (result.status === 401) {
          if (claim) claim.input.setAttribute("aria-invalid", "true");
          error.hidden = false;
          error.textContent = t("claimCodeBad");
          say(t("claimCodeBad"));
          if (claim) claim.input.focus();
          return;
        }
        if (result.status === 409) {
          mode = "login";
          say(t("alreadyLocked"));
          renderLogin();
          return;
        }
        if (!result.ok) {
          password.input.setAttribute("aria-invalid", "true");
          error.hidden = false;
          error.textContent = t("passwordShort");
          say(t("savePasswordFail"));
          password.input.focus();
          return;
        }
        mode = "login";
        say(t("passwordSaved"));
        load();
      }).catch(function () {
        submit.disabled = false;
        error.hidden = false;
        error.textContent = t("reachFail");
        say(t("savePasswordFail"));
      });
    });
    app.append(
      el("header", { className: "mast" },
        el("p", { className: "kicker", text: t("kicker") }),
        el("div", { className: "actions" }, el("h1", { text: t("setup") }), langButton())
      ),
      el("section", { className: "card" }, form)
    );
  }

  function renderLogin() {
    paintLang();
    if (!app) return;
    app.replaceChildren();
    var hint = el("p", {
      id: "login-hint",
      className: "hint",
      text: t("loginHint")
    });
    var password = passwordField("setup-password", t("setupPassword"), "current-password", t("revealPassword"));
    password.input.required = true;
    password.input.setAttribute("aria-describedby", "login-hint");
    var created = passwordCreatedAt
      ? el("p", { id: "password-created", className: "hint", text: t("passwordCreated") + " " + passwordCreatedAt })
      : null;
    var error = el("p", { id: "login-error", className: "error" });
    error.hidden = true;
    var submit = el("button", { type: "submit", className: "primary", text: t("signIn") });
    var form = el("form", { method: "post", action: "/setup/api/login", "aria-labelledby": "login-title" },
      el("h2", { id: "login-title", text: t("loginTitle") }),
      hint,
      created,
      password.wrap,
      error,
      submit
    );
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      submit.disabled = true;
      error.hidden = true;
      password.input.removeAttribute("aria-invalid");
      api("/setup/api/login", { secret: password.input.value }).then(function (result) {
        submit.disabled = false;
        if (result.status === 429) {
          var seconds = result.data && Number(result.data.retryAfterSec);
          if (!Number.isFinite(seconds) || seconds < 1) seconds = 1;
          seconds = Math.ceil(seconds);
          var locked = t("tooManyAttempts").replace("{seconds}", String(seconds));
          password.input.setAttribute("aria-invalid", "true");
          error.hidden = false;
          error.textContent = locked;
          say(locked);
          password.input.focus();
          return;
        }
        if (!result.ok) {
          password.input.setAttribute("aria-invalid", "true");
          error.hidden = false;
          error.textContent = t("badPassword");
          say(t("signInFail"));
          password.input.focus();
          return;
        }
        say(t("signedIn"));
        load();
      }).catch(function () {
        submit.disabled = false;
        error.hidden = false;
        error.textContent = t("reachFail");
        say(t("signInFail"));
      });
    });
    app.append(
      el("header", { className: "mast" },
        el("p", { className: "kicker", text: t("kicker") }),
        el("div", { className: "actions" }, el("h1", { text: t("setup") }), langButton())
      ),
      el("section", { className: "card" }, form)
    );
  }

  function renderApp(state) {
    paintLang();
    if (!app) return;
    app.replaceChildren();
    var authStatus = (state.auth && state.auth.status) || "unknown";
    var connected = authStatus === "ok";
    var reauth = authStatus === "reauth_required";
    var label = connected
      ? state.environmentLabel || state.environmentId || t("kicker")
      : reauth
        ? t("reauth")
        : t("notConnected");
    var badgeKind = connected ? "ok" : reauth ? "bad" : "warn";
    var ingress = state.activeIngress || "idle";
    var readyBanner = el("p", { id: "ready-banner", className: "banner" });
    var mutedBanner = state.muted
      ? el("p", { id: "muted-banner", className: "banner warn", role: "status", text: t("mutedBanner") })
      : null;
    function paintReady() {
      var done = connected && !!state.webhookConfigured;
      readyBanner.className = done ? "banner ok" : "banner warn";
      if (done) readyBanner.textContent = t("readyAllDone").replace("{ingress}", ingress);
      else if (!connected && state.webhookConfigured) readyBanner.textContent = t("readyNeedT3");
      else if (connected && !state.webhookConfigured) readyBanner.textContent = t("readyNeedHook");
      else readyBanner.textContent = t("readyNeedBoth");
    }
    paintReady();
    var step = !connected ? "1" : state.webhookConfigured ? "3" : "2";
    var nav = el("nav", { className: "steps", "aria-label": t("progress") });
    [["1", t("stepConnect")], ["2", t("stepReceiver")], ["3", t("stepProxy")]].forEach(function (item) {
      var node = el("span", { text: item[0] + ". " + item[1] });
      if (item[0] === step) node.setAttribute("aria-current", "step");
      nav.append(node);
    });

    var t3 = urlField("t3-mcp-url", t("t3Url"), state.t3McpUrl);
    t3.input.required = true;
    var watch = check("watch-all", t("watchAll"), state.autoEnrollAll !== false);
    var t3Error = el("p", { className: "error" });
    t3Error.hidden = true;
    var t3Submit = el("button", { type: "submit", className: "primary", text: t("saveConnect") });
    var t3Form = el("form", { method: "post", action: "/setup/api/t3", "aria-labelledby": "step1-title" },
      el("h2", { id: "step1-title", text: t("step1Title") }),
      el("p", { className: "hint", text: t("t3Hint") }),
      badge(badgeKind, connected ? label + " · " + ingress : label),
      el("div", { className: "field" },
        el("label", { htmlFor: "environment-id", text: t("environmentId") }),
        copyControl("environment-id", typeof state.environmentId === "string" ? state.environmentId : "", t("copyEnvironmentId"), t("copiedEnvironmentId"))
      ),
      el("div", { className: "field" },
        el("label", { htmlFor: "bot-mcp-url", text: t("botMcpUrl") }),
        copyControl("bot-mcp-url", mcpUrl(), t("copyMcp"), t("copiedMcp"))
      ),
      t3.wrap,
      watch.wrap,
      t3Error,
      t3Submit
    );
    t3Form.addEventListener("submit", function (event) {
      event.preventDefault();
      t3Error.hidden = true;
      t3.input.removeAttribute("aria-invalid");
      t3Submit.disabled = true;
      api("/setup/api/t3", { t3McpUrl: t3.input.value.trim(), autoEnrollAll: watch.input.checked }).then(function (result) {
        t3Submit.disabled = false;
        if (!result.ok) {
          t3.input.setAttribute("aria-invalid", "true");
          t3Error.hidden = false;
          t3Error.textContent = t("t3UrlError");
          say(t("t3SaveFail"));
          t3.input.focus();
          return;
        }
        if (result.data && result.data.t3McpUrl) t3.input.value = result.data.t3McpUrl;
        say(t("t3Saved"));
        location.assign("/oauth/start");
      }).catch(function () {
        t3Submit.disabled = false;
        say(t("reachFail"));
      });
    });

    var kindSelect = el("select", { id: "webhook-kind", name: "webhook-kind" });
    ["ntfy", "discord", "slack", "feishu", "telegram", "bearer"].forEach(function (kind) {
      kindSelect.append(el("option", { value: kind, text: t("channel_" + kind) }));
    });
    kindSelect.value = state.webhookKind || "bearer";
    var channelHint = el("p", { id: "channel-hint", className: "hint" });
    kindSelect.setAttribute("aria-describedby", "channel-hint");
    var hook = urlField("webhook-url", t("webhookUrl"), "");
    var secret = passwordField("webhook-secret", t("bearerSecret"), "off", t("revealSecret"));
    var ntfyToken = passwordField("ntfy-token", t("ntfyToken"), "off", t("revealSecret"));
    var bot = passwordField("telegram-token", t("botToken"), "off", t("revealSecret"));
    var chat = textField("telegram-chat", t("chatId"));
    var hookError = el("p", { className: "error" });
    hookError.hidden = true;
    var ping = el("p", { className: "hint", text: state.webhookConfigured ? t("receiverSaved") : t("receiverMissing") });
    function savedKind() {
      return state.webhookKind || "bearer";
    }
    function sameChannel(kind) {
      return !!state.webhookConfigured && savedKind() === kind;
    }
    function applyKind() {
      var kind = kindSelect.value || "bearer";
      channelHint.textContent = t("hint_" + kind);
      hook.wrap.hidden = kind === "telegram";
      secret.wrap.hidden = kind !== "bearer";
      ntfyToken.wrap.hidden = kind !== "ntfy";
      bot.wrap.hidden = kind !== "telegram";
      chat.wrap.hidden = kind !== "telegram";
      hook.label.textContent = kind === "ntfy" ? t("topicOrUrl") : t("webhookUrl");
      hook.input.type = kind === "ntfy" ? "text" : "url";
      hook.input.setAttribute("autocomplete", kind === "ntfy" ? "off" : "url");
      hook.input.setAttribute("placeholder", kind === "ntfy" ? t("ntfyPlaceholder") : "https://");
      var configured = sameChannel(kind);
      hook.input.required = kind !== "telegram" && !configured;
      secret.input.required = kind === "bearer" && !configured;
      bot.input.required = kind === "telegram" && !configured;
      chat.input.required = kind === "telegram" && !configured;
      ntfyToken.input.required = false;
    }
    kindSelect.addEventListener("change", applyKind);
    applyKind();
    var hookSubmit = el("button", { type: "submit", className: "primary", text: t("saveWake") });
    var hookForm = el("form", { method: "post", action: "/setup/api/webhook", "aria-labelledby": "step2-title" },
      el("h2", { id: "step2-title", text: t("step2Title") }),
      el("div", { className: "field" }, el("label", { htmlFor: "webhook-kind", text: t("channelLabel") }), kindSelect),
      channelHint,
      hook.wrap,
      secret.wrap,
      ntfyToken.wrap,
      bot.wrap,
      chat.wrap,
      hookError,
      ping,
      hookSubmit
    );
    hookForm.addEventListener("submit", function (event) {
      event.preventDefault();
      hookError.hidden = true;
      hook.input.removeAttribute("aria-invalid");
      var kind = kindSelect.value || "bearer";
      var payload = { test: true, kind: kind };
      var same = sameChannel(kind);
      if (kind === "telegram") {
        if (bot.input.value) payload.webhookSecret = bot.input.value;
        if (chat.input.value.trim()) payload.chatId = chat.input.value.trim();
        if (!same && (!payload.webhookSecret || !payload.chatId)) {
          hookError.hidden = false;
          hookError.textContent = t("missingTelegram");
          say(t("missingSay"));
          bot.input.focus();
          return;
        }
      } else if (kind === "ntfy") {
        if (hook.input.value.trim()) payload.webhookUrl = hook.input.value.trim();
        if (ntfyToken.input.value) payload.webhookSecret = ntfyToken.input.value;
        if (!same && !payload.webhookUrl) {
          hook.input.setAttribute("aria-invalid", "true");
          hookError.hidden = false;
          hookError.textContent = t("missingTopic");
          say(t("missingSay"));
          hook.input.focus();
          return;
        }
      } else if (kind === "bearer") {
        if (hook.input.value.trim()) payload.webhookUrl = hook.input.value.trim();
        if (secret.input.value) payload.webhookSecret = secret.input.value;
        if (!same && (!payload.webhookUrl || !payload.webhookSecret)) {
          hook.input.setAttribute("aria-invalid", "true");
          hookError.hidden = false;
          hookError.textContent = t("missingBearer");
          say(t("missingSay"));
          hook.input.focus();
          return;
        }
      } else if (hook.input.value.trim()) {
        payload.webhookUrl = hook.input.value.trim();
      } else if (!same) {
        hook.input.setAttribute("aria-invalid", "true");
        hookError.hidden = false;
        hookError.textContent = t("missingUrl");
        say(t("missingSay"));
        hook.input.focus();
        return;
      }
      hookSubmit.disabled = true;
      api("/setup/api/webhook", payload).then(function (result) {
        hookSubmit.disabled = false;
        var outcome = result.data && result.data.ping ? result.data.ping.outcome : "";
        if (!result.ok) {
          hookError.hidden = false;
          hookError.textContent = kind === "bearer" ? t("webhookError") : kind === "telegram" ? t("missingTelegram") : t("webhookUrlError");
          say(t("saveReceiverFail"));
          hook.input.focus();
          return;
        }
        state.webhookConfigured = true;
        state.webhookKind = kind;
        if (kind === "telegram") state.webhookChatIdSet = true;
        applyKind();
        paintReady();
        var pingStatus = result.data && result.data.ping && typeof result.data.ping.status === "number" ? result.data.ping.status : 0;
        ping.className = outcome === "accepted" ? "badge ok" : "badge bad";
        if (outcome === "accepted") {
          ping.textContent = t("testAccepted");
        } else if (pingStatus === 401 || pingStatus === 403) {
          ping.textContent = t("testFailedAuth").replace("{status}", String(pingStatus));
        } else if (pingStatus > 0) {
          ping.textContent = t("testFailedHttp").replace("{status}", String(pingStatus));
        } else {
          ping.textContent = t("testFailed");
        }
        say(ping.textContent);
        secret.input.value = "";
        ntfyToken.input.value = "";
        bot.input.value = "";
      }).catch(function () {
        hookSubmit.disabled = false;
        say(t("reachFail"));
      });
    });

    var DENY_HINTS = {
      pull_request_merge: "denyMerge",
      pull_request_create: "denyCreate",
      t3_project_delete: "denyDelete"
    };
    var denyBoxes = QUICK.map(function (name) {
      var listed = Array.isArray(state.mcpProxyDenyTools) ? state.mcpProxyDenyTools : [];
      return denyTool(name, DENY_HINTS[name] || name, listed.indexOf(name) !== -1);
    });
    var custom = el("input", {
      id: "deny-custom",
      name: "deny-custom",
      type: "text",
      autocomplete: "off",
      autocapitalize: "none",
      autocorrect: "off",
      spellcheck: "false"
    });
    var known = {};
    QUICK.forEach(function (name) { known[name] = true; });
    var extras = (Array.isArray(state.mcpProxyDenyTools) ? state.mcpProxyDenyTools : []).filter(function (name) {
      return !known[name];
    });
    custom.value = extras.join(", ");
    var proxyOn = check("proxy-enable", t("proxyEnable"), !!state.mcpProxyEnabled);
    var proxyError = el("p", { className: "error" });
    proxyError.hidden = true;
    var secretBox = el("div");
    if (oneTime) {
      secretBox.append(
        el("p", { className: "hint", text: t("tokenOnce") }),
        copyControl("proxy-token", oneTime, t("copyToken"), t("copiedToken"))
      );
    } else if (state.mcpProxySecretSet) {
      secretBox.append(el("p", { className: "hint", text: t("tokenSaved") }));
    }
    function denyList() {
      var names = [];
      denyBoxes.forEach(function (box) { if (box.input.checked) names.push(box.input.id.slice(5)); });
      custom.value.split(",").forEach(function (part) {
        var trimmed = part.trim();
        if (trimmed && names.indexOf(trimmed) === -1) names.push(trimmed);
      });
      return names;
    }
    function mcpUrl() {
      var base = (state.publicBaseUrl || location.origin || "").replace(/\\/+$/, "");
      return base + "/mcp";
    }
    var saveProxy = el("button", { type: "submit", className: "primary", text: t("saveProxy") });
    var rotate = el("button", { type: "button", className: "ghost", text: t("rotate") });
    var advanced = el("details", { id: "static-bearer" });
    if (oneTime) advanced.open = true;
    advanced.append(
      el("summary", { text: t("staticBearer") }),
      el("p", { className: "hint", text: t("staticBearerHint") }),
      el("p", { className: "hint", text: t("rotateWarn") }),
      secretBox,
      el("div", { className: "actions" }, rotate)
    );
    var proxyForm = el("form", { method: "post", action: "/setup/api/proxy", "aria-labelledby": "step3-title" });
    var summary = el("summary", { id: "step3-title", text: t("step3Title") });
    var details = el("details");
    if (state.mcpProxyEnabled || oneTime) details.open = true;
    details.append(summary, proxyForm);
    proxyForm.append(
      proxyOn.wrap,
      el("p", { id: "proxy-hint", className: "hint", text: t("proxyHint") }),
      el("p", { className: "hint", text: t("denyIntro") }),
      denyBoxes[0].wrap, denyBoxes[1].wrap, denyBoxes[2].wrap,
      el("div", { className: "field" }, el("label", { htmlFor: "deny-custom", text: t("denyCustom") }), custom),
      el("div", { className: "field" }, el("label", { htmlFor: "mcp-url", text: t("mcpUrl") }), copyControl("mcp-url", mcpUrl(), t("copyMcp"), t("copiedMcp")))
    );
    proxyForm.append(advanced, proxyError, el("div", { className: "actions" }, saveProxy));
    function sendProxy(rotateSecret) {
      proxyError.hidden = true;
      saveProxy.disabled = true;
      rotate.disabled = true;
      api("/setup/api/proxy", {
        enableMcpProxy: proxyOn.input.checked,
        denyTools: denyList(),
        rotateSecret: rotateSecret
      }).then(function (result) {
        saveProxy.disabled = false;
        rotate.disabled = false;
        if (!result.ok) {
          proxyError.hidden = false;
          proxyError.textContent = t("proxyError");
          say(t("proxyFail"));
          return;
        }
        oneTime = result.data && result.data.generatedSecret ? result.data.generatedSecret : "";
        say(oneTime ? t("tokenGenerated") : t("proxySaved"));
        return load();
      }).catch(function () {
        saveProxy.disabled = false;
        rotate.disabled = false;
        say(t("reachFail"));
      });
    }
    proxyForm.addEventListener("submit", function (event) {
      event.preventDefault();
      sendProxy(false);
    });
    rotate.addEventListener("click", function () { sendProxy(true); });

    var eventsBox = el("div");
    function paintEvents(data) {
      eventsBox.replaceChildren(renderEvents(data));
    }
    paintEvents(state);
    var footerP = el("p", { id: "setup-status" });
    function paintStatus(data) {
      var counts = (data && data.outbox) || {};
      var at = data && typeof data.lastSyncAt === "string" ? data.lastSyncAt : "";
      var line = t("ingress") + " " + ((data && data.activeIngress) || "idle") +
        " · " + t("authWord") + " " + ((data && data.auth && data.auth.status) || "unknown") +
        " · " + t("registrations") + " " + String((data && data.registrationCount) || 0) +
        " · " + t("outboxPending") + " " + String(counts.pending || 0) +
        " · " + t("failedWord") + " " + String(counts.failed || 0);
      if (at) line += " · " + t("lastSync") + " " + at;
      var err = data && typeof data.lastSyncError === "string" ? data.lastSyncError : "";
      if (err) line += " · " + err;
      footerP.textContent = line;
    }
    paintStatus(state);
    var syncLine = el("p", { id: "sync-status", className: "hint" });
    function paintSync(data) {
      var at = data && typeof data.lastSyncAt === "string" && data.lastSyncAt ? data.lastSyncAt : t("neverSynced");
      var err = data && typeof data.lastSyncError === "string" ? data.lastSyncError : "";
      var line = t("lastSync") + " " + at;
      if (err) line += " · " + err;
      syncLine.textContent = line;
    }
    paintSync(state);
    var refresh = el("button", { type: "button", id: "events-refresh", className: "ghost", text: t("refresh") });
    refresh.addEventListener("click", function () {
      refresh.disabled = true;
      api("/setup/api/state").then(function (result) {
        refresh.disabled = false;
        if (!result.ok) {
          say(t("reachFail"));
          return;
        }
        paintEvents(result.data || {});
        paintStatus(result.data || {});
        paintSync(result.data || {});
        say(t("refreshed"));
      }).catch(function () {
        refresh.disabled = false;
        say(t("reachFail"));
      });
    });
    var sync = el("button", { type: "button", id: "sync-now", className: "ghost", text: t("syncNow") });
    sync.addEventListener("click", function () {
      sync.disabled = true;
      api("/setup/api/sync", {}).then(function (result) {
        sync.disabled = false;
        if (!result.ok) {
          say(t("syncFail"));
          return;
        }
        var data = result.data || {};
        if (typeof data.lastSyncAt === "string") state.lastSyncAt = data.lastSyncAt;
        state.lastSyncError = typeof data.lastSyncError === "string" ? data.lastSyncError : "";
        if (typeof data.registrationCount === "number") state.registrationCount = data.registrationCount;
        if (typeof data.ingress === "string") state.activeIngress = data.ingress;
        paintStatus(state);
        paintSync(state);
        say(t("synced"));
      }).catch(function () {
        sync.disabled = false;
        say(t("reachFail"));
      });
    });

    var logout = el("button", { type: "button", className: "ghost", text: t("signOut") });
    var mute = el("button", {
      type: "button",
      id: "mute-toggle",
      className: "ghost",
      text: state.muted ? t("resumeNotifications") : t("pauseNotifications")
    });
    mute.addEventListener("click", function () {
      mute.disabled = true;
      api("/setup/api/prefs", { muted: !state.muted }).then(function (result) {
        mute.disabled = false;
        if (!result.ok) {
          say(t("reachFail"));
          return;
        }
        say(state.muted ? t("resumeSaved") : t("muteSaved"));
        return load();
      }).catch(function () {
        mute.disabled = false;
        say(t("reachFail"));
      });
    });
    logout.addEventListener("click", function () {
      api("/setup/api/logout", {}).then(function () {
        oneTime = "";
        say(t("signedOut"));
        renderLogin();
      });
    });
    app.append(
      el("header", { className: "mast" },
        el("p", { className: "kicker", text: t("kicker") }),
        el("div", { className: "actions" }, el("h1", { text: t("setup") }), mute, logout, langButton())
      ),
      oauthOk ? el("p", { className: "banner", text: t("oauthOk") }) : null,
      mutedBanner,
      readyBanner,
      nav,
      el("section", { className: "card" }, t3Form),
      el("section", { className: "card" }, hookForm, extraSection(state)),
      el("section", { className: "card" }, details),
      el("section", { className: "card" }, passwordCard()),
      el("section", { className: "card", id: "recent-events-card" },
        el("div", { className: "actions" }, el("h2", { id: "events-title", text: t("eventsTitle") }), refresh, sync),
        syncLine,
        eventsBox
      ),
      el("footer", {}, footerP)
    );
  }

  function showGate() {
    if (mode === "bootstrap") renderBootstrap();
    else renderLogin();
  }

  function load() {
    return api("/setup/api/state").then(function (result) {
      if (!result.ok) {
        showGate();
        return;
      }
      renderApp(result.data || {});
    }).catch(function () {
      say(t("reachFail"));
      showGate();
    });
  }

  load();
})();
</script>
</body>
</html>
`;
}
