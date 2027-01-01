/* The setup page at the mirror's main address (#1540): steps from the bench, then the same Connect
 * as the control page (GsLink.connect and Tracker.connect through LogDownload.bind), so a board
 * tested here is one the interface reconnects to. WEB.md, Where it's served. */
(function () {
  "use strict";
  const SVC = "8aa1a001-c0de-4b1e-9a11-58414f2d4753";
  const DOWN = "8aa1a002-c0de-4b1e-9a11-58414f2d4753";
  const UP = "8aa1a003-c0de-4b1e-9a11-58414f2d4753";
  const $ = function (id) { return document.getElementById(id); };
  const viewer = new GsEnvelope.Viewer(HTG4Msg);
  let now = function () { return Date.now(); };
  const shown = {};
  function region(name, html) {
    const el = $("r-" + name);
    if (!el || shown[name] === html) return;
    shown[name] = html;
    PagePatch.patch(el, html);
  }
  function draw() {
    region("gsLine", viewer.gsLineHtml(now()));
  }
  function setSt(text, ble, fail) {
    if (ble) viewer.setBle(ble, now(), fail || "");
    else viewer.bleText = text;
    draw();
  }
  const gs = new GsEnvelope.GsLink(HTG4Msg, { svc: SVC, down: DOWN, up: UP }, {
    onEnvelope: function (env) { viewer.onEnvelope(env, now()); draw(); },
    onState: function (text, ble) { setSt(text, ble); },
    now: function () { return Date.now(); },
  });
  const trk = LogDownload.bind($("r-tracker"), function () { draw(); },
    { onLine: function (html) { region("trkLine", html); } });

  document.addEventListener("click", function (ev) {
    if (ev.target.closest("[data-why=gs]")) {
      viewer.whyOpen = !viewer.whyOpen;
      draw();
      return;
    }
    if (ev.target.closest("button[data-link=gs-off]")) {
      gs.disconnect();
      draw();
      return;
    }
    if (!ev.target.closest("button[data-link=gs]")) return;
    connectGs();
  });

  async function connectGs() {
    if (!navigator.bluetooth) return setSt("", "cant");
    try {
      await gs.connect(navigator.bluetooth);
    } catch (e) {
      setSt("", "idle", String(e.message || e));
    }
  }

  // The interface opens in this protocol's folder, the page to fly from (WEB.md, Where it's served). The folder's own
  // setup page is there already, and a local copy (no ?v= stamp) has no folder.
  const own = "/" + FlightLog.protocolText(HTG4Msg.TABLE.fingerprint) + "/";
  if (document.currentScript.src.includes("?v=") && !location.pathname.includes(own)) $("interface").href = "." + own + "control.html";
  if (!navigator.bluetooth) setSt("", "cant");
  setInterval(function () { draw(); trk.draw(); }, 1000);
  draw();
})();
