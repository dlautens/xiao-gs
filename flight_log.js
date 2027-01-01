/* Turns a saved flight log file into the flight object flight_review.js draws.
 * Records are read with the generated codec (proto/gen/htg4_msg.js, decodeLog); this file only
 * decides what each record means for the picture. It reads the bus-topic records the logger
 * records (trk_nav, trk_baro, gps_pvt, reported_state, trk_event, valid_command, time_model) and the
 * log's own marks and text lines. The index entry carries the build ID. trk_nav's height is already above the pad (nav owns the pad,
 * tracker/navigation.md), so the picture draws it as it is; the barometer and GPS heights take their zero from
 * nav's saved pad reference (nav_pad). The pad's true-altitude 1-sigma and whether that altitude was measured
 * on the ground go with that reference, for GPS apogee. Each GPS fix keeps its vertical accuracy, also for GPS apogee.
 * It also reads the logger's own accounts: a repeated warning's count (repeat_count) and the samples it dropped for
 * each source (logger_health, storage.md, Writing). */
(function (root) {
  "use strict";

  const GPS_EPOCH_MS = Date.UTC(1980, 0, 6), WEEK_S = 604800;
  // GPS time is ahead of UTC by the leap seconds (DESIGN.md, Time: the page is the one place GPS time becomes UTC).
  // A log's own count is its newest valid gps_week; LEAP_S, the count since 2017, only when the log has none.
  const LEAP_S = 18;
  function leapS(records) {
    let leap = LEAP_S;
    records.forEach(function (r) { if (r.name === "gps_week" && r.values && r.values.rx_valid) leap = r.values.leap_s; });
    return leap;
  }
  const COMMAND_NAMES = { arm: "Arm", disarm: "Disarm", unlock: "Rocket found, unlock", ack_warning: "Ack warning",
    find_ble: "Turn on rocket Bluetooth", find_beeper: "Beep",
    retrieval_profile: "Retrieval profile", keepalive: "Keepalive" };

  function median(a) {
    if (!a.length) return NaN;
    const s = a.slice().sort(function (x, y) { return x - y; });
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  }
  const ascii = function (bytes) { return String.fromCharCode.apply(null, Array.from(bytes).filter(function (b) { return b >= 32 && b < 127; })); };

  // The build ID as people see it (docs/design/messages.md, The protocol): 561656b, 561656b-dirty or unknown.
  function buildIdText(id) {
    if (!id) return "unknown";
    return (id >>> 4).toString(16).padStart(7, "0") + ((id & 0xf) !== 0 ? "-dirty" : "");
  }

  // A protocol as people see it: eight hex digits, the name of its published folder.
  function protocolText(fp) { return (fp >>> 0).toString(16).padStart(8, "0"); }
  // Why a board's message can't be read here: its layout states another protocol (docs/design/messages.md, The protocol).
  // The number is shown only from a message of the size this page knows, where the field is where this page looks.
  function foreignText(M, layout, bytes) {
    const lay = M.TABLE.wire.find(function (l) { return l.name === layout; });
    const theirs = bytes.byteLength === lay.size
      ? new DataView(bytes.buffer, bytes.byteOffset, lay.size).getUint32(M.fieldOf(layout, "fingerprint").offset, true) : 0;
    return (theirs ? "It is on protocol " + protocolText(theirs) : "It is on another protocol") + ", this page is on " +
      protocolText(M.TABLE.fingerprint) + ". The page and both boards need the same build.";
  }

  function build(bytes, M) {
    M = M || root.HTG4Msg;
    let log;
    try {
      log = M.decodeLogFile ? M.decodeLogFile(bytes) : M.decodeLog(bytes);
    } catch (e) {
      if (e.fingerprint !== undefined) throw e;
      throw new Error("This file holds no flight log records.");
    }
    const recs = log.records;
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
    let week = null;
    const leap = leapS(recs);
    recs.forEach(function (r, i) {
      const s = Number(r.t_us) / 1e6, v = r.values;
      if (v && r.name === "marker" && en(MARK, "kind", v.kind) === "reboot") { reboots.push(s); fits.push([]); fixes.push([]); weeks.push(null); }
      const k = restartOf[i] = reboots.length;
      if (!v) return;
      if (r.name === "gps_week" && v.rx_valid) week = weeks[k] = v.week;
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
    // A fix whose receiver time is valid (validTime and fullyResolved) sits at its own GPS time, in the week nearest
    // its board time's, plus the receiver's output lag (the median, over the restart's fixes, of their board stamps'
    // clock time less their time of week): board time across Retrieval's deep sleeps is only roughly right, and those
    // wakes log no model of their own (#1692). The lag is each restart's own: a restart with no model takes its
    // clock from its fixes' own times, so its lag is zero.
    const timed = function (r) { return r.name === "gps_pvt" && r.values && (r.values.rx_valid & 6) === 6; };
    const gOf = recs.map(function (r, i) { return gpsOf(Number(r.t_us) / 1e6, restartOf[i]); });
    const ownOf = function (g, v) {
      const tow = v.itow_ms / 1000;
      return Math.round((g - tow) / WEEK_S) * WEEK_S + tow;
    };
    const lags = fits.map(function () { return []; });
    recs.forEach(function (r, i) { if (timed(r)) lags[restartOf[i]].push(gOf[i] - ownOf(gOf[i], r.values)); });
    const lag = lags.map(function (l) { return l.length ? median(l) : 0; });
    const tOf = recs.map(function (r, i) {
      return timed(r) ? ownOf(gOf[i], r.values) + lag[restartOf[i]] : gOf[i];
    });
    const order = recs.map(function (r, i) { return i; }).sort(function (a, b) { return tOf[a] - tOf[b]; });
    if (recs.length) zero = tOf[order[0]] - Number(recs[order[0]].t_us) / 1e6;   // log time starts near board time

    // Pass 2: sort each record into the flight's series, in clock-time order, on log time (clock time
    // less the first record's clock time, plus its board time).
    const padRecs = [];
    const nav = { t: [], alt: [], vs: [], vs_sd: [], poor: [] }, baro = { t: [], alt: [] };
    const gps = { t: [], lat: [], lon: [], h: [], sv: [], hdop: [], fix3d: [], vAcc: [] }, noFix = [];
    const states = [], events = [], marks = [], text = [], byNumber = {}, cmdList = [], counts = {};
    const repeats = {}, health = [];
    let meta = { demo: false, sim: false, name: "", logId: null, board: "", build: "", launchUtcMs: null,
      bytes: bytes.length, skippedBytes: log.skipped, restarts: reboots.length, navFromBaro: false, noLaunch: false,
      navFrame: null };
    if (log.entry) {
      meta.build = buildIdText(log.entry.build_id);
      meta.sim = ((log.entry.marks >> 4) & 1) === 0;
    }
    let oldMarks = [], oldStates = [], tFirst = null, tLast = null;
    const L = { nav: bus("trk_nav"), baro: bus("trk_baro"), gps: bus("gps_pvt"), st: bus("reported_state"), ev: bus("trk_event"),
      cmd: bus("valid_command"), out: bus("trk_command_outcome"), mark: logType("marker"), dec: bus("trk_decision"), pad: bus("nav_pad") };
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
        case "trk_nav": {
          if (!bit(L.nav, "valid", v.valid, "alt")) break;
          nav.t.push(t); nav.alt.push(v.height_m);
          meta.navFrame = "pad";
          nav.vs.push(bit(L.nav, "valid", v.valid, "vel_d") ? -v.vel_n_mps[2] : NaN);
          nav.vs_sd.push(bit(L.nav, "valid", v.valid, "vel_d") ? v.vel_d_sigma_mps : NaN);
          nav.poor.push(en(L.nav, "quality", v.quality) !== "good");
          break;
        }
        case "nav_pad": padRecs.push({ t: t, v: v }); break;
        case "trk_baro": baro.t.push(t); baro.alt.push(v.alt_std_atm_m); break;
        case "gps_pvt": {
          const kind = en(L.gps, "fix_type", v.fix_type);
          if (kind === "none" || kind === "time_only" || bit(L.gps, "flags", v.flags, "invalid_llh")) { noFix.push(t); break; }
          gps.t.push(t); gps.lat.push(v.lat_e7 / 1e7); gps.lon.push(v.lon_e7 / 1e7); gps.h.push(v.h_msl_mm / 1000);
          gps.sv.push(v.num_sv); gps.hdop.push(v.pdop_x100 / 100); gps.fix3d.push(kind === "fix_3d");
          gps.vAcc.push(v.v_acc_mm / 1000);
          break;
        }
        case "reported_state": {
          const s = en(L.st, "state", v.state);
          if (s && (!states.length || states[states.length - 1].s !== s)) states.push({ t: t, s: s });
          break;
        }
        case "trk_decision": oldStates.push({ t: t, s: en(L.dec, "to_state", v.to_state) }); break;
        case "trk_event": {
          const kind = en(L.ev, "event", v.event);
          if (!kind || kind === "none") break;
          const e = { t: timeOf(v.event_t_us, restartOf[i]), kind: kind };
          if (kind === "apogee") e.alt = v.peak_alt_m;
          if (!events.some(function (x) { return x.kind === kind; })) events.push(e);
          break;
        }
        case "marker": {
          oldMarks.push({ t: t, kind: en(L.mark, "kind", v.kind) });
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
          const line = { t: t, scope: ascii(body.subarray(0, v.scope_len)), text: ascii(body.subarray(v.scope_len, v.scope_len + v.text_len)) };
          text.push(line);
          repeats[restartOf[i] + ":" + M.crc32(r.payload) + ":" + r.t_us] = { line: line };
          break;
        }
        // A repeated line's newest count replaces the earlier ones; it names its line by the line's CRC and board time.
        case "repeat_count": {
          const k = restartOf[i] + ":" + v.key + ":" + v.first_t_us;
          repeats[k] = Object.assign(repeats[k] || {}, { count: v.count, span: Number(v.last_t_us - v.first_t_us) / 1e6 });
          break;
        }
        case "logger_health": health.push({ t: t, k: restartOf[i], v: v }); break;
        default: break;
      }
    });
    // A log may carry the flight's events and states as marks and decision records.
    oldMarks.forEach(function (m) {
      if (m.kind === "launch" || m.kind === "apogee" || m.kind === "landing") {
        if (!events.some(function (e) { return e.kind === m.kind; })) events.push({ t: m.t, kind: m.kind });
      } else if (m.kind === "reboot") {
        marks.push(m);
      } else if (m.kind === "unlock") {
        marks.push({ t: m.t, kind: "unlock" }); // back in Safe; the log goes on until the power goes off
      }
    });
    Object.keys(repeats).forEach(function (k) { const r = repeats[k]; if (r.line && r.count > 1) r.line.repeat = { count: r.count, span: r.span }; });
    if (!states.length) oldStates.forEach(function (s) { if (s.s && (!states.length || states[states.length - 1].s !== s.s)) states.push(s); });
    if (!states.length) states.push({ t: tFirst, s: "safe" });
    events.sort(function (a, b) { return a.t - b.t; });

    // Everything moves to seconds from Launch. A log with no launch keeps its own start as zero.
    const launch = events.find(function (e) { return e.kind === "launch"; });
    const t0 = launch ? launch.t : tFirst;
    meta.noLaunch = !launch;
    const rel = function (arr) { for (let k = 0; k < arr.length; k++) arr[k] -= t0; };
    [nav.t, baro.t, gps.t, noFix].forEach(rel);
    [states, events, marks, text, health].forEach(function (list) { list.forEach(function (x) { x.t -= t0; }); });
    const commands = cmdList.map(function (c) { c.t -= t0; return c; });
    marks.sort(function (a, b) { return a.t - b.t; });

    // Heights become height above the pad by nav's saved pad reference: the first nav_pad record at or after
    // Launch, which the logger writes with the Launch restart record, after nav froze it (tracker/navigation.md, The pad). A fact the record lacks, or a log with no
    // record, leaves that sensor's heights as the sensor read them, and the page says so.
    const padBit = function (r, b) { return bit(L.pad, "flags", r.v.flags, b); };
    const real = padRecs.filter(function (r) { return padBit(r, "real"); });
    const ref = launch ? real.find(function (r) { return r.t >= t0; }) : real[real.length - 1];
    const hasBaro = !!ref && padBit(ref, "baro"), hasMsl = !!ref && padBit(ref, "msl");
    const baroRef = hasBaro ? ref.v.pad_baro_m : 0, gpsRef = hasMsl ? ref.v.pad_msl_m : 0;
    meta.noPadZero = !hasBaro || !hasMsl;
    for (let k = 0; k < baro.alt.length; k++) baro.alt[k] -= baroRef;
    for (let k = 0; k < gps.h.length; k++) gps.h[k] -= gpsRef;
    // The pad's position is where the fixes sat before Launch (nav_pad has none).
    const onPad = function (a) { const o = a.filter(function (x, k) { return gps.t[k] < 0; }); return o.length ? o : a.slice(0, 1); };
    const pad = { lat: median(onPad(gps.lat)), lon: median(onPad(gps.lon)), hMsl: gpsRef,
      hMslSigma: hasMsl ? ref.v.pad_msl_sigma_m : null,
      mslLow: hasMsl && padBit(ref, "msl_low") };

    if (!nav.t.length && baro.t.length) {            // no navigation records: stand the barometer in for them
      meta.navFromBaro = true;
      for (let k = 0; k < baro.t.length; k++) {
        let a = k, z = k;
        while (a > 0 && baro.t[k] - baro.t[a - 1] <= 0.5) a--;
        while (z < baro.t.length - 1 && baro.t[z + 1] - baro.t[k] <= 0.5) z++;
        let sum = 0;
        for (let j = a; j <= z; j++) sum += baro.alt[j];
        nav.t.push(baro.t[k]); nav.alt.push(sum / (z - a + 1));
        nav.vs.push(z > a ? (baro.alt[z] - baro.alt[a]) / (baro.t[z] - baro.t[a]) : 0); nav.vs_sd.push(NaN); nav.poor.push(false);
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
    // A gap with no no-fix record in it, where the logger's GPS drop count rose by a logger_health record no later than
    // 1 s after the gap (the count's publish gap, logger_health.yaml), is fixes the logger dropped, not GPS loss. The
    // rise is over the last record before the gap in the same restart, or over 0: the counts start over at each restart.
    const drops = function (h, name) { return h.v["drops_" + name]; };
    const droppedIn = function (t0, t1) {
      if (noFix.some(function (t) { return t > t0 && t < t1; })) return 0;
      let n = 0;
      health.forEach(function (h) {
        if (h.t <= t0 || h.t > t1 + 1) return;
        let before = 0;
        health.forEach(function (x) { if (x.t <= t0 && x.k === h.k) before = drops(x, "gps"); });
        n = Math.max(n, drops(h, "gps") - before);
      });
      return n;
    };
    const gpsLost = [], gpsDropped = [];
    for (let k = 1; k < gps.t.length; k++) {
      if (!(gps.t[k] - gps.t[k - 1] > 1.5 && flying(gps.t[k - 1]) && flying(gps.t[k]))) continue;
      const g = { t0: gps.t[k - 1], t1: gps.t[k] }, n = droppedIn(g.t0, g.t1);
      if (n > 0) { g.n = n; gpsDropped.push(g); } else gpsLost.push(g);
    }
    // The samples dropped for each source: each restart's newest counts, added up. Null when the log has no account.
    const SOURCES = ["gps", "baro", "accel", "nav", "facts", "text", "guide", "state"];
    let dropped = null;
    if (health.length) {
      dropped = {};
      SOURCES.forEach(function (s) {
        const last = {};
        health.forEach(function (h) { last[h.k] = drops(h, s); });
        dropped[s] = Object.keys(last).reduce(function (n, k) { return n + last[k]; }, 0);
      });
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
      gpsLost: gpsLost, gpsDropped: gpsDropped, dropped: dropped, text: text,
      records: Object.keys(counts).map(function (k) { return counts[k]; })
    };
  }

  root.FlightLog = { build: build, buildIdText: buildIdText, protocolText: protocolText, foreignText: foreignText, leapS: leapS, LEAP_S: LEAP_S, GPS_EPOCH_MS: GPS_EPOCH_MS };
  if (typeof module !== "undefined") module.exports = root.FlightLog;
})(typeof window !== "undefined" ? window : globalThis);
