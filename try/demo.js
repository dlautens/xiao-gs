/* The layouts' demo, for trying them with no boards (#1449; deleted with try/ before the change lands). With ?demo in
 * the address, it shows made-up packets, built with the look test's web_states.js, through the page's test hook
 * (GsPageTest.show): the rocket on the pad, armed, in Boost, in Descent and in Retrieval, each beside a Tracker with
 * logs and a saved profile, then both links failing. One button, at the top of the page, steps through them. Nothing goes over Bluetooth: a
 * tap that would send says the page is not connected. */
(function () {
  "use strict";
  if (!/[?&]demo\b/.test(location.search) || !window.GsPageTest || typeof module === "undefined") return;
  const S = module.exports(GsEnvelope, HTG4Msg, LogDownload, FlightProfile);
  const F = S.F;
  const ST = S.ST;
  const EV = HTG4Msg.TABLE.enums.event_code.values;
  const pick = function (name) { return S.states.find(function (s) { return s.name === name; }); };
  // One flight, packet by packet: each heard 2 s before now.
  const stages = [
    ["Pad", { items: ["gps_poor_fix", "baro_faulted"], acked: ["baro_faulted"], flags: F.gps_valid, num_sv: 7 }],
    ["Armed", { state: ST.armed, flags: F.gps_valid | F.armed }],
    ["Boost", { state: ST.boost, flags: F.gps_valid | F.armed, alt_agl_m: 412.6, vz_n_mps: -87.25, peak_alt_m: 413,
      event: EV.launch, event_age_ds: 40 }],
    ["Descent", { state: ST.descent, flags: F.gps_valid | F.armed, alt_agl_m: 215, vz_n_mps: 6.5, pyro_fired: 3,
      peak_alt_m: 1182, event: EV.apogee, event_age_ds: 310 }],
    ["Retrieval", { state: ST.retrieval, flags: F.gps_valid | F.retrieval_latch | F.ble_on | (3 << 11), alt_agl_m: 1,
      pyro_fired: 3, peak_alt_m: 1182, event: EV.landing, event_age_ds: 950, items: ["pack_below_warning"] }],
    // Both links failing, to show each link line's short word, its tap and its one-line reason (tap it to read it all).
    ["Links failing", { state: ST.retrieval, flags: F.gps_valid | F.retrieval_latch | (3 << 11), alt_agl_m: 1,
      pyro_fired: 3, peak_alt_m: 1182, event: EV.landing, event_age_ds: 950 }, "failing"],
  ];
  const logs = pick("tracker-logs");
  const profile = pick("tracker-profile");
  const stamp = document.querySelector('meta[name="htg4-page"]').content;
  let at = 0;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.style.cssText = "display:flex;width:calc(100% - 32px);margin:8px 16px 0;background:#4c1d95";
  function show() {
    const v = new GsEnvelope.Viewer(HTG4Msg, S.ZONE);
    v.pageStamp = stamp;
    v.setBle("connected", S.NOW - 60000);
    v.setPresets([{ number: 0, label: "Standard" }, { number: 1, label: "Close" }, { number: 2, label: "Long search" }]);
    const failing = stages[at][2] === "failing";
    v.onEnvelope(S.env(stages[at][1]), failing ? S.NOW - 12000 : S.NOW);
    const t = logs.tracker();
    const prof = profile.profile();
    if (failing) t.setLink(false, "", "not_heard");
    v.setTracker(!failing);
    v.setRoom(failing ? null : "");
    v.setProfile(failing ? null : prof.card.summary(true));
    window.GsPageTest.show(v, S.NOW, t, failing ? null : prof);
    btn.textContent = "Demo: " + stages[at][0] + " ▸ next";
  }
  btn.addEventListener("click", function () {
    at = (at + 1) % stages.length;
    show();
  });
  // In the page's flow above the band, so it covers nothing.
  document.body.insertBefore(btn, document.body.firstChild);
  show();
})();
