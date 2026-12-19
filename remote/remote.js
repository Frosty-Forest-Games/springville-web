// Springville Remote: phone controller. Connects to the relay as a
// controller, sends one message per button press, never queues presses
// while disconnected (no stale replays), reconnects with backoff using a
// private token kept only for this browser tab.
"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const screens = { pair: $("screen-pair"), wait: $("screen-wait"), remote: $("screen-remote") };
  const TOKEN_KEY = "springville.controller_token";
  const WAKE_HINT = "The remote server may be waking up. This can take up to a minute the first time.";
  const MESSAGES = {
    invalid_code: "That code didn't work. Check the code on the TV and try again.",
    rate_limited: "Too many tries. Please wait a minute, then try again.",
    unpaired: "The game unpaired this remote. Enter the new code shown on the TV.",
    unknown_session: "This remote's pairing has expired. Enter the code shown on the TV.",
    no_config: "The remote server isn't set up yet.",
  };

  let relayUrl = null;
  let ws = null;
  let seq = 0;
  let pingTimer = null;
  let retryTimer = null;
  let attempts = 0;
  let paired = false;
  let hostConnected = false;
  let pendingCode = null;

  // --- UI -------------------------------------------------------------------
  function show(name) {
    for (const [key, el] of Object.entries(screens)) el.hidden = key !== name;
  }
  function setStatus(text, led) {
    $("status-text").textContent = text;
    $("led").className = "led" + (led ? " " + led : "");
  }
  function wait(text, hint = "", { retry = false, repair = false } = {}) {
    $("wait-text").textContent = text;
    $("wait-hint").textContent = hint;
    $("retry").hidden = !retry;
    $("repair").hidden = !repair;
    show("wait");
  }
  function pairScreen(message) {
    paired = false;
    setStatus("NOT CONNECTED", "");
    show("pair");
    $("pair-help").innerHTML = message ? escapeHtml(message)
      : "In the game, open <b>Menu → Phone Remote</b> to see the code.";
    $("code").focus({ preventScroll: true });
  }
  function remoteScreen() {
    show("remote");
    const live = hostConnected;
    setStatus(live ? "CONNECTED" : "WAITING FOR GAME", live ? "on" : "wait");
    $("host-note").hidden = live;
    for (const b of document.querySelectorAll("[data-action]")) b.disabled = !live;
  }
  const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // --- config -----------------------------------------------------------------
  // ?relay= overrides (testing); otherwise relay.json next to the game build.
  async function loadConfig() {
    const params = new URLSearchParams(location.search);
    if (params.get("relay")) return params.get("relay");
    try {
      const res = await fetch(new URL("../relay.json", location.href), { cache: "no-store" });
      const data = await res.json();
      return typeof data.relay_url === "string" && data.relay_url ? data.relay_url : null;
    } catch { return null; }
  }

  // A plain HTTPS request wakes a sleeping free-tier server before the socket opens.
  async function wake() {
    const health = relayUrl.replace(/^ws/, "http").replace(/\/ws$/, "/healthz");
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(health, { cache: "no-store" });
        if (res.ok) return true;
      } catch { /* still waking */ }
      await new Promise((r) => setTimeout(r, 3000));
    }
    return false;
  }

  // --- connection -------------------------------------------------------------
  async function connect(firstMessage) {
    clearTimeout(retryTimer);
    if (!relayUrl) return wait("Remote unavailable", MESSAGES.no_config, { retry: true });
    setStatus("CONNECTING", "wait");
    wait("Connecting…", attempts === 0 ? WAKE_HINT : "");
    if (!(await wake())) return scheduleRetry();
    ws = new WebSocket(relayUrl);
    seq = 0;
    ws.onopen = () => {
      ws.send(JSON.stringify(firstMessage()));
      pingTimer = setInterval(() => ws?.readyState === 1 && ws.send('{"type":"ping"}'), 20_000);
    };
    ws.onmessage = (event) => handle(JSON.parse(event.data));
    ws.onclose = () => {
      clearInterval(pingTimer);
      ws = null;
      if (paired) scheduleRetry();
    };
  }

  function handle(msg) {
    switch (msg.type) {
      case "joined":
        paired = true;
        attempts = 0;
        sessionStorage.setItem(TOKEN_KEY, msg.controller_token);
        hostConnected = Boolean(msg.host_connected);
        remoteScreen();
        break;
      case "status":
        if ("host_connected" in msg) { hostConnected = msg.host_connected; if (paired) remoteScreen(); }
        break;
      case "error":
        if (["invalid_code", "rate_limited", "unpaired", "unknown_session"].includes(msg.reason)) {
          if (msg.reason !== "rate_limited" && msg.reason !== "invalid_code") sessionStorage.removeItem(TOKEN_KEY);
          paired = false;
          ws?.close();
          pairScreen(MESSAGES[msg.reason]);
        }
        break;
    }
  }

  // Bounded exponential backoff: 1, 2, 4, 8, 15, 15... seconds, 8 tries.
  function scheduleRetry() {
    attempts += 1;
    if (attempts > 8) {
      setStatus("DISCONNECTED", "");
      return wait("Lost connection", "Check your internet connection, then try again.", { retry: true, repair: true });
    }
    const delay = Math.min(15, 2 ** (attempts - 1)) * 1000;
    setStatus("RECONNECTING", "wait");
    wait("Reconnecting…", `Trying again in ${Math.round(delay / 1000)} s.`, { repair: true });
    retryTimer = setTimeout(resume, delay);
  }

  function resume() {
    const token = sessionStorage.getItem(TOKEN_KEY);
    if (token) connect(() => ({ type: "resume_controller", controller_token: token }));
    else if (pendingCode) join(pendingCode);
    else pairScreen();
  }

  function join(code) {
    pendingCode = code;
    attempts = 0;
    connect(() => ({ type: "join_session", code }));
  }

  // --- input ------------------------------------------------------------------
  function press(action, button) {
    if (!ws || ws.readyState !== 1 || !paired || !hostConnected) return;
    seq += 1;
    ws.send(JSON.stringify({ type: "input", action, seq }));
    navigator.vibrate?.(12);
    button.classList.add("pressed");
    setTimeout(() => button.classList.remove("pressed"), 90);
  }

  for (const button of document.querySelectorAll("[data-action]")) {
    button.addEventListener("click", () => press(button.dataset.action, button));
  }

  $("code").addEventListener("input", (e) => {
    const digits = e.target.value.replace(/\D/g, "").slice(0, 6);
    e.target.value = digits.length > 3 ? `${digits.slice(0, 3)} ${digits.slice(3)}` : digits;
  });
  $("pair-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = $("code").value.replace(/\D/g, "");
    if (code.length !== 6) return pairScreen("The code has six digits.");
    $("code").blur();
    join(code);
  });
  $("retry").addEventListener("click", () => { attempts = 0; resume(); });
  $("repair").addEventListener("click", () => {
    clearTimeout(retryTimer);
    sessionStorage.removeItem(TOKEN_KEY);
    pendingCode = null;
    paired = false;
    ws?.close();
    pairScreen();
  });
  // Double-tap zoom guard for browsers that ignore touch-action on buttons.
  document.addEventListener("dblclick", (e) => e.preventDefault(), { passive: false });

  // --- start ------------------------------------------------------------------
  (async () => {
    relayUrl = await loadConfig();
    const params = new URLSearchParams(location.search);
    const code = (params.get("code") ?? "").replace(/\D/g, "");
    if (code) {
      // The code came from the QR code; drop it from the address so a reload can't reuse it.
      params.delete("code");
      history.replaceState(null, "", location.pathname + (params.toString() ? `?${params}` : ""));
      $("code").value = `${code.slice(0, 3)} ${code.slice(3)}`;
    }
    if (code.length === 6) join(code);
    else if (sessionStorage.getItem(TOKEN_KEY)) resume();
    else pairScreen();
  })();
})();
