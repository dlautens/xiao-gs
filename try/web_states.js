// Test states for the phone page: packets built with the generated codec and wrapped as
// the relay's envelope would report them, the relay's type 3 command reports built byte by byte
// from the apps/gs/README.md table, the type 4 last known packet built with the generated codec, and
// Tracker log lists for the Tracker tab (log_download.js Session), and the flight-profile card with its GO view lines
// (flight_profile.js, when FP is given). Times show in America/Chicago.
// Used by test_web_page.js (PG-1, PG-2, PG-3), test_tracker_page.js and look_web_page.js (PG-6).
"use strict";
module.exports = function (Env, Msg, Log, FP) {
  const ZONE = { timeZone: "America/Chicago", locale: "en-US" };
  // 2026-11-21 3:45 PM CST, the "now" of the restart and Tracker states.
  const NOW = Date.UTC(2026, 10, 21, 21, 45);
  const F = { guide_stale: 1, armed: 2, altimeter_only: 4, warm_restart: 16, gps_valid: 32, sim: 64,
    guide_installed: 128, retrieval_latch: 512, ble_on: 1024, ready_to_arm: 1 << 14, fix_stale: 1 << 15 };
  // The one state list (proto/states.yaml); retired_fault is the retired code 6, which the page shows as unknown.
  const ST = { boot: 0, safe: 1, armed: 2, boost: 3, descent: 4, retrieval: 5, retired_fault: 6 };
  // The health items (proto/health.yaml), by name, and the health_marks bits.
  const I = Msg.TABLE.enums.health_item.values;
  const M = { more: 128 };
  const base = { type: 1, state: ST.safe, seq: 100, flags: F.gps_valid, lat_e7: 374219990, lon_e7: -1220840570,
    h_msl_cm: 152300, alt_agl_m: 0, vz_n_mps: 0, guide_age_ds: 0, next_tx_ds: 50, vbat_dv: 41, pyro_fired: 0,
    pyro_cont: 0xaa, pyro_locked: 0, fix_type: 3, num_sv: 11, nav_quality: 2, nav_sensors: 3, cmd_next: 1, cmd_last: 0,
    cmd_result: 0, health_items: [0, 0, 0, 0, 0, 0, 0], health_marks: 0,
    peak_alt_m: 0, event_age_ds: 0, launch_age_ds: 0, event: 0, event_count: 0, pad1: 0 };
  let rxOk = 0;
  // over.items: item names (or bytes) in slot order; over.acked: the names (or slot numbers) acked. They
  // fill health_items and health_marks, which over can also set directly.
  function env(over, link) {
    rxOk += 1;
    const o = Object.assign({}, over);
    if (o.items) {
      const codes = o.items.map(function (n) { return typeof n === "string" ? I[n] : n; });
      o.health_items = codes.concat([0, 0, 0, 0, 0, 0, 0]).slice(0, 7);
      (o.acked || []).forEach(function (n) {
        const i = typeof n === "number" ? n : o.items.indexOf(n);
        o.health_marks = (o.health_marks || 0) | (1 << i);
      });
    }
    delete o.items;
    delete o.acked;
    return Object.assign({ packet: Msg.encodeWire("lora_packet", Object.assign({}, base, o)), rssiDbm: -92, snrDb: 7.5,
      ageS: 2, rxOk: rxOk, rxErr: 0, rxRejected: 0 }, link || {});
  }
  // A type 3 command report as the relay sends it (README "Read command state"), parsed by the page.
  const HOLD = { idle: 0, holding: 1, echoed: 2, no_reply: 3 };
  const C = Msg.enumOf(Msg.fieldOf("lora_uplink", "cmd"));
  const R = Msg.enumOf(Msg.fieldOf("lora_packet", "cmd_result"));
  function cmdBytes(over) {
    const c = Object.assign({ state: "idle", cmd: 0, seq: 0, code: 0, result: 0, tap: 0, refused: 0, refusedTap: 0, ageCs: 0 }, over);
    const b = new Uint8Array(16);
    const dv = new DataView(b.buffer);
    dv.setUint8(0, 0x47);
    dv.setUint8(1, 3);
    dv.setUint16(2, 12, true);
    dv.setUint8(4, HOLD[c.state]);
    dv.setUint8(5, typeof c.cmd === "string" ? C[c.cmd] : c.cmd);
    dv.setUint16(6, c.seq, true);
    dv.setUint16(8, c.code, true);
    dv.setUint8(10, typeof c.result === "string" ? R[c.result] : c.result);
    dv.setUint8(11, c.tap);
    dv.setUint8(12, c.refused);
    dv.setUint8(13, c.refusedTap);
    dv.setUint16(14, c.ageCs, true);
    return b;
  }
  function cmd(over) { return Env.parse(cmdBytes(over), Msg); }
  // A type 4 last known packet (proto/gs_last_packet.yaml) as the ground station sends it.
  const LF = { from_before_restart: 1, arrival_known: 2, good_fix_heard: 4, good_fix_known: 8 };
  function lastBytes(over, pktOver) {
    const o = Object.assign({ rssi: -97, snrQdb: 22, arrivalMs: 0, goodFixMs: 0, flags: 0 }, over);
    return Msg.encodeWire("gs_last_packet", { magic: 0x47, type: 4, len: 92, rssi_dbm: o.rssi, snr_qdb: o.snrQdb,
      arrival_ms: BigInt(o.arrivalMs), good_fix_ms: BigInt(o.goodFixMs), flags: o.flags, pad0: 0, pad1: 0,
      pkt: Array.from(Msg.encodeWire("lora_packet", Object.assign({}, base, pktOver))), pad2: 0 });
  }
  function last(over, pktOver) { return Env.parse(lastBytes(over, pktOver), Msg); }
  // The type 6 envelope a restarted ground station sends before it hears a packet.
  const NONE_YET = { packet: new Uint8Array(0), rssiDbm: 0, snrDb: 0, ageS: null, rxOk: 0, rxErr: 0, rxRejected: 0 };
  function restart(over, pktOver) {
    return function (v) {
      v.onEnvelope(NONE_YET, NOW);
      v.onEnvelope(last(over, pktOver), NOW);
    };
  }
  // A status notify from the Tracker (proto/trk_ble_status.yaml) with up to eight logs, newest first, built with the
  // generated codec (which states this build's fingerprint). room: the room bits (open 1, flash_fault 2, cant_write 4,
  // erasing 8, stopped 16); freeKib and needKib: the erased room and what an Arm needs. A log's format is "other", else
  // this firmware's.
  const ROOM = { open: 1, flash_fault: 2, cant_write: 4, erasing: 8, stopped: 16 };
  function statusBytes(over) {
    const o = Object.assign({ state: ST.safe, radio: 2, flags: 0, room: ROOM.open, freeKib: 5 * 1024, needKib: 1024, logs: [] }, over);
    const list = (f) => Array.from({ length: 8 }, (_, i) => (i < o.logs.length ? f(o.logs[i]) : 0));
    return Msg.encodeWire("trk_ble_status", { state: o.state, radio: o.radio, flags: o.flags, room: o.room,
      logs: o.logs.length, free_kib: o.freeKib, need_kib: o.needKib, chunk_payload: 496, att_mtu: 517,
      log_id: list((l) => l.id), size_bytes: list((l) => l.size), start_t_us: list((l) => BigInt(l.startUs || 0)),
      log_flags: list((l) => (l.open ? 1 : 0) | (l.gps ? 2 : 0) | (l.flight ? 4 : 0) | (l.copied ? 8 : 0) |
        (l.format === "other" ? 16 : 0)),
      close_reason: list((l) => l.closeReason || 0) });
  }
  // A verdict notify (proto/trk_ble_verdict.yaml): storage's answer to a mark copied (op 1) or delete (op 2) of log.
  function verdictBytes(over) {
    const o = Object.assign({ op: 2, log: 7, verdict: 0, ticket: 1 }, over);
    return Msg.encodeWire("trk_ble_verdict", { verdict: o.verdict, log_id: o.log, ticket: o.ticket, op: o.op });
  }
  // GPS time in us for a UTC time in ms (18 leap seconds).
  const gpsUs = function (utcMs) { return (utcMs - Date.UTC(1980, 0, 6) + 18000) * 1000; };
  const TWO_LOGS = [{ id: 7, size: 1300, startUs: gpsUs(Date.UTC(2026, 10, 21, 21, 40)), gps: true, flight: true },
    { id: 6, size: 2048, startUs: 754000000 }];
  // One open log and closed ones, each closed with a real reason (close_reason, proto/log_record.yaml): a flight log
  // copied, one not, and the oldest in another format.
  const CR = Msg.TABLE.enums.close_reason.values;
  const KIND_LOGS = [{ id: 9, size: 4096, startUs: 0, open: true },
    { id: 8, size: 2048, startUs: 754000000, closeReason: CR.power_on },
    { id: 7, size: 1300, startUs: gpsUs(Date.UTC(2026, 10, 21, 21, 40)), gps: true, flight: true, copied: true, closeReason: CR.new_load },
    { id: 6, size: 512, startUs: 700000000, closeReason: CR.power_on, format: "other" }];
  const after = function (over) { return function (v) { v.onEnvelope(cmd(over), 0); }; };
  // The Tracker's default retrieval presets (firmware/apps/s3/main/flight/profile.hpp; #328): Standard, Close and
  // Long search, as trk_profile fields.
  const presetNames = new Uint8Array(48);
  ["Standard", "Close", "Long search"].forEach(function (n, i) { presetNames.set(new TextEncoder().encode(n), 12 * i); });
  const DEFAULT_PRESETS = { presets: 3, preset_fast_s: [0, 21600, 0, 0], preset_window_s: [60, 60, 60, 0],
    preset_first_s: [60, 60, 120, 0], preset_cap_s: [900, 900, 3600, 0], preset_growth: [2, 2, 2, 0],
    preset_name: presetNames };
  // The flight-profile characteristic's read (proto/trk_ble_profile.yaml): rec is the trk_profile fields, with
  // name as a string; over sets the read's own fields (flags, result, write_id).
  function profileBytes(rec, over) {
    const name = new Uint8Array(30);
    name.set(new TextEncoder().encode((rec && rec.name) || ""));
    const r = Object.assign({ guide: 0, start_preset: 0, expected_flight_s: 600, boost_s: 30, options: 0 }, DEFAULT_PRESETS, rec, { name: name });
    return Msg.encodeWire("trk_ble_profile", Object.assign({ flags: 0, result: 0, write_id: 0 }, over,
      { record: Msg.encodeWire("trk_profile", r) }));
  }
  // Each state: a fresh viewer, connected, fed one envelope at t = 0, then read at `at` ms.
  function state(name, over, opt) {
    opt = opt || {};
    return { name: name, at: opt.at || 0, make: function () {
      const v = new Env.Viewer(Msg, ZONE);
      v.setBle(opt.ble || "connected");
      v.setPresets(opt.presets !== undefined ? opt.presets : STARTING_PRESETS);
      if (over) v.onEnvelope(opt.raw ? over() : env(over, opt.link), opt.feedAt || 0);
      if (opt.after) opt.after(v);
      if (opt.profile && FP) v.setProfile(profileCard(opt.profile).card.summary(true));
      return v;
    }, tracker: opt.tracker && Log ? function () {
      const t = new Log.Session(ZONE);
      t.setLink(true, "connected to XIAO-LOG");
      opt.tracker(t);
      return t;
    } : null, profile: opt.profile && FP ? function () { return profileCard(opt.profile); } : null };
  }
  // The default profile's retrieval presets by number and name, as the page reads them from the Tracker (#328).
  const STARTING_PRESETS = [{ number: 0, label: "Standard" }, { number: 1, label: "Close" }, { number: 2, label: "Long search" }];
  // A flight-profile card as the page holds it: make(card) feeds it and returns the link {up, safe}. It keeps no
  // saved profile between tests.
  function profileCard(make) {
    const card = new FP.Card({ msg: Msg, storage: null });
    const link = make(card);
    return { card: card, link: link };
  }
  return { F: F, I: I, M: M, ST: ST, LF: LF, NOW: NOW, ZONE: ZONE, NONE_YET: NONE_YET, env: env, cmd: cmd, cmdBytes: cmdBytes,
    last: last, lastBytes: lastBytes, statusBytes: statusBytes, ROOM: ROOM, verdictBytes: verdictBytes, gpsUs: gpsUs, TWO_LOGS: TWO_LOGS, KIND_LOGS: KIND_LOGS, profileBytes: profileBytes, states: [
    state("no-packet", null, { ble: "idle" }),
    state("go-clean", { flags: F.gps_valid | F.ready_to_arm }),
    state("go-warnings", { items: ["pack_low", "gps_poor_fix", "baro_faulted", "pack_not_reported"], acked: ["baro_faulted"],
      flags: 0, fix_type: 0, num_sv: 2 }),
    state("go-sim", { flags: F.gps_valid | F.sim }),
    state("go-stale", { items: ["gps_poor_fix"] }, { at: 45000 }),
    state("weak-link", {}, { link: { rssiDbm: -118, snrDb: -12.5 } }),
    state("armed", { state: ST.armed, flags: F.gps_valid | F.armed }),
    state("armed-sim", { state: ST.armed, flags: F.gps_valid | F.armed | F.sim }),
    state("armed-fault", { state: ST.armed, flags: F.gps_valid | F.armed, items: ["flight_fault_armed_link_lost"] }),
    state("armed-fault-xiao-restart", { state: ST.armed, flags: F.gps_valid | F.armed | F.warm_restart, items: ["flight_fault_armed_xiao_restarted"] }),
    // Two reasons, one acked: the banner carries the one not acked; the card lists both, each with its own ack.
    state("armed-fault-two", { state: ST.armed, flags: F.gps_valid | F.armed | F.warm_restart,
      items: ["flight_fault_armed_xiao_restarted", "flight_fault_armed_link_lost"], acked: ["flight_fault_armed_link_lost"] }),
    state("armed-fault-acked", { state: ST.armed, flags: F.gps_valid | F.armed | F.sim, items: ["flight_fault_armed_link_lost"], acked: [0] }),
    state("armed-phone-lost", { state: ST.armed, flags: F.gps_valid | F.armed }, { at: 45000, after: function (v) { v.setBle("disconnected"); } }),
    state("boost", { state: ST.boost, flags: F.gps_valid | F.armed | F.sim, alt_agl_m: 412.6, vz_n_mps: -87.25 }),
    // Issue #507: the GPS fix has dropped out in flight; nav's estimates stay.
    state("boost-gps-lost", { state: ST.boost, flags: F.armed | F.fix_stale, fix_type: 0, alt_agl_m: 812.5, vz_n_mps: -31.25, peak_alt_m: 1500, nav_sensors: 5 }),
    state("boost-nav-none", { state: ST.boost, flags: F.armed, fix_type: 0, peak_alt_m: 1500, nav_quality: 0, nav_sensors: 0 }),
    state("descent", { state: ST.descent, flags: F.gps_valid | F.armed, alt_agl_m: 215, vz_n_mps: 6.5, pyro_fired: 3 }),
    // A launch while safe: the state follows the flight with armed clear.
    state("boost-unarmed", { state: ST.boost, flags: F.gps_valid, alt_agl_m: 412.6, vz_n_mps: -87.25 }),
    state("retrieval", { state: ST.retrieval, flags: F.retrieval_latch | F.ble_on | (3 << 11), alt_agl_m: 1, items: ["baro_faulted", "pack_below_warning"] }),
    // A Tracker image on another protocol (other fingerprint bits). The page refuses it.
    state("other-protocol", function () { const e = env({}); e.packet[0] ^= 1; return e; }, { raw: true }),
    // A packet of the wrong size (60 bytes). The page refuses it.
    state("short-packet", function () { const e = env({}); e.packet = e.packet.slice(0, 60); return e; }, { raw: true }),
    // Retrieval wake: the GPS wait ran out, so the position is the last fix (flags bit 15).
    state("retrieval-stale-fix", { state: ST.retrieval, flags: F.retrieval_latch | F.fix_stale, fix_type: 0 }),
    // A retrieval beacon announcing the next wake 15 min on, read 5 min later: the link is not lost, and the
    // next contact counts down (#327). A Find held for that wake shows as waiting for it.
    state("retrieval-gap", { state: ST.retrieval, flags: F.retrieval_latch | F.gps_valid, next_tx_ds: 9000 }, { at: 300000 }),
    state("retrieval-gap-holding", { state: ST.retrieval, flags: F.retrieval_latch | F.gps_valid, next_tx_ds: 9000 },
      { at: 300000, after: after({ state: "holding", cmd: "find_beeper", seq: 1, tap: 1, ageCs: 0 }) }),
    // The beacon announced 1 min on and has not come 2 min later: the beacon was missed.
    state("retrieval-missed", { state: ST.retrieval, flags: F.retrieval_latch | F.gps_valid, next_tx_ds: 600 }, { at: 120000 }),
    // The event block: the latest event and its age at packet time.
    state("descent-landing-event", { state: ST.descent, flags: F.gps_valid | F.armed, event: 3, event_age_ds: 125, launch_age_ds: 900, peak_alt_m: 1500 }),
    // A restart after the event, with the rocket's clock not continuing: the age is not a number (65535).
    state("retrieval-restored-event", { state: ST.retrieval, flags: F.retrieval_latch, event: 3, event_age_ds: 65535, launch_age_ds: 65535, peak_alt_m: 1500 }),
    // Burnout is the latest event in the coast until Apogee replaces it.
    state("boost-burnout-event", { state: ST.boost, flags: F.gps_valid | F.armed, event: 4, event_age_ds: 30, launch_age_ds: 60, peak_alt_m: 300 }),
    // The health board has not published: battery, health items and Guide age are the packet's no-data values
    // (every item 0 with health_marks.more set).
    state("no-health-board", { vbat_dv: 0, health_marks: M.more, guide_age_ds: 65535 }),
    // More items than fit: the page never takes the list as complete.
    state("go-more", { items: ["gps_poor_fix", "baro_faulted", "logger_room_short", "pack_below_warning", "flight_not_reported",
      "baro_not_reported", "logger_erasing"], health_marks: M.more }),
    // The one Arm check short of room: a hard stop, with how much is short and the oldest log to delete from the Tracker.
    state("go-room-short", { items: ["logger_room_short"] }, { after: function (v) { v.setRoom("short by 1.0 MiB: delete Log 4 (oldest)"); } }),
    // A Guide installed: the table's guide list applies, so link_down blocks Arm (with no Guide it is shown only).
    state("go-guide-link-down", { flags: F.gps_valid | F.guide_installed, items: ["link_down"] }),
    state("go-no-guide-link-down", { flags: F.gps_valid, items: ["link_down"] }),
    // PG-1: the command in flight with its state, each kind of outcome, and no reply.
    state("go-confirm-arm", { flags: F.gps_valid | F.ready_to_arm }, { after: function (v) { v.press("arm", undefined, "2:02:11 PM", 7); } }),
    state("cmd-arming", { flags: F.gps_valid | F.ready_to_arm }, { at: 1000, after: function (v) {
      v.press("arm", undefined, "2:02:11 PM", 7);
      v.press("arm-confirm", undefined, "2:02:13 PM", 8);
      v.sent("");
      v.onEnvelope(cmd({ state: "holding", cmd: "arm", seq: 5, tap: 8, ageCs: 300 }), 0);
    } }),
    state("cmd-arm-refused", { items: ["gps_poor_fix"], flags: 0 }, { after: after({ state: "echoed", cmd: "arm", seq: 5, result: "warn_not_acked", tap: 8, ageCs: 120 }) }),
    state("cmd-disarm-no-reply", { state: ST.armed, flags: F.gps_valid | F.armed }, { after: after({ state: "no_reply", cmd: "disarm", seq: 6, tap: 3, ageCs: 50 }) }),
    state("cmd-find-worked", { state: ST.retrieval, flags: F.retrieval_latch | F.ble_on | (3 << 11) },
      { after: after({ state: "echoed", cmd: "find_ble", seq: 9, result: "worked", tap: 4 }) }),
    state("cmd-refused-mine", { state: ST.armed, flags: F.gps_valid | F.armed }, { after: function (v) {
      v.press("disarm", undefined, "2:02:11 PM", 7);
      v.sent("");
      v.onEnvelope(cmd({ state: "holding", cmd: "disarm", seq: 6, tap: 9, refused: 1, refusedTap: 7, ageCs: 200 }), 0);
    } }),
    state("cmd-not-sent", { state: ST.armed, flags: F.gps_valid | F.armed }, { after: function (v) {
      v.press("disarm", undefined, "2:02:11 PM", 7);
      v.sent("phone not connected to the ground station");
    } }),
    // Beep on a rocket with no beeper: the button stays, and the rocket's answer says why.
    state("cmd-beep-no-beeper", { state: ST.retrieval, flags: F.retrieval_latch },
      { after: after({ state: "echoed", cmd: "find_beeper", seq: 10, result: "no_beeper", tap: 5 }) }),
    // The retrieval-profile change sent in flight, held at the relay.
    state("cmd-profile-boost", { state: ST.boost, flags: F.gps_valid | F.armed, alt_agl_m: 412.6, vz_n_mps: -87.25 },
      { after: after({ state: "holding", cmd: "retrieval_profile", seq: 11, code: 0, tap: 6, ageCs: 150 }) }),
    // After a ground station restart: its saved packet, from before restart, with both heard times.
    state("restart-last-known", null, { at: NOW, after: restart({ arrivalMs: Date.UTC(2026, 10, 21, 21, 42), goodFixMs: Date.UTC(2026, 10, 21, 21, 41),
      flags: LF.from_before_restart | LF.arrival_known | LF.good_fix_heard | LF.good_fix_known }, { state: ST.retrieval, flags: F.retrieval_latch | F.fix_stale, fix_type: 0 }) }),
    // No packet with a good fix heard: the heard time only.
    state("restart-no-good-fix", null, { at: NOW, after: restart({ arrivalMs: Date.UTC(2026, 10, 21, 21, 42),
      flags: LF.from_before_restart | LF.arrival_known }, { state: ST.retrieval, flags: F.retrieval_latch, fix_type: 0 }) }),
    // Heard before any phone gave the ground station the time, and on the day before.
    state("restart-times-unknown", null, { at: NOW, after: restart({ goodFixMs: Date.UTC(2026, 10, 20, 23, 5),
      flags: LF.from_before_restart | LF.good_fix_heard | LF.good_fix_known }, { state: ST.retrieval, flags: F.retrieval_latch }) }),
    // The Tracker answered its status at connect, but not yet the list: the logs read as unanswered, not empty.
    state("tracker-list-unanswered", { flags: F.gps_valid }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ logs: [] })), true);
    } }),
    // The Tracker tab with the Tracker connected: two logs, newest first, one part downloaded.
    state("tracker-logs", { flags: F.gps_valid }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ logs: TWO_LOGS })));
      t.download(7);
      t.onChunk(Log.parseChunk(Log.encodeChunk(7, 0, 0, new Uint8Array(496))));
      t.stop();
    } }),
    // The list kinds: open, closed copied and not, and the oldest in another format (Delete offered on it alone).
    state("tracker-log-kinds", { flags: F.gps_valid }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ logs: KIND_LOGS })));
    } }),
    // A delete of the oldest log that storage refused: the row says why, and the list is as it was.
    state("tracker-delete-refused", { flags: F.gps_valid }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ logs: KIND_LOGS })));
      t.deleteLog(6);
      t.onVerdict(Log.parseVerdict(verdictBytes({ log: 6, verdict: Msg.TABLE.enums.log_verdict.values.not_copied })));
    } }),
    // A full, checked copy of a closed log, marked copied by the Tracker. Room is short, an erase runs, and a send was
    // refused.
    state("tracker-copied", { flags: F.gps_valid }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ room: ROOM.open | ROOM.erasing, freeKib: 512, needKib: 1536, logs: TWO_LOGS })));
      t.download(7);
      [[0, 496, 0], [496, 496, 0], [992, 308, (1 << Msg.TABLE.frame.find((f) => f.name === "trk_ble_chunk").head.fields.find((f) => f.name === "flags").bits.last)]].forEach(function (c) {
        t.onChunk(Log.parseChunk(Log.encodeChunk(7, c[0], c[2], new Uint8Array(c[1]))));
      });
      t.markSaved(7);
      t.onVerdict(Log.parseVerdict(verdictBytes({ op: 1, log: 7, verdict: 0 })));
      t.onStatus(Log.parseStatus(statusBytes({ room: ROOM.open | ROOM.erasing, freeKib: 512, needKib: 1536, flags: 4,
        logs: [Object.assign({}, TWO_LOGS[0], { copied: true }), TWO_LOGS[1]] })));
    } }),
    // The flight profile with the Tracker connected and Safe: a saved Guided profile, and the GO view's lines.
    state("tracker-profile", { flags: F.gps_valid | F.ready_to_arm | F.guide_installed }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ logs: TWO_LOGS })));
    }, profile: function (c) {
      c.onBytes(profileBytes({ guide: 1, name: "Guided" }));
      return { up: true, safe: true };
    } }),
    // The default in use, and the Tracker refused an emulated Guide its build does not have.
    state("tracker-profile-refused", { flags: F.gps_valid | F.ready_to_arm }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ logs: TWO_LOGS })));
    }, profile: function (c) {
      c.edit("guide", "emulated");
      c.answered(c.parse(profileBytes({}, { flags: 1 | 2, result: 6, write_id: 9 })));
      return { up: true, safe: true };
    } }),
    // Armed: the profile shows, and nothing offers Send.
    state("tracker-profile-armed", { state: ST.armed, flags: F.gps_valid | F.armed }, { at: NOW, feedAt: NOW, tracker: function (t) {
      t.onStatus(Log.parseStatus(statusBytes({ state: ST.armed, logs: TWO_LOGS })));
    }, profile: function (c) {
      c.onBytes(profileBytes({ name: "Plain", expected_flight_s: 450 }));
      return { up: true, safe: false };
    } }),
  ] };
};
