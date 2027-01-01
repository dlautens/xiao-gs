/* The control page's wiring (docs/design/web/WEB.md): the two Bluetooth links, the regions they draw, the taps and
 * the once-a-second tick. control.html holds an element r-<name> for each region (head, banners, gsLine, trkLine,
 * rocket, link, build, tracker, trkPhones, trkLink, profile). This file writes nothing of its own. */
(function () {
  "use strict";
  /* Same UUIDs as firmware/apps/gs/main/gs_ble.hpp (and xiao-tracker ui_ble.h). */
  const SVC = "8aa1a001-c0de-4b1e-9a11-58414f2d4753";
  const DOWN = "8aa1a002-c0de-4b1e-9a11-58414f2d4753";
  const UP = "8aa1a003-c0de-4b1e-9a11-58414f2d4753"; // requests, phone time and location (apps/gs/README.md "Command contract")
  const $ = function (id) { return document.getElementById(id); };
  let viewer = new GsEnvelope.Viewer(HTG4Msg);
  viewer.pageStamp = document.querySelector('meta[name="htg4-page"]').content;
  let now = function () { return Date.now(); };
  const shown = {};

  // Patches a region in place when its text changed (patch.js), so a button stays under a finger and a field keeps
  // what is typed in it (WEB.md, How it runs: Redraws keep his place). A region the layout does not hold is skipped.
  function region(name, html) {
    const el = $("r-" + name);
    if (!el || shown[name] === html) return;
    shown[name] = html;
    PagePatch.patch(el, html);
  }
  function draw() {
    const r = viewer.regions(now());
    Object.keys(r).forEach(function (k) { region(k, r[k]); });
  }

  // GsLink's state: ble is the link's own state; text alone (phone time not sent) is a failure to show on its line.
  function setSt(text, ble, fail) {
    if (ble) viewer.setBle(ble, now(), fail || "");
    else viewer.bleText = text;
    draw();
  }
  let gsHold = false; // auto-reconnect after a drop, until Disconnect
  const gs = new GsEnvelope.GsLink(HTG4Msg, { svc: SVC, down: DOWN, up: UP }, {
    onEnvelope: function (env) { viewer.onEnvelope(env, now()); draw(); },
    onState: function (text, ble) { setSt(text, ble); if (ble === "disconnected" && gsHold) redial(gs.dev); },
    now: function () { return Date.now(); },
  });
  // The Tracker: its own Bluetooth link, for the logs, the unlock and the flight profile, and its line at the top.
  let prof = null;
  const trk = LogDownload.bind($("r-tracker"), function (up) {
    viewer.setTracker(up, trk.session.link === "foreign" ? trk.session.state : "");
    if (prof) prof.draw();
    draw();
  },
    { onProfile: function (bytes, why) { if (prof) prof.onBytes(bytes, why); },
      onRoom: function (text) { viewer.setRoom(text); draw(); },
      onLine: function (html) { region("trkLine", html); },
      onTracker: function (session) { viewer.setCable(session); draw(); } });
  // The flight-profile card; its summary goes to the GO view (WEB.md, Rocket).
  prof = FlightProfile.bind($("r-profile"), trk, function (lines) { viewer.setProfile(lines); draw(); },
    function (list) { viewer.setPresets(list); draw(); });

  // The phone's location for the ground station's distance and bearing (WEB.md, Location). Denied or
  // unavailable: nothing is sent, and the ground station shows "no phone fix".
  if (navigator.geolocation) {
    navigator.geolocation.watchPosition(function (pos) { gs.fix.update(pos); }, function () { /* nothing to send */ },
      { enableHighAccuracy: true });
  }

  // The page's own byte for a tap (1-255). The relay echoes it, so the page knows its own tap.
  function tapByte() {
    const b = new Uint8Array(1);
    do { crypto.getRandomValues(b); } while (b[0] === 0);
    return b[0];
  }

  // A tap on a page button: one request, or a change to what the page shows (the Arm confirm step,
  // the unlock confirm step). The unlock goes straight to the Tracker, not the ground station.
  // Forget all but this one, on the ground station only: asks first, then one up write (#762).
  document.addEventListener("click", function (ev) {
    const fold = ev.target.closest("details[data-fold] > summary");
    if (fold) {
      ev.preventDefault(); // the viewer holds which parts are open, so a redraw keeps them
      viewer.toggleFold(fold.parentElement.dataset.fold);
      draw();
      return;
    }
    if (ev.target.closest("[data-why=gs]")) {
      viewer.whyOpen = !viewer.whyOpen;
      draw();
      return;
    }
    if (ev.target.closest("button[data-link=gs]")) {
      connect();
      return;
    }
    if (ev.target.closest("button[data-link=gs-off]")) {
      gsHold = false;
      viewer.retrying = false;
      gs.disconnect();
      draw();
      return;
    }
    if (ev.target.closest("button[data-gsbond]")) {
      if (!window.confirm(GsEnvelope.forgetOthersText())) return;
      gs.forgetOthers().then(function (err) { viewer.forgotOthers(err); draw(); });
      return;
    }
    const b = ev.target.closest("button[data-press]");
    if (!b) return;
    const intent = viewer.press(b.dataset.press, b.dataset.arg, new Date().toLocaleTimeString(), tapByte());
    draw();
    if (!intent) return;
    if (intent.tracker === "unlock") {
      trk.tracker.unlock().then(function (answer) { viewer.noteUnlock(answer); draw(); },
        function (e) { viewer.sent(String(e.message || e)); draw(); });
      return;
    }
    gs.request(intent).then(function (err) { viewer.sent(err); draw(); });
  });

  // The page for no signal (WEB.md, With no signal): sw.js keeps the newest published build of this folder. The page
  // shows which one it holds, and asks it to look once a minute until this page's own build is saved. A local copy ("dev") has none.
  const LOOK_MS = 60000;
  let sw = null;
  let lookedMs = 0;
  if (viewer.pageStamp !== "dev") {
    const none = function () { viewer.saved = {}; };
    if (!navigator.serviceWorker) none();
    else navigator.serviceWorker.register("sw.js").then(function (reg) { sw = reg; checkSaved(); }, none);
  }
  async function checkSaved() {
    if (!sw) return;
    const list = await caches.match(new URL("build.json", location.href).href);
    viewer.saved = list && sw.active ? await list.json() : {};
    if (sw.active && viewer.saved.build !== viewer.pageStamp && Date.now() - lookedMs >= LOOK_MS) {
      lookedMs = Date.now();
      sw.active.postMessage("look");
    }
    draw();
  }

  // Once a second: ages count up, the keepalive goes when it is due, and the location when one is due.
  // A page in the background sends no keepalive (PG-3); a closed page sends nothing.
  function tick() {
    if (viewer.keepaliveDue(now(), document.visibilityState === "visible")) {
      gs.request(viewer.keepaliveIntent(now(), tapByte())).then(function (err) { viewer.keepaliveSent(err); draw(); });
    }
    gs.tick(Date.now());
    checkSaved();
    draw();
    trk.draw();
    prof.draw();
  }
  document.addEventListener("visibilitychange", tick);

  // Connect: always Chrome's device list. A paired ground station connects with no PIN; one that lost this phone's
  // pairing asks for it (WEB.md, Connecting).
  async function connect() {
    if (!navigator.bluetooth) return setSt("", "cant");
    gsHold = true;
    try {
      await gs.connect(navigator.bluetooth);
    } catch (e) {
      setSt("", "idle", LogDownload.failText(e));
    }
  }

  // After a reload: the ground station Chrome granted this page before (getDevices), once its scan has heard it, with
  // no device list (WEB.md, Waits). Not heard: its line says so, and Connect opens the list.
  async function reconnect() {
    if (typeof navigator.bluetooth.getDevices !== "function") return;
    const dev = (await navigator.bluetooth.getDevices()).find(function (d) { return d.name === "XIAO-GS"; });
    if (!dev) return;
    gsHold = true;
    setSt("", "listening");
    const yes = await LogDownload.heard(dev);
    if (!gsHold) return; // Disconnect ended the listen
    if (yes) return gs.open(dev);
    setSt("", "not_heard");
  }

  // After a drop mid-session the page connects the same ground station again on its own, while it is open and with no
  // device list, unless Disconnect ended the link (WEB.md, Connecting and Waits): listen for it, connect, and after a
  // miss try again in 2 s, doubling to 30 s. Connect on its line still opens the list meanwhile.
  let redialing = false;
  async function redial(dev) {
    if (redialing) return;
    redialing = true;
    viewer.retrying = true;
    for (let waitMs = 2000; gsHold && !gs.connected(); waitMs = Math.min(2 * waitMs, 30000)) {
      setSt("", "listening", "link dropped");
      let why = "not heard";
      if (await LogDownload.heard(dev)) {
        if (!gsHold) break; // Disconnect ended the listen; do not connect
        try { await gs.open(dev); } catch (e) { why = LogDownload.failText(e); }
      }
      if (!gsHold) {
        if (gs.connected()) gs.disconnect(); // a connect that finished after Disconnect
        break;
      }
      if (gs.connected()) break; // he connected it from the device list meanwhile
      setSt("", "idle", "Link dropped, trying again in " + waitMs / 1000 + " s: " + why);
      await new Promise(function (ok) { setTimeout(ok, waitMs); });
    }
    viewer.retrying = false;
    redialing = false;
    draw();
  }

  if (!navigator.bluetooth) setSt("", "cant");
  else {
    reconnect().catch(function (e) { setSt("", "idle", LogDownload.failText(e)); });
    trk.reconnect();
  }
  const ticking = setInterval(tick, 1000);
  draw();
  // Test hook (firmware/tests/web/look_web_page.js): show a prepared viewer, Tracker logs and flight-profile
  // card (profile: {card, link}) at a fixed time, with no radio.
  window.GsPageTest = {
    show: function (v, atMs, session, profile) {
      clearInterval(ticking); // a prepared state stays as shown
      viewer = v;
      now = function () { return atMs; };
      draw();
      const s = session || new LogDownload.Session();
      $("r-tracker").innerHTML = s.html(atMs);
      if ($("r-trkPhones")) $("r-trkPhones").innerHTML = s.phonesHtml();
      if ($("r-trkLink")) $("r-trkLink").innerHTML = s.linksHtml(atMs);
      $("r-trkLine").innerHTML = s.lineHtml(atMs);
      $("r-profile").innerHTML = profile ? profile.card.html(profile.link) : "";
    },
  };
})();
