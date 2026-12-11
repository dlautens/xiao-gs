/* The layouts' demo, for trying them with no boards (#1449; deleted with try/ before the change lands). With ?demo in
 * the address, it shows prepared states from the look test's web_states.js through the page's test hook
 * (GsPageTest.show): the rocket on the pad, armed, in Boost, in Descent and in Retrieval, each beside a Tracker with
 * logs and a saved profile. One button steps through them. Nothing goes over Bluetooth: a tap that would send says the
 * page is not connected. */
(function () {
  "use strict";
  if (!/[?&]demo\b/.test(location.search) || !window.GsPageTest || typeof module === "undefined") return;
  const S = module.exports(GsEnvelope, HTG4Msg, LogDownload, FlightProfile);
  const pick = function (name) { return S.states.find(function (s) { return s.name === name; }); };
  const stages = [["Pad", "go-warnings"], ["Armed", "armed"], ["Boost", "boost"], ["Descent", "descent"], ["Retrieval", "retrieval"]];
  const logs = pick("tracker-logs");
  const profile = pick("tracker-profile");
  let at = 0;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.style.cssText = "position:fixed;right:8px;bottom:84px;z-index:9;background:#4c1d95;color:#fff;box-shadow:0 2px 8px rgba(0,0,0,.4)";
  function show() {
    const s = pick(stages[at][1]);
    // The rocket's state from the stage, the Tracker's logs and profile from the look test's Tracker states, all
    // at the Tracker states' time so their ages read as fresh.
    const v = s.make();
    window.GsPageTest.show(v, s.at, logs.tracker(), profile.profile());
    btn.textContent = "Demo: " + stages[at][0] + " ▸";
  }
  btn.addEventListener("click", function () {
    at = (at + 1) % stages.length;
    show();
  });
  document.body.appendChild(btn);
  show();
})();
