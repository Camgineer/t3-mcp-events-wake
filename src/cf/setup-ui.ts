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

  var COPY = {
    en: {
      kicker: "T3 Wake Bridge",
      setup: "Setup",
      langLabel: "Switch language",
      bootstrapTitle: "Create a setup password",
      bootstrapHint: "Choose a password (at least 8 characters) to lock this setup page. You only set this once.",
      newPassword: "New password",
      confirmPassword: "Confirm password",
      createPassword: "Create password",
      passwordShort: "Choose a password at least 8 characters long.",
      passwordTooShort: "Password is too short.",
      passwordMismatch: "Those passwords do not match.",
      passwordMismatchSay: "Passwords do not match.",
      passwordSaved: "Password saved.",
      alreadyLocked: "Setup is already locked.",
      savePasswordFail: "Could not save the password.",
      reachFail: "Could not reach the worker.",
      loginTitle: "Sign in",
      loginHint: "Enter your setup password (stays signed in for 12 hours).",
      setupPassword: "Setup password",
      signIn: "Sign in",
      signInFail: "Sign-in failed.",
      badPassword: "That password was not accepted.",
      signedIn: "Signed in.",
      signedOut: "Signed out.",
      progress: "Setup progress",
      stepConnect: "Connect T3 Code",
      stepReceiver: "Connect receiver",
      stepProxy: "Optional proxy",
      step1Title: "Step 1. Connect T3 Code",
      step2Title: "Step 2. Connect receiver",
      step3Title: "Step 3. Optional /mcp proxy",
      t3Hint: "T3 Settings → MCP → Copy URL. A missing /mcp is added automatically.",
      t3Url: "T3 MCP URL",
      watchAll: "Watch all threads",
      saveConnect: "Save & Connect T3",
      t3UrlError: "Use an https URL with no username or password.",
      t3SaveFail: "Could not save the T3 URL.",
      t3Saved: "Saved. Opening T3 sign-in.",
      reauth: "Re-authorization required",
      notConnected: "Not connected yet",
      channelLabel: "Notification channel",
      channel_ntfy: "ntfy.sh — 5s mobile push, no signup",
      channel_discord: "Discord Webhook (1 URL)",
      channel_slack: "Slack Incoming Webhook (1 URL)",
      channel_feishu: "Feishu / Lark Bot (1 URL)",
      channel_telegram: "Telegram Bot (Token + Chat ID)",
      channel_bearer: "Grok Bot / Cursor Automations / Bearer Webhook",
      hint_ntfy: "Install the ntfy app, pick a topic, and paste the topic name or the topic URL. A token is optional.",
      hint_discord: "Discord channel → Integrations → Webhooks → New Webhook → Copy Webhook URL.",
      hint_slack: "Slack → Apps → Incoming Webhooks → Add to channel → Copy the webhook URL.",
      hint_feishu: "Feishu group → Settings → Bots → Custom Bot → Copy the webhook URL.",
      hint_telegram: "Create a bot with @BotFather, then paste the bot token and the chat ID.",
      hint_bearer: "Cursor Automations, a Grok Bot webhook, or any HTTPS receiver that accepts a Bearer secret.",
      webhookUrl: "Webhook URL",
      topicOrUrl: "Topic or URL",
      ntfyPlaceholder: "topic or https://ntfy.sh/topic",
      bearerSecret: "Bearer secret",
      ntfyToken: "Optional token",
      botToken: "Bot token",
      chatId: "Chat ID",
      saveWake: "Save & Send Test Wake",
      receiverSaved: "Receiver saved.",
      receiverMissing: "Receiver not saved.",
      missingBearer: "Enter the webhook URL and bearer secret.",
      missingUrl: "Enter the webhook URL.",
      missingTelegram: "Enter the bot token and chat ID.",
      missingTopic: "Enter a topic name or an https topic URL.",
      missingSay: "Receiver details are missing.",
      webhookError: "Use an https webhook URL and a non-empty secret.",
      webhookUrlError: "Use an https webhook URL.",
      testAccepted: "Test wake accepted.",
      testFailed: "Test wake failed.",
      testFailedAuth: "Test wake failed (HTTP {status}: invalid secret or unauthorized).",
      testFailedHttp: "Test wake failed (HTTP {status}).",
      readyAllDone: "Setup complete! Connected to T3 ({ingress}) and receiver saved — new thread wakes will deliver automatically.",
      readyNeedT3: "1 step left: finish Step 1 (Connect T3 Code) and approve sign-in.",
      readyNeedHook: "1 step left: pick a notification channel in Step 2 and send a test wake.",
      readyNeedBoth: "Complete Step 1 and Step 2 below to start receiving wakes (Step 3 is optional).",
      saveReceiverFail: "Could not save the receiver.",
      proxyEnable: "Enable /mcp proxy",
      proxyHint: "Block tools the proxy must never forward.",
      denyCustom: "More denied tools",
      mcpUrl: "MCP URL",
      copyMcp: "Copy MCP URL",
      copiedMcp: "Copied the MCP URL.",
      copyToken: "Copy token",
      copiedToken: "Copied the proxy token.",
      tokenOnce: "Copy this proxy token now. It will not be shown again.",
      tokenSaved: "A proxy token is saved. Rotate it to see a new one.",
      saveProxy: "Save proxy",
      rotate: "Rotate",
      proxyError: "Could not save the proxy settings.",
      proxyFail: "Could not save the proxy.",
      proxySaved: "Proxy settings saved.",
      tokenGenerated: "Proxy token generated. Copy it now.",
      signOut: "Sign out",
      oauthOk: "T3 is connected. This page shows the machine that just signed in.",
      selectCopy: "Select the value and copy it.",
      showPassword: "Show password",
      hidePassword: "Hide password",
      revealPassword: "Warning: this will display your password on the screen.",
      revealSecret: "Warning: this will display your secret on the screen.",
      eventsTitle: "Recent events",
      refresh: "Refresh",
      eventsEmpty: "No events yet.",
      refreshed: "Events refreshed.",
      ingress: "Ingress",
      authWord: "auth",
      registrations: "registrations",
      outboxPending: "outbox pending",
      failedWord: "failed",
      tooManyAttempts: "Too many failed attempts. Try again in {seconds}s.",
      lastSync: "Last sync"
    },
    zh: {
      kicker: "T3 Wake Bridge",
      setup: "设置",
      langLabel: "切换语言",
      bootstrapTitle: "创建访问密码",
      bootstrapHint: "设置一个至少 8 位的密码来锁定本页。只需设置一次。",
      newPassword: "新密码",
      confirmPassword: "确认密码",
      createPassword: "创建密码",
      passwordShort: "密码至少需要 8 位。",
      passwordTooShort: "密码太短。",
      passwordMismatch: "两次输入的密码不一致。",
      passwordMismatchSay: "密码不一致。",
      passwordSaved: "密码已保存。",
      alreadyLocked: "设置页已经锁定。",
      savePasswordFail: "没能保存密码。",
      reachFail: "连不上 Worker。",
      loginTitle: "登录",
      loginHint: "输入设置密码（登录状态保持 12 小时）。",
      setupPassword: "设置密码",
      signIn: "登录",
      signInFail: "登录失败。",
      badPassword: "密码不正确。",
      signedIn: "已登录。",
      signedOut: "已退出。",
      progress: "设置进度",
      stepConnect: "连接 T3 Code",
      stepReceiver: "连接接收端",
      stepProxy: "可选代理",
      step1Title: "第 1 步. 连接 T3 Code",
      step2Title: "第 2 步. 连接接收端",
      step3Title: "第 3 步. 可选 /mcp 代理",
      t3Hint: "T3 设置 → MCP → 复制 URL。缺少 /mcp 会自动补上。",
      t3Url: "T3 MCP URL",
      watchAll: "监听全部线程",
      saveConnect: "保存并连接 T3",
      t3UrlError: "请使用不含用户名和密码的 https URL。",
      t3SaveFail: "没能保存 T3 URL。",
      t3Saved: "已保存。正在打开 T3 登录。",
      reauth: "需要重新授权",
      notConnected: "尚未连接",
      channelLabel: "通知渠道",
      channel_ntfy: "ntfy.sh — 5 秒手机推送，免注册",
      channel_discord: "Discord Webhook（仅需 1 个 URL）",
      channel_slack: "Slack Incoming Webhook（仅需 1 个 URL）",
      channel_feishu: "飞书自定义机器人（仅需 1 个 URL）",
      channel_telegram: "Telegram Bot（Token + Chat ID）",
      channel_bearer: "Grok Bot / Cursor Automations / Bearer Webhook",
      hint_ntfy: "安装 ntfy App，选定主题，粘贴主题名或主题 URL。Token 可选。",
      hint_discord: "Discord 频道 → 整合 → Webhook → 新建 → 复制 Webhook URL。",
      hint_slack: "Slack → 应用 → Incoming Webhooks → 添加到频道 → 复制 Webhook URL。",
      hint_feishu: "飞书群 → 设置 → 群机器人 → 自定义机器人 → 复制 Webhook URL。",
      hint_telegram: "用 @BotFather 创建机器人，然后粘贴 Bot Token 和 Chat ID。",
      hint_bearer: "Grok Bot、Cursor Automations，或任何接受 Bearer 密钥的 HTTPS 接收端。",
      webhookUrl: "Webhook URL",
      topicOrUrl: "主题或 URL",
      ntfyPlaceholder: "主题名或 https://ntfy.sh/主题",
      bearerSecret: "Bearer 密钥",
      ntfyToken: "可选 Token",
      botToken: "Bot Token",
      chatId: "Chat ID",
      saveWake: "保存并发送测试唤醒",
      receiverSaved: "接收端已保存。",
      receiverMissing: "接收端尚未保存。",
      missingBearer: "请填写 Webhook URL 和 Bearer 密钥。",
      missingUrl: "请填写 Webhook URL。",
      missingTelegram: "请填写 Bot Token 和 Chat ID。",
      missingTopic: "请填写主题名或 https 主题 URL。",
      missingSay: "接收端信息不完整。",
      webhookError: "请使用 https Webhook URL，并填写非空密钥。",
      webhookUrlError: "请使用 https Webhook URL。",
      testAccepted: "测试唤醒已接受。",
      testFailed: "测试唤醒失败。",
      testFailedAuth: "测试唤醒失败（HTTP {status}：密钥不正确或无权限）。",
      testFailedHttp: "测试唤醒失败（HTTP {status}）。",
      readyAllDone: "全部配置完成！已连接 T3（{ingress}）并保存接收端，新任务完成后将自动推送唤醒。",
      readyNeedT3: "还差 1 步：请完成下方「第 1 步. 连接 T3 Code」并同意授权登录。",
      readyNeedHook: "还差 1 步：请在下方「第 2 步. 连接接收端」选一个通知渠道并点测试唤醒。",
      readyNeedBoth: "按顺序完成「第 1 步」和「第 2 步」即可启用自动唤醒（第 3 步可选）。",
      saveReceiverFail: "没能保存接收端。",
      proxyEnable: "启用 /mcp 代理",
      proxyHint: "勾选代理绝不能转发的工具。",
      denyCustom: "其他禁用工具",
      mcpUrl: "MCP URL",
      copyMcp: "复制 MCP URL",
      copiedMcp: "已复制 MCP URL。",
      copyToken: "复制令牌",
      copiedToken: "已复制代理令牌。",
      tokenOnce: "请立即复制这个代理令牌。之后不会再显示。",
      tokenSaved: "已保存代理令牌。轮换后才能看到新令牌。",
      saveProxy: "保存代理",
      rotate: "轮换",
      proxyError: "没能保存代理设置。",
      proxyFail: "没能保存代理。",
      proxySaved: "代理设置已保存。",
      tokenGenerated: "已生成代理令牌。请立即复制。",
      signOut: "退出",
      oauthOk: "T3 已连接。本页显示的是刚刚登录的这台机器。",
      selectCopy: "请选中内容并复制。",
      showPassword: "显示密码",
      hidePassword: "隐藏密码",
      revealPassword: "警告：这会把密码显示在屏幕上。",
      revealSecret: "警告：这会把密钥显示在屏幕上。",
      eventsTitle: "最近事件",
      refresh: "刷新",
      eventsEmpty: "还没有事件。",
      refreshed: "事件已刷新。",
      ingress: "入口",
      authWord: "登录状态",
      registrations: "登记",
      outboxPending: "待发送",
      failedWord: "失败",
      tooManyAttempts: "登录失败次数过多，请 {seconds} 秒后再试。",
      lastSync: "上次同步"
    }
  };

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
      list.append(item);
    });
    return list;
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
      api("/setup/api/bootstrap", { password: value }).then(function (result) {
        submit.disabled = false;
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
    var error = el("p", { id: "login-error", className: "error" });
    error.hidden = true;
    var submit = el("button", { type: "submit", className: "primary", text: t("signIn") });
    var form = el("form", { method: "post", action: "/setup/api/login", "aria-labelledby": "login-title" },
      el("h2", { id: "login-title", text: t("loginTitle") }),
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
    var proxyForm = el("form", { method: "post", action: "/setup/api/proxy", "aria-labelledby": "step3-title" });
    var summary = el("summary", { id: "step3-title", text: t("step3Title") });
    var details = el("details");
    if (state.mcpProxyEnabled || oneTime) details.open = true;
    details.append(summary, proxyForm);
    proxyForm.append(
      proxyOn.wrap,
      el("p", { className: "hint", text: t("proxyHint") }),
      denyBoxes[0].wrap, denyBoxes[1].wrap, denyBoxes[2].wrap,
      el("div", { className: "field" }, el("label", { htmlFor: "deny-custom", text: t("denyCustom") }), custom),
      el("div", { className: "field" }, el("label", { htmlFor: "mcp-url", text: t("mcpUrl") }), copyControl("mcp-url", mcpUrl(), t("copyMcp"), t("copiedMcp"))),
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
      footerP.textContent = line;
    }
    paintStatus(state);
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
        say(t("refreshed"));
      }).catch(function () {
        refresh.disabled = false;
        say(t("reachFail"));
      });
    });

    var logout = el("button", { type: "button", className: "ghost", text: t("signOut") });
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
        el("div", { className: "actions" }, el("h1", { text: t("setup") }), logout, langButton())
      ),
      oauthOk ? el("p", { className: "banner", text: t("oauthOk") }) : null,
      readyBanner,
      nav,
      el("section", { className: "card" }, t3Form),
      el("section", { className: "card" }, hookForm),
      el("section", { className: "card" }, details),
      el("section", { className: "card", id: "recent-events-card" },
        el("div", { className: "actions" }, el("h2", { id: "events-title", text: t("eventsTitle") }), refresh),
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
