export function renderSetupHtml(input: { initialized: boolean; adminSecretConfigured?: boolean }): string {
  const configured = input.adminSecretConfigured ? "true" : "false";
  const mode = input.initialized ? "login" : "bootstrap";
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
input, button { font: inherit; font-size: max(1rem, 1em); }
input[type="url"], input[type="password"], input[type="text"] {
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
</style>
</head>
<body data-setup-mode="${mode}" data-admin-configured="${configured}">
<main id="app"></main>
<div id="status" role="status" aria-live="polite" class="visually-hidden"></div>
<noscript><p>This setup page needs JavaScript.</p></noscript>
<script>
(function () {
  var app = document.querySelector("#app");
  var live = document.querySelector("#status");
  var mode = document.body.dataset.setupMode === "bootstrap" ? "bootstrap" : "login";
  var oauthOk = new URLSearchParams(location.search).get("oauth") === "ok";
  var oneTime = "";
  var QUICK = ["pull_request_merge", "pull_request_create", "t3_project_delete"];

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
    var toggle = el("button", { type: "button", className: "ghost", text: "Show password" });
    toggle.setAttribute("aria-pressed", "false");
    var warning = el("span", {
      id: id + "-warn",
      className: "visually-hidden",
      text: revealedWarning || "Warning: this will display your secret on the screen."
    });
    toggle.setAttribute("aria-describedby", id + "-warn");
    toggle.addEventListener("click", function () {
      var show = input.type === "password";
      input.type = show ? "text" : "password";
      var next = show ? "Hide password" : "Show password";
      toggle.textContent = next;
      toggle.setAttribute("aria-label", next);
      toggle.setAttribute("aria-pressed", show ? "true" : "false");
    });
    var wrap = el("div", { className: "field" },
      el("label", { htmlFor: id, text: labelText }),
      el("div", { className: "secret-row" }, input, toggle),
      warning
    );
    return { wrap: wrap, input: input };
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
    return {
      wrap: el("div", { className: "field" }, el("label", { htmlFor: id, text: labelText }), input),
      input: input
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
        say("Select the value and copy it.");
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(function () { say(doneText); }, fail);
      } else {
        fail();
      }
    });
    return el("div", { className: "secret-row" }, input, button);
  }

  var passwordReveal = "Warning: this will display your password on the screen.";

  function renderBootstrap() {
    if (!app) return;
    app.replaceChildren();
    var hint = el("p", {
      id: "bootstrap-hint",
      className: "hint",
      text: "Choose a password (at least 8 characters) to lock this setup page. You only set this once."
    });
    var password = passwordField("setup-password", "New password", "new-password", passwordReveal);
    password.input.required = true;
    password.input.minLength = 8;
    password.input.maxLength = 256;
    password.input.setAttribute("enterkeyhint", "next");
    password.input.setAttribute("aria-describedby", "bootstrap-hint");
    var confirm = passwordField("setup-password-confirm", "Confirm password", "new-password", passwordReveal);
    confirm.input.required = true;
    confirm.input.minLength = 8;
    confirm.input.maxLength = 256;
    var error = el("p", { id: "bootstrap-error", className: "error" });
    error.hidden = true;
    var submit = el("button", { type: "submit", className: "primary", text: "Create password" });
    var form = el("form", { method: "post", action: "/setup/api/bootstrap", "aria-labelledby": "bootstrap-title" },
      el("h2", { id: "bootstrap-title", text: "Create a setup password" }),
      hint,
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
        error.textContent = "Choose a password at least 8 characters long.";
        say("Password is too short.");
        password.input.focus();
        return;
      }
      if (value !== again) {
        confirm.input.setAttribute("aria-invalid", "true");
        error.hidden = false;
        error.textContent = "Those passwords do not match.";
        say("Passwords do not match.");
        confirm.input.focus();
        return;
      }
      submit.disabled = true;
      api("/setup/api/bootstrap", { password: value }).then(function (result) {
        submit.disabled = false;
        if (result.status === 409) {
          mode = "login";
          say("Setup is already locked.");
          renderLogin();
          return;
        }
        if (!result.ok) {
          password.input.setAttribute("aria-invalid", "true");
          error.hidden = false;
          error.textContent = "Choose a password at least 8 characters long.";
          say("Could not save the password.");
          password.input.focus();
          return;
        }
        mode = "login";
        say("Password saved.");
        load();
      }).catch(function () {
        submit.disabled = false;
        error.hidden = false;
        error.textContent = "Could not reach the worker.";
        say("Could not save the password.");
      });
    });
    app.append(
      el("header", { className: "mast" }, el("p", { className: "kicker", text: "T3 Wake Bridge" }), el("h1", { text: "Setup" })),
      el("section", { className: "card" }, form)
    );
  }

  function renderLogin() {
    if (!app) return;
    app.replaceChildren();
    var hint = el("p", {
      id: "login-hint",
      className: "hint",
      text: "Enter your setup password (stays signed in for 12 hours)."
    });
    var password = passwordField("setup-password", "Setup password", "current-password", passwordReveal);
    password.input.required = true;
    password.input.setAttribute("aria-describedby", "login-hint");
    var error = el("p", { id: "login-error", className: "error" });
    error.hidden = true;
    var submit = el("button", { type: "submit", className: "primary", text: "Sign in" });
    var form = el("form", { method: "post", action: "/setup/api/login", "aria-labelledby": "login-title" },
      el("h2", { id: "login-title", text: "Sign in" }),
      hint,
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
        if (!result.ok) {
          password.input.setAttribute("aria-invalid", "true");
          error.hidden = false;
          error.textContent = "That password was not accepted.";
          say("Sign-in failed.");
          password.input.focus();
          return;
        }
        say("Signed in.");
        load();
      }).catch(function () {
        submit.disabled = false;
        error.hidden = false;
        error.textContent = "Could not reach the worker.";
        say("Sign-in failed.");
      });
    });
    app.append(
      el("header", { className: "mast" }, el("p", { className: "kicker", text: "T3 Wake Bridge" }), el("h1", { text: "Setup" })),
      el("section", { className: "card" }, form)
    );
  }

  function renderApp(state) {
    if (!app) return;
    app.replaceChildren();
    var authStatus = (state.auth && state.auth.status) || "unknown";
    var connected = authStatus === "ok";
    var reauth = authStatus === "reauth_required";
    var label = connected
      ? state.environmentLabel || state.environmentId || "Connected"
      : reauth
        ? "Re-authorization required"
        : "Not connected yet";
    var badgeKind = connected ? "ok" : reauth ? "bad" : "warn";
    var ingress = state.activeIngress || "idle";
    var step = !connected ? "1" : state.webhookConfigured ? "3" : "2";
    var nav = el("nav", { className: "steps", "aria-label": "Setup progress" });
    [["1", "Connect T3 Code"], ["2", "Connect receiver"], ["3", "Optional proxy"]].forEach(function (item) {
      var node = el("span", { text: item[0] + ". " + item[1] });
      if (item[0] === step) node.setAttribute("aria-current", "step");
      nav.append(node);
    });

    var t3 = urlField("t3-mcp-url", "T3 MCP URL", state.t3McpUrl);
    t3.input.required = true;
    var watch = check("watch-all", "Watch all threads", state.autoEnrollAll !== false);
    var t3Error = el("p", { className: "error" });
    t3Error.hidden = true;
    var t3Submit = el("button", { type: "submit", className: "primary", text: "Save & Connect T3" });
    var t3Form = el("form", { method: "post", action: "/setup/api/t3", "aria-labelledby": "step1-title" },
      el("h2", { id: "step1-title", text: "Step 1. Connect T3 Code" }),
      badge(badgeKind, connected ? label + " · " + ingress : label),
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
          t3Error.textContent = "Use an https URL with no username or password.";
          say("Could not save the T3 URL.");
          t3.input.focus();
          return;
        }
        say("Saved. Opening T3 sign-in.");
        location.assign("/oauth/start");
      }).catch(function () {
        t3Submit.disabled = false;
        say("Could not reach the worker.");
      });
    });

    var hook = urlField("webhook-url", "Webhook URL", "");
    hook.input.required = !state.webhookConfigured;
    var secret = passwordField("webhook-secret", "Bearer secret", "off");
    secret.input.required = !state.webhookConfigured;
    var hookError = el("p", { className: "error" });
    hookError.hidden = true;
    var ping = el("p", { className: "hint", text: state.webhookConfigured ? "Receiver saved." : "Receiver not saved." });
    var hookSubmit = el("button", { type: "submit", className: "primary", text: "Save & Send Test Wake" });
    var hookForm = el("form", { method: "post", action: "/setup/api/webhook", "aria-labelledby": "step2-title" },
      el("h2", { id: "step2-title", text: "Step 2. Connect receiver" }),
      el("p", { className: "hint", text: "Cursor Automations, a Grok Bot webhook, or any HTTPS receiver that accepts a Bearer secret." }),
      hook.wrap,
      secret.wrap,
      hookError,
      ping,
      hookSubmit
    );
    hookForm.addEventListener("submit", function (event) {
      event.preventDefault();
      hookError.hidden = true;
      var payload = { test: true };
      if (hook.input.value.trim()) payload.webhookUrl = hook.input.value.trim();
      if (secret.input.value) payload.webhookSecret = secret.input.value;
      if (!state.webhookConfigured && (!payload.webhookUrl || !payload.webhookSecret)) {
        hook.input.setAttribute("aria-invalid", "true");
        hookError.hidden = false;
        hookError.textContent = "Enter the webhook URL and bearer secret.";
        say("Receiver details are missing.");
        hook.input.focus();
        return;
      }
      hookSubmit.disabled = true;
      api("/setup/api/webhook", payload).then(function (result) {
        hookSubmit.disabled = false;
        var outcome = result.data && result.data.ping ? result.data.ping.outcome : "";
        if (!result.ok) {
          hookError.hidden = false;
          hookError.textContent = "Use an https webhook URL and a non-empty secret.";
          say("Could not save the receiver.");
          hook.input.focus();
          return;
        }
        ping.className = outcome === "accepted" ? "badge ok" : "badge bad";
        ping.textContent = outcome === "accepted" ? "Test wake accepted." : "Test wake failed.";
        say(ping.textContent);
        secret.input.value = "";
      }).catch(function () {
        hookSubmit.disabled = false;
        say("Could not reach the worker.");
      });
    });

    var denyBoxes = QUICK.map(function (name) {
      var listed = Array.isArray(state.mcpProxyDenyTools) ? state.mcpProxyDenyTools : [];
      return check("deny-" + name, name, listed.indexOf(name) !== -1);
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
    var proxyOn = check("proxy-enable", "Enable /mcp proxy", !!state.mcpProxyEnabled);
    var proxyError = el("p", { className: "error" });
    proxyError.hidden = true;
    var secretBox = el("div");
    if (oneTime) {
      secretBox.append(
        el("p", { className: "hint", text: "Copy this proxy token now. It will not be shown again." }),
        copyControl("proxy-token", oneTime, "Copy token", "Copied the proxy token.")
      );
    } else if (state.mcpProxySecretSet) {
      secretBox.append(el("p", { className: "hint", text: "A proxy token is saved. Rotate it to see a new one." }));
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
    var saveProxy = el("button", { type: "submit", className: "primary", text: "Save proxy" });
    var rotate = el("button", { type: "button", className: "ghost", text: "Rotate" });
    var proxyForm = el("form", { method: "post", action: "/setup/api/proxy", "aria-labelledby": "step3-title" });
    var summary = el("summary", { id: "step3-title", text: "Step 3. Optional /mcp proxy" });
    var details = el("details");
    if (state.mcpProxyEnabled || oneTime) details.open = true;
    details.append(summary, proxyForm);
    proxyForm.append(
      proxyOn.wrap,
      el("p", { className: "hint", text: "Block tools the proxy must never forward." }),
      denyBoxes[0].wrap, denyBoxes[1].wrap, denyBoxes[2].wrap,
      el("div", { className: "field" }, el("label", { htmlFor: "deny-custom", text: "More denied tools" }), custom),
      el("div", { className: "field" }, el("label", { htmlFor: "mcp-url", text: "MCP URL" }), copyControl("mcp-url", mcpUrl(), "Copy MCP URL", "Copied the MCP URL.")),
      secretBox,
      proxyError,
      el("div", { className: "actions" }, saveProxy, rotate)
    );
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
          proxyError.textContent = "Could not save the proxy settings.";
          say("Could not save the proxy.");
          return;
        }
        oneTime = result.data && result.data.generatedSecret ? result.data.generatedSecret : "";
        say(oneTime ? "Proxy token generated. Copy it now." : "Proxy settings saved.");
        return load();
      }).catch(function () {
        saveProxy.disabled = false;
        rotate.disabled = false;
        say("Could not reach the worker.");
      });
    }
    proxyForm.addEventListener("submit", function (event) {
      event.preventDefault();
      sendProxy(false);
    });
    rotate.addEventListener("click", function () { sendProxy(true); });

    var logout = el("button", { type: "button", className: "ghost", text: "Sign out" });
    logout.addEventListener("click", function () {
      api("/setup/api/logout", {}).then(function () {
        oneTime = "";
        say("Signed out.");
        renderLogin();
      });
    });
    var counts = state.outbox || {};
    app.append(
      el("header", { className: "mast" },
        el("p", { className: "kicker", text: "T3 Wake Bridge" }),
        el("div", { className: "actions" }, el("h1", { text: "Setup" }), logout)
      ),
      oauthOk ? el("p", { className: "banner", text: "T3 is connected. This page shows the machine that just signed in." }) : null,
      nav,
      el("section", { className: "card" }, t3Form),
      el("section", { className: "card" }, hookForm),
      el("section", { className: "card" }, details),
      el("footer", {}, el("p", {
        text: "Ingress " + ingress +
          " · auth " + ((state.auth && state.auth.status) || "unknown") +
          " · registrations " + String(state.registrationCount || 0) +
          " · outbox pending " + String(counts.pending || 0) +
          " · failed " + String(counts.failed || 0)
      }))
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
      say("Could not reach the worker.");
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
