/* Turns a saved flight log file into the flight object flight_review.js draws.
 * Records are read with the generated codec (proto/gen/htg4_msg.js, decodeLog); this file only
 * decides what each record means for the picture. It reads the bus-topic records the logger
 * records (trk_nav, trk_baro, gps_pvt, reported_state, trk_event, valid_command, time_model) and the
 * log's own marks, header, name and text lines. trk_nav's altitude is alt_msl_m (mean sea level); the picture's
 * navigation height is above the pad. */
(function (root) {
  "use strict";

  const GPS_EPOCH_MS = Date.UTC(1980, 0, 6), WEEK_S = 604800;
  const COMMAND_NAMES = { arm: "Arm", disarm: "Disarm", unlock: "Rocket found, unlock", ack_warning: "Ack warning",
    sim_on: "Sim on", sim_off: "Sim off", sim_boost: "Sim launch", find_ble: "Turn on rocket Bluetooth", find_beeper: "Beep",
    retrieval_profile: "Retrieval profile", keepalive: "Keepalive" };

  function median(a) {
    if (!a.length) return NaN;
    const s = a.slice().sort(function (x, y) { return x - y; });
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  }
  const ascii = function (bytes) { return String.fromCharCode.apply(null, Array.from(bytes).filter(function (b) { return b >= 32 && b < 127; })); };

  function build(bytes, M) {
    M = M || root.HTG4Msg;
    const log = M.decodeLog(bytes), recs = log.records;
    if (!recs.length) throw new Error("This file holds no flight log records.");
    const T = M.TABLE;
    const bus = function (name) { return T.layouts.find(function (l) { return l.name === name; }); };
    const logType = function (name) { return T.log.types.find(function (t) { return t.name === name; }); };
    const field = function (lay, name) { return lay.fields.find(function (f) { return f.name === name; }); };
    const en = function (lay, name, v) { return M.enumName(field(lay, name), v); };
    const bit = function (lay, name, v, b) { return ((v >> field(lay, name).bits[b]) & 1) === 1; };

    // Pass 1: one board clock through the whole log (DESIGN.md, Time). It continues across restarts,
    // and after a power loss it resumes as a lower bound, so a restart's records take the time model
    // fitted after it. A record belongs to the restart whose reboot mark it follows in the log, since
    // its stamp can fall before the mark's (the GPS task back-dates a boot's UART backlog). Its clock
    // time is its board time through that restart's model: the newest fit at or before it, else the
    // restart's first. A restart with no model uses its fixes' time of week, in its own GPS week when it
    // recorded one, else the nearest restart with a model. Records keep their own stamps and an event
    // window's held samples land after newer records, so pass 2 reads them in clock-time order.
    const TM = bus("time_model"), GPS = bus("gps_pvt"), MARK = logType("marker");
    const restartOf = new Array(recs.length), reboots = [], fits = [[]], fixes = [[]], weeks = [null];
    let week = null, leap = 18;
    recs.forEach(function (r, i) {
      const s = Number(r.t_us) / 1e6, v = r.values;
      if (v && r.name === "marker" && en(MARK, "kind", v.kind) === "reboot") { reboots.push(s); fits.push([]); fixes.push([]); weeks.push(null); }
      const k = restartOf[i] = reboots.length;
      if (!v) return;
      if (r.name === "gps_week" && v.rx_valid) { week = weeks[k] = v.week; leap = v.leap_s; }
      if (r.name === "gps_pvt" && en(GPS, "fix_type", v.fix_type) !== "none") fixes[k].push(v.itow_ms / 1000 - s);
      if (r.name === "time_model" && bit(TM, "flags", v.flags, "valid")) {
        fits[k].push({ s: s, off: Number(v.gps_offset_us) / 1e6, rate: Number(v.rate_ppb) / 1e9 });
      }
    });
    fits.forEach(function (list, k) {
      if (!list.length && fixes[k].length) list.push({ s: -Infinity, off: (weeks[k] !== null ? weeks[k] : week || 0) * WEEK_S + median(fixes[k]), rate: 0, fromFixes: true });
    });
    // A board time's clock time in restart k; a time with no record of its own (an event's tag) is in the
    // restart whose reboot mark it follows in time.
    const gpsOf = function (s, k) {
      if (k === undefined) for (k = 0; k < reboots.length && reboots[k] <= s;) k++;
      for (let d = 0; d < fits.length; d++) {
        const list = [fits[k - d], fits[k + d]].find(function (l) { return l && l.length; });
        if (!list) continue;
        let f = list[0];
        list.forEach(function (x) { if (x.s <= s) f = x; });
        return s + f.off + s * f.rate;
      }
      return s;
    };
    let zero = 0;
    const timeOf = function (boardUs, k) { return gpsOf(Number(boardUs) / 1e6, k) - zero; };
    const tOf = recs.map(function (r, i) { return timeOf(r.t_us, restartOf[i]); });
    const order = recs.map(function (r, i) { return i; }).sort(function (a, b) { return tOf[a] - tOf[b]; });
    if (recs.length) zero = tOf[order[0]] - Number(recs[order[0]].t_us) / 1e6;   // log time starts near board time

    // Pass 2: sort each record into the flight's series, in clock-time order, on log time (clock time
    // less the first record's clock time, plus its board time).
    const nav = { t: [], alt: [], vs: [], poor: [] }, navBias = [], pads = [], baro = { t: [], alt: [] };
    const gps = { t: [], lat: [], lon: [], h: [], sv: [], hdop: [] }, noFix = [];
    const states = [], events = [], marks = [], text = [], byNumber = {}, cmdList = [], counts = {};
    let meta = { demo: false, sim: false, name: "", logId: null, board: "", firmware: "", launchUtcMs: null,
      bytes: bytes.length, skippedBytes: log.skipped, restarts: reboots.length, navFromBaro: false, noLaunch: false,
      navFrame: null };
    let oldMarks = [], oldStates = [], tFirst = null, tLast = null;
    const L = { nav: bus("trk_nav"), baro: bus("trk_baro"), gps: bus("gps_pvt"), st: bus("reported_state"), ev: bus("trk_event"),
      cmd: bus("valid_command"), out: bus("trk_command_outcome"), mark: logType("marker"), dec: bus("trk_decision") };
    const uplinkCmd = M.fieldOf("lora_uplink", "cmd"), cmdResult = M.fieldOf("lora_packet", "cmd_result");

    order.forEach(function (i) {
      const r = recs[i], key = r.name || "type 0x" + r.type.toString(16);
      counts[key] = counts[key] || { name: key, count: 0, bytes: 0 };
      counts[key].count++; counts[key].bytes += T.log.head.size + r.payload.length + 4;
      const t = tOf[i] - zero, v = r.values;
      if (tFirst === null) tFirst = t;
      tLast = t;
      if (!v) return;
      switch (r.name) {
        case "flight_header":
          meta.logId = v.log_id; meta.sim = v.sim_bit === 1; meta.firmware = ascii(v.firmware_bytes);
          if (!marks.some(function (m) { return m.kind === "open"; })) marks.push({ t: t, kind: "open" });
          break;
        case "log_name": meta.name = ascii(v.name.slice(0, v.name_len)); break;
        case "trk_nav": {
          if (!bit(L.nav, "valid", v.valid, "alt")) break;
          nav.t.push(t); nav.alt.push(v.alt_msl_m);
          navBias.push(bit(L.nav, "valid", v.valid, "baro_bias") ? v.baro_bias_m : null);
          meta.navFrame = "msl";
          nav.vs.push(bit(L.nav, "valid", v.valid, "vel_d") ? -v.vel_n_mps[2] : NaN);
          nav.poor.push(en(L.nav, "quality", v.quality) !== "good");
          break;
        }
        case "trk_baro": baro.t.push(t); baro.alt.push(v.alt_std_atm_m); break;
        case "gps_pvt": {
          const kind = en(L.gps, "fix_type", v.fix_type);
          if (kind === "none" || kind === "time_only" || bit(L.gps, "flags", v.flags, "invalid_llh")) { noFix.push(t); break; }
          gps.t.push(t); gps.lat.push(v.lat_e7 / 1e7); gps.lon.push(v.lon_e7 / 1e7); gps.h.push(v.h_msl_mm / 1000);
          gps.sv.push(v.num_sv); gps.hdop.push(v.pdop_x100 / 100);
          break;
        }
        case "reported_state": {
          const s = en(L.st, "state", v.state);
          if (s && (!states.length || states[states.length - 1].s !== s)) states.push({ t: t, s: s });
          if (typeof v.pad_alt_m === "number" && field(L.st, "flags").bits.pad_alt !== undefined &&
              bit(L.st, "flags", v.flags, "pad_alt")) {
            // v8 names the nav frame the pad is in while it follows nav's datum on the pad (proto reported_state).
            const follows = typeof v.pad_bias_m === "number" && field(L.st, "flags").bits.pad_follows_datum !== undefined &&
              bit(L.st, "flags", v.flags, "pad_follows_datum");
            pads.push({ t: t, m: v.pad_alt_m, bias: follows ? v.pad_bias_m : null });
          }
          break;
        }
        case "trk_decision": oldStates.push({ t: t, s: en(L.dec, "to_state", v.to_state) }); break;
        case "trk_event": {
          const kind = en(L.ev, "event", v.event);
          if (!kind || kind === "none") break;
          const e = { t: timeOf(v.event_t_us), kind: kind };
          if (kind === "apogee") e.alt = v.peak_alt_m;
          if (!events.some(function (x) { return x.kind === kind; })) events.push(e);
          break;
        }
        case "marker": {
          // The close_reason name; a code with no name keeps its number, as the Bench list shows it (#1076).
          const reason = v.reason ? en(L.mark, "reason", v.reason) || "reason " + v.reason : "";
          oldMarks.push({ t: t, kind: en(L.mark, "kind", v.kind), reason: reason });
          break;
        }
        case "valid_command": {
          const c = M.enumName(uplinkCmd, v.cmd);
          if (c === "keepalive") break;
          // The command counter ties a command to its answer.
          const entry = { t: t, name: COMMAND_NAMES[c] || c || "command " + v.cmd, result: "no answer in the log" };
          byNumber[v.cmd_number] = entry;
          cmdList.push(entry);
          break;
        }
        case "trk_command_outcome": if (byNumber[v.cmd_number]) byNumber[v.cmd_number].result = (M.enumName(cmdResult, v.result) || "result " + v.result).replace(/_/g, " "); break;
        case "text_line": {
          const body = r.payload.subarray(6);
          text.push({ t: t, scope: ascii(body.subarray(0, v.scope_len)), text: ascii(body.subarray(v.scope_len, v.scope_len + v.text_len)) });
          break;
        }
        default: break;
      }
    });
    // A log may carry the flight's events and states as marks and decision records.
    oldMarks.forEach(function (m) {
      if (m.kind === "launch" || m.kind === "apogee" || m.kind === "landing") {
        if (!events.some(function (e) { return e.kind === m.kind; })) events.push({ t: m.t, kind: m.kind });
      } else if (m.kind === "reboot") {
        marks.push(m);
      } else if (m.kind === "close") {
        marks.push({ t: m.t, kind: "close", reason: m.reason || "" });
      } else if (m.kind === "unlock") {
        marks.push({ t: m.t, kind: "unlock" }); // back in Safe; the log goes on until the power goes off
      }
    });
    if (!states.length) oldStates.forEach(function (s) { if (s.s && (!states.length || states[states.length - 1].s !== s.s)) states.push(s); });
    if (!states.length) states.push({ t: tFirst, s: "safe" });
    events.sort(function (a, b) { return a.t - b.t; });

    // Everything moves to seconds from Launch. A log with no launch keeps its own start as zero.
    const launch = events.find(function (e) { return e.kind === "launch"; });
    const t0 = launch ? launch.t : tFirst;
    meta.noLaunch = !launch;
    const rel = function (arr) { for (let k = 0; k < arr.length; k++) arr[k] -= t0; };
    [nav.t, baro.t, gps.t, noFix].forEach(rel);
    [states, events, marks, text].forEach(function (list) { list.forEach(function (x) { x.t -= t0; }); });
    const commands = cmdList.map(function (c) { c.t -= t0; return c; });
    marks.sort(function (a, b) { return a.t - b.t; });

    // Heights become height above the pad. Barometer and GPS use what each read just before launch.
    // Navigation uses flight's pad altitude when the log has one (nav's altitude minus that pad, in
    // whichever frame the record used). A mean-sea-level record with no pad altitude uses the same
    // pre-launch reading. An older above-ground record with no pad altitude is already that height.
    const before = function (ts, vs) {
      const out = [];
      for (let k = 0; k < ts.length; k++) if (launch ? (ts[k] > -60 && ts[k] < -1) : k < 20) out.push(vs[k]);
      return out.length ? out : vs.slice(0, 1);
    };
    if (nav.t.length && pads.length) {
      // The pad flight had sent by then, shifted into this record's frame by flight's rule (tracker/flight.md,
      // Outputs): a state is stamped when flight publishes it, after the result that moved its pad (#958).
      const padAt = function (tRel, bias) {
        const abs = tRel + t0;
        let p = null;
        for (let i = 0; i < pads.length; i++) if (pads[i].t <= abs) p = pads[i]; else break;
        if (p === null) p = pads[0];
        return p.bias !== null && bias !== null ? p.m - (bias - p.bias) : p.m;
      };
      for (let k = 0; k < nav.alt.length; k++) nav.alt[k] -= padAt(nav.t[k], navBias[k]);
    } else if (nav.t.length) {
      const ref = median(before(nav.t, nav.alt));
      for (let k = 0; k < nav.alt.length; k++) nav.alt[k] -= ref;
    }
    const baroRef = median(before(baro.t, baro.alt)), gpsRef = median(before(gps.t, gps.h));
    for (let k = 0; k < baro.alt.length; k++) baro.alt[k] -= baroRef;
    for (let k = 0; k < gps.h.length; k++) gps.h[k] -= gpsRef;
    const pad = { lat: median(before(gps.t, gps.lat)), lon: median(before(gps.t, gps.lon)), hMsl: gpsRef };

    if (!nav.t.length && baro.t.length) {            // no navigation records: stand the barometer in for them
      meta.navFromBaro = true;
      for (let k = 0; k < baro.t.length; k++) {
        let a = k, z = k;
        while (a > 0 && baro.t[k] - baro.t[a - 1] <= 0.5) a--;
        while (z < baro.t.length - 1 && baro.t[z + 1] - baro.t[k] <= 0.5) z++;
        let sum = 0;
        for (let j = a; j <= z; j++) sum += baro.alt[j];
        nav.t.push(baro.t[k]); nav.alt.push(sum / (z - a + 1));
        nav.vs.push(z > a ? (baro.alt[z] - baro.alt[a]) / (baro.t[z] - baro.t[a]) : 0); nav.poor.push(false);
      }
    }
    if (!nav.t.length) throw new Error("This log has no height records (navigation or barometer), so there is no flight to draw.");
    for (let k = 0; k < nav.vs.length; k++) if (isNaN(nav.vs[k])) nav.vs[k] = k ? nav.vs[k - 1] : 0;

    // GPS lost: fixes more than 1.5 s apart while the rocket was flying.
    const flying = function (t) {
      let s = states[0].s;
      states.forEach(function (x) { if (x.t <= t) s = x.s; });
      return s === "boost" || s === "descent";
    };
    const gpsLost = [];
    for (let k = 1; k < gps.t.length; k++) {
      if (gps.t[k] - gps.t[k - 1] > 1.5 && flying(gps.t[k - 1]) && flying(gps.t[k])) gpsLost.push({ t0: gps.t[k - 1], t1: gps.t[k] });
    }

    // Launch as a clock time: log time plus the GPS time of log time zero, once some restart has a fit and
    // a fit from fixes alone has its GPS week.
    const fitted = fits.some(function (l) { return l.length; });
    if (fitted && (week !== null || !fits.some(function (l) { return l.length && l[0].fromFixes; }))) {
      meta.launchUtcMs = GPS_EPOCH_MS + (t0 + zero - leap) * 1000;
    }
    if (!meta.name) meta.name = meta.logId === null ? "log" : "log " + meta.logId;

    return {
      meta: meta, pad: pad, tStart: tFirst - t0, tEnd: tLast - t0,
      nav: nav, baro: baro, gps: gps, states: states, events: events, marks: marks, commands: commands,
      gpsLost: gpsLost, text: text,
      records: Object.keys(counts).map(function (k) { return counts[k]; })
    };
  }

  root.FlightLog = { build: build };
  if (typeof module !== "undefined") module.exports = root.FlightLog;
})(typeof window !== "undefined" ? window : globalThis);
