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
  let lastHeard = 0;
  const SILENCE_LIMIT_MS = 50_000;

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
  let generation = 0; // only the newest connection attempt may act
  async function connect(firstMessage) {
    const mine = ++generation;
    clearTimeout(retryTimer);
    if (!relayUrl) return wait("Remote unavailable", MESSAGES.no_config, { retry: true });
    setStatus("CONNECTING", "wait");
    wait("Connecting…", attempts === 0 ? WAKE_HINT : "");
    const awake = await wake();
    if (mine !== generation) return; // a newer attempt took over while waiting
    if (!awake) return scheduleRetry();
    const sock = new WebSocket(relayUrl);
    ws = sock;
    seq = 0;
    sock.onopen = () => {
      lastHeard = Date.now();
      sock.send(JSON.stringify(firstMessage()));
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws !== sock || sock.readyState !== 1) return;
        if (Date.now() - lastHeard > SILENCE_LIMIT_MS) return revive();
        sock.send('{"type":"ping"}');
      }, 20_000);
    };
    sock.onmessage = (event) => { if (ws === sock) { lastHeard = Date.now(); handle(JSON.parse(event.data)); } };
    sock.onclose = (event) => {
      if (ws !== sock) return;
      clearInterval(pingTimer);
      ws = null;
      if (event.code === 4000) { // another tab or phone took over this remote
        paired = false;
        setStatus("NOT CONNECTED", "");
        return wait("This remote moved to another tab", "Pair again here to use this one.", { repair: true });
      }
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
          if (msg.reason !== "rate_limited" && msg.reason !== "invalid_code") {
            sessionStorage.removeItem(TOKEN_KEY);
            $("code").value = "";
          }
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

  // Phones freeze pages when the screen locks or the browser goes to the
  // background, and the socket can die without telling anyone. Coming back,
  // check the line at once instead of waiting for the next backoff step.
  function revive() {
    if (!sessionStorage.getItem(TOKEN_KEY)) return;
    clearTimeout(retryTimer);
    clearInterval(pingTimer);
    generation++;
    if (ws) { const old = ws; ws = null; old.close(); }
    attempts = 0;
    resume();
  }
  function checkLine() {
    if (document.visibilityState !== "visible" || !sessionStorage.getItem(TOKEN_KEY)) return;
    if (!ws || ws.readyState > 1) return revive();
    if (ws.readyState !== 1) return; // still connecting
    // Open as far as the browser knows: ask the relay, and give it a moment.
    const asked = Date.now();
    ws.send('{"type":"ping"}');
    setTimeout(() => { if (lastHeard < asked && ws?.readyState === 1) revive(); }, 4000);
  }
  document.addEventListener("visibilitychange", checkLine);
  window.addEventListener("online", checkLine);
  window.addEventListener("pageshow", (e) => { if (e.persisted) checkLine(); });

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

  // --- typing the code ------------------------------------------------------
  // Phones type codes in many ways: one key at a time, whole-word inserts,
  // SMS/one-time-code autofill, paste ("123 456", "123-456"), full-width
  // digits from CJK keyboards, Arabic-Indic and other scripts' digits. Keep
  // only the digits, as ASCII, and never let the browser's own form
  // validation get in the way.
  function asciiDigits(text) {
    let out = "";
    for (const ch of String(text ?? "").normalize("NFKC")) { // NFKC: "１" -> "1"
      if (ch >= "0" && ch <= "9") { out += ch; continue; }
      if (!/\p{Nd}/u.test(ch)) continue;
      // Other decimal digits come in runs of ten from zero to nine: count back to zero.
      const cp = ch.codePointAt(0);
      let value = 0;
      while (value < 9 && /\p{Nd}/u.test(String.fromCodePoint(cp - value - 1))) value++;
      out += String(value);
    }
    return out;
  }
  let autoSubmitted = null;
  function cleanCodeField() {
    const field = $("code");
    const raw = field.value;
    const caret = field.selectionStart ?? raw.length;
    const digits = asciiDigits(raw).slice(0, 6);
    if (raw !== digits) {
      field.value = digits;
      const at = Math.min(asciiDigits(raw.slice(0, caret)).length, digits.length);
      try { field.setSelectionRange(at, at); } catch { /* not focused */ }
    }
    // The iPhone number pad has no Go key: connect as soon as six digits are in.
    if (digits.length === 6 && digits !== autoSubmitted && !screens.pair.hidden) {
      autoSubmitted = digits;
      submitCode();
    } else if (digits.length < 6) {
      autoSubmitted = null;
    }
  }
  function submitCode() {
    const code = asciiDigits($("code").value);
    if (code.length !== 6) return pairScreen("The code has six digits.");
    $("code").blur();
    join(code);
  }
  $("code").addEventListener("input", (e) => { if (!e.isComposing) cleanCodeField(); });
  $("code").addEventListener("compositionend", () => setTimeout(cleanCodeField, 0));
  $("pair-form").addEventListener("submit", (e) => {
    e.preventDefault();
    autoSubmitted = asciiDigits($("code").value);
    submitCode();
  });
  $("retry").addEventListener("click", () => { attempts = 0; resume(); });
  $("repair").addEventListener("click", () => {
    clearTimeout(retryTimer);
    sessionStorage.removeItem(TOKEN_KEY);
    pendingCode = null;
    paired = false;
    ws?.close();
    $("code").value = "";
    pairScreen();
  });
  // Double-tap zoom guard for browsers that ignore touch-action on buttons.
  document.addEventListener("dblclick", (e) => e.preventDefault(), { passive: false });

  // --- start ------------------------------------------------------------------
  (async () => {
    relayUrl = await loadConfig();
    const params = new URLSearchParams(location.search);
    const code = asciiDigits(params.get("code"));
    if (params.has("code")) {
      // The code came from the QR code; drop it from the address so a reload can't reuse it.
      params.delete("code");
      history.replaceState(null, "", location.pathname + (params.toString() ? `?${params}` : ""));
      $("code").value = code.slice(0, 6);
      autoSubmitted = code;
    }
    if (code.length === 6) join(code);
    else if (sessionStorage.getItem(TOKEN_KEY)) resume();
    else pairScreen();
  })();
})();
