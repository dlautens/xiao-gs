/* The ground station side of the phone page (docs/design/web/WEB.md, gs/GS.md). The down envelopes:
 * type 2, the raw LoRa packet and its receive trailer (proto/gs_envelope.yaml, read here by hand because
 * the generated codec has no variable-length layout), type 3, the command report
 * (proto/gs_command_report.yaml) and type 4, the last known packet (proto/gs_last_packet.yaml), both
 * through the generated codec. The up messages the page writes: the command request, the phone's time
 * and its location, all through the generated codec. GsLink is the one connection to the ground station,
 * and Viewer turns the last envelope, packet and report into the text of each page region and the taps
 * into requests. The LoRa packet is decoded by proto/gen/htg4_msg.js (HTG4Msg.decodeWire); the viewer
 * reads fields by name through that codec's table.
 * Browser: globalThis.GsEnvelope; Node: module.exports. */
(function () {
  "use strict";
  const MAGIC = 0x47;
  const TYPE_RAW_LORA = 2;
  const TYPE_COMMAND = 3;
  const TYPE_LAST = 4;
  const HEADER = 4;
  const TRAILER = 12;
  const AGE_NONE = 0xffff;
  const CS_PER_S = 100;
  // The pad downlink period is 5 s; a packet older than two periods is shown as stale.
  const STALE_AFTER_S = 10;

  function viewOf(buf) {
    if (buf instanceof DataView) return buf;
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer || buf);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  function bytesOf(dv, from, len) {
    return new Uint8Array(dv.buffer, dv.byteOffset + from, len);
  }
  // The size the format file gives a layout (proto/*.yaml size).
  function sizeOf(Msg, name) {
    return Msg.TABLE.wire.find(function (l) { return l.name === name; }).size;
  }

  // One down notify or read. Msg is the generated codec. A type this page does not know is skipped.
  function parse(buf, Msg) {
    const dv = viewOf(buf);
    if (dv.byteLength < HEADER) return { err: "short envelope (" + dv.byteLength + " B)" };
    const magic = dv.getUint8(0);
    const type = dv.getUint8(1);
    const len = dv.getUint16(2, true);
    if (magic !== MAGIC) return { err: "bad envelope magic 0x" + magic.toString(16) };
    if (HEADER + len > dv.byteLength) return { err: "truncated envelope, len " + len };
    if (type === TYPE_COMMAND) return parseCommand(Msg, dv);
    if (type === TYPE_LAST) return parseLast(Msg, dv);
    if (type !== TYPE_RAW_LORA) return { err: "envelope type " + type + " not handled", skip: true };
    if (len < TRAILER) return { err: "type 2 len " + len + " < " + TRAILER };
    const pktLen = len - TRAILER;
    const t = HEADER + pktLen;
    return {
      packet: bytesOf(dv, HEADER, pktLen),
      rssiDbm: dv.getInt16(t, true),
      snrDb: dv.getInt16(t + 2, true) / 4,
      ageS: dv.getUint16(t + 4, true) === AGE_NONE ? null : dv.getUint16(t + 4, true) / CS_PER_S,
      rxOk: dv.getUint16(t + 6, true),
      rxErr: dv.getUint16(t + 8, true), // CRC + LoRa header errors (one count)
      rxRejected: dv.getUint16(t + 10, true),
    };
  }

  // A layout read by its known prefix, so a later field added at the end does not stop this page.
  function decodePrefix(Msg, name, dv) {
    const size = sizeOf(Msg, name);
    if (dv.byteLength < size) return { err: name + " is " + dv.byteLength + " B, needs " + size };
    try {
      return { msg: Msg.decodeWire(name, bytesOf(dv, 0, size)) };
    } catch (e) {
      return { err: name + ": " + String(e.message || e) };
    }
  }

  // Type 3: the relay's one command hold (proto/gs_command_report.yaml).
  function parseCommand(Msg, dv) {
    const d = decodePrefix(Msg, "gs_command_report", dv);
    if (d.err) return { err: d.err };
    const m = d.msg;
    const f = Msg.fieldOf("gs_command_report", "state");
    const refused = Msg.fieldOf("gs_command_report", "refused");
    return { command: {
      state: Msg.enumName(f, m.state) || "state " + m.state,
      cmd: m.cmd,
      channel: m.channel,
      cmdNumber: m.cmd_number,
      code: m.code,
      result: m.result,
      tap: m.tap,
      refused: Msg.enumName(refused, m.refused) || "reason " + m.refused,
      refusedTap: m.refused_tap,
      ageS: m.age_cs / CS_PER_S,
    } };
  }

  // Type 4: the last known packet with its two stamps in the phone's clock (proto/gs_last_packet.yaml).
  // A stamp that is not known is null; no time is made up.
  function parseLast(Msg, dv) {
    const d = decodePrefix(Msg, "gs_last_packet", dv);
    if (d.err) return { err: d.err };
    const m = d.msg;
    const fl = {};
    Msg.bitNames(Msg.fieldOf("gs_last_packet", "flags"), m.flags).forEach(function (b) { fl[b] = true; });
    return { last: {
      rssiDbm: m.rssi_dbm,
      snrDb: m.snr_qdb / 4,
      arrivalMs: fl.arrival_known ? Number(m.arrival_ms) : null,
      goodFixHeard: !!fl.good_fix_heard,
      goodFixMs: fl.good_fix_heard && fl.good_fix_known ? Number(m.good_fix_ms) : null,
      fromBeforeRestart: !!fl.from_before_restart,
      packet: Uint8Array.from(m.pkt),
    } };
  }

  // Every field of a layout, from the values given and 0 for the rest (the reserved bytes and any
  // field this message leaves at 0). The constant magic and version come from the format file.
  function encodeUp(Msg, name, values) {
    const layout = Msg.TABLE.wire.find(function (l) { return l.name === name; });
    const all = {};
    layout.fields.forEach(function (f) {
      const big = f.type === "i64" || f.type === "u64";
      let v = values[f.name] !== undefined ? values[f.name] : f.const !== undefined ? f.const : 0;
      if (big) v = BigInt(v);
      all[f.name] = v;
    });
    return Msg.encodeWire(name, all);
  }

  // One command request for the up characteristic (proto/gs_command_request.yaml). cmd is a
  // lora_uplink command name from the generated codec. The page does not sign and does not pick a
  // number; tap is the page's own byte.
  function encodeIntent(Msg, intent) {
    const cmd = Msg.fieldOf("lora_uplink", "cmd").enum[intent.cmd];
    if (cmd === undefined) throw new Error("no uplink command " + intent.cmd);
    return encodeUp(Msg, "gs_command_request", { cmd: cmd, channel: intent.channel || 0, code: intent.code || 0, tap: intent.tap & 0xff });
  }

  // The phone's clock time (proto/gs_phone_time.yaml), written on each connect (GS.md, Inputs).
  function encodePhoneTime(Msg, phoneMs) {
    return encodeUp(Msg, "gs_phone_time", { phone_ms: Math.round(phoneMs) });
  }

  const ACC_MAX_M = 65535;
  // The phone's location from browser geolocation (proto/gs_phone_location.yaml). accuracy 0 means not
  // given, so a reported accuracy under 1 m is sent as 1.
  function encodePhoneLocation(Msg, coords) {
    const acc = typeof coords.accuracy === "number" && isFinite(coords.accuracy) ?
      Math.min(ACC_MAX_M, Math.max(1, Math.round(coords.accuracy))) : 0;
    return encodeUp(Msg, "gs_phone_location", {
      acc_m: acc,
      lat_e7: Math.round(coords.latitude * 1e7),
      lon_e7: Math.round(coords.longitude * 1e7),
    });
  }

  // While connected, the page sends the phone's location every few seconds (WEB.md, Location). It
  // sends a browser fix only while it is recent, so a phone that lost its fix sends nothing and the
  // ground station shows "no phone fix" once its own freshness limit passes.
  const LOCATION_EVERY_MS = 5000;
  const LOCATION_FRESH_MS = 30000;
  function PhoneFix() {
    this.fix = null; // { coords, atMs } from the browser
    this.sentMs = null;
  }
  PhoneFix.prototype.update = function (position) {
    this.fix = { coords: position.coords, atMs: position.timestamp };
  };
  // True when a location should be written now.
  PhoneFix.prototype.due = function (nowMs) {
    if (!this.fix || nowMs - this.fix.atMs > LOCATION_FRESH_MS) return false;
    return this.sentMs === null || nowMs - this.sentMs >= LOCATION_EVERY_MS;
  };
  PhoneFix.prototype.take = function (nowMs) {
    this.sentMs = nowMs;
    return this.fix.coords;
  };
  PhoneFix.prototype.reset = function () { this.sentMs = null; };

  // The one connection to the ground station (WEB.md, Outputs): the down notifications, the up writes
  // one at a time, the phone's time on each connect and its location every few seconds while connected.
  // uuids: { svc, down, up }. hooks: onEnvelope(env), onState(text, ble), now().
  function GsLink(Msg, uuids, hooks) {
    this.Msg = Msg;
    this.uuids = uuids;
    this.hooks = hooks;
    this.dev = null;
    this.up = null;
    this.watched = null; // the device whose disconnect this link listens for
    this.writing = Promise.resolve();
    this.fix = new PhoneFix();
  }
  GsLink.prototype.connected = function () {
    return !!this.up && !!this.dev && !!this.dev.gatt && this.dev.gatt.connected;
  };
  GsLink.prototype.open = async function (dev) {
    const self = this;
    const h = this.hooks;
    h.onState("connecting " + (dev.name || ""), "connecting");
    const server = await dev.gatt.connect();
    const svc = await server.getPrimaryService(this.uuids.svc);
    const down = await svc.getCharacteristic(this.uuids.down);
    let up = null;
    try {
      up = await svc.getCharacteristic(this.uuids.up);
    } catch (e) {
      up = null; // a ground station with no up characteristic: every tap reports not sent
    }
    await down.startNotifications();
    down.addEventListener("characteristicvaluechanged", function (ev) {
      if (ev.target.value) h.onEnvelope(parse(ev.target.value, self.Msg));
    });
    if (this.watched !== dev) {
      this.watched = dev;
      dev.addEventListener("gattserverdisconnected", function () {
        self.up = null;
        self.fix.reset();
        h.onState("disconnected", "disconnected");
      });
    }
    this.dev = dev;
    this.up = up;
    h.onState("subscribed", "connected");
    // The phone's clock time first on each connect, so the ground station can stamp arrivals (GS.md, Inputs).
    if (up) {
      const err = await this.write(encodePhoneTime(this.Msg, h.now()));
      if (err) h.onState("phone time not sent: " + err);
    }
    try {
      h.onEnvelope(parse(await down.readValue(), this.Msg));
    } catch (e) { /* the notify path is enough */ }
  };
  // One up write, after any write before it. Resolves "" when the ground station took it, else the reason.
  GsLink.prototype.write = function (bytes) {
    const ch = this.up;
    if (!ch || !this.connected()) return Promise.resolve("phone not connected to the ground station");
    const done = this.writing.then(function () {
      return ch.writeValueWithResponse ? ch.writeValueWithResponse(bytes) : ch.writeValue(bytes);
    }).then(function () { return ""; }, function (e) { return String(e.message || e); });
    this.writing = done;
    return done;
  };
  // One command request. The relay holds it, signs it and retries it; the page does not resend.
  GsLink.prototype.request = function (intent) {
    return this.write(encodeIntent(this.Msg, intent));
  };
  // The location, when one is due (PhoneFix). Null when nothing was written.
  GsLink.prototype.tick = function (nowMs) {
    if (!this.connected() || !this.fix.due(nowMs)) return null;
    return this.write(encodePhoneLocation(this.Msg, this.fix.take(nowMs)));
  };
  // The rocket-found unlock (channels.md, Commands): the relay signs it and hands back the signed bytes on
  // the up characteristic, read once, and not on LoRa; the page writes them to the Tracker and resolves
  // with the Tracker's one-byte answer. tracker is log_download.js's Tracker.
  GsLink.prototype.unlockTo = function (tracker, intent) {
    const ch = this.up;
    if (!ch || !this.connected()) return Promise.reject(new Error("phone not connected to the ground station"));
    const bytes = encodeIntent(this.Msg, intent);
    const signed = this.writing.then(function () {
      return ch.writeValueWithResponse ? ch.writeValueWithResponse(bytes) : ch.writeValue(bytes);
    }).then(function () { return ch.readValue(); });
    this.writing = signed.then(function () { return ""; }, function () { return ""; });
    return signed.then(function (v) {
      const dv = viewOf(v);
      return tracker.unlock(Uint8Array.from(bytesOf(dv, 0, dv.byteLength)));
    });
  };

  // Downlink loss from seq gaps. Counts each new seq once; wraps at 16 bits.
  function LossCounter() {
    this.last = null;
    this.got = 0;
    this.missed = 0;
  }
  LossCounter.prototype.add = function (seq) {
    if (this.last === seq) return;
    if (this.last !== null) {
      const gap = (seq - this.last - 1 + 65536) % 65536;
      if (gap < 1000) this.missed += gap; // a larger jump is a tracker reboot, not loss
    }
    this.last = seq;
    this.got += 1;
  };
  LossCounter.prototype.percent = function () {
    const n = this.got + this.missed;
    return n === 0 ? 0 : (100 * this.missed) / n;
  };

  // New vs repeat: rx_ok counts accepted packets at the GS, so an unchanged rx_ok is a keepalive
  // repeat of the last packet (proto/gs_envelope.yaml). Returns true for a new packet.
  function RepeatFilter() { this.lastRxOk = null; }
  RepeatFilter.prototype.isNew = function (env) {
    if (env.packet.length === 0) return false;
    const fresh = this.lastRxOk === null || env.rxOk !== this.lastRxOk;
    this.lastRxOk = env.rxOk;
    return fresh;
  };

  // ---- Page viewer ----
  // The page is a viewer and a sender. It keeps the selected view, the last tap, the Arm confirm
  // step and its keepalive timer, and decides nothing: every line
  // below is a field of the last packet, envelope or command report put into words. A tap becomes
  // one intent; the relay holds, signs and retries it, and the rocket decides. A view
  // changes only in selectView(), which the page calls from a tab tap, so the screen does not
  // change under the operator's finger.
  const VIEWS = ["pad", "flight", "bench", "link"];
  // Display wording only: "weak" is within about 5 dB of the SF9/BW125 demodulation limit.
  const WEAK_SNR_DB = -7.5;
  const WEAK_RSSI_DBM = -115;
  const INT32_MIN = -2147483648;
  // Display names for the warn bits and the fault_armed reasons (proto/lora_packet.yaml). Which bits
  // are hard stops, the bit numbers and the reason numbers come from the generated codec.
  const WARN = {
    no_gps: "No GPS fix",
    baro_fault: "Baro fault",
    log_warn: "Log space low",
    log_block: "Log not recording (full, held for download, or fault)",
    batt_warn: "Battery low or unknown",
    batt_block: "Battery too low",
    fault_armed: "Fault while armed",
  };
  // One reason number arrives, the most severe by the rocket's rank. The page shows its text.
  const FAULT_REASON = { link_lost: "Link lost 60 s", guide_restarted: "Guide restarted", xiao_restarted: "XIAO restarted" };
  // fault_armed is shown only before launch (GO-NOGO); the rocket clears it at launch detection.
  const BEFORE_LAUNCH = { boot: true, safe: true, armed: true };
  // A launch while safe flies these states with the armed flag clear, and pyro stays locked out for
  // that whole flight (David, 2026-11-16). The page says so beside the state.
  const IN_FLIGHT = { boost: true, descent: true };
  // The one state list (proto/states.yaml), packet v5.
  const STATE = {
    boot: { word: "STARTING", sub: "booting", tone: "idle", text: "starting up" },
    safe: { word: "SAFE", sub: "on pad, not armed", tone: "safe", text: "pad safe" },
    armed: { word: "ARMED", sub: "on pad", tone: "armed", text: "armed on pad" },
    boost: { word: "BOOST", sub: "in flight", tone: "flight", text: "boost" },
    descent: { word: "DESCENT", sub: "in flight", tone: "flight", text: "descent" },
    retrieval: { word: "RETRIEVAL", sub: "landed, waiting to be found", tone: "landed", text: "retrieval" },
    fault: { word: "FAULT", sub: "rocket reports a fault", tone: "fault", text: "fault" },
  };
  const RETRIEVAL_STEP = ["none", "latched", "find received", "Bluetooth on", "unlock pending"];
  // Display wording for the event codes (the generated event_code enum). A code this page does not know
  // is shown by its number; none shows no row.
  const EVENT = { launch: "Launch", apogee: "Apogee", landing: "Landing" };
  const CONT = ["open", "marginal", "ok", "unknown"];
  // Nav's summary (nav_quality) and the inputs its filter uses (nav_sensors bits), issue #507.
  const NAV_QUALITY = ["no estimate", "reduced accuracy", "good"];
  const NAV_SENSORS = ["barometer", "GPS", "accelerometer"];
  // The armed keepalive is the page's timer: provisional 20 s (David, 2026-11-12). It runs
  // only while the rocket is armed on the pad and the page is in the foreground (PG-3).
  const KEEPALIVE_MS = 20000;
  // Display wording for the command in flight and its outcome (lora_uplink cmd names).
  const CMD = {
    arm: { label: "Arm", doing: "arming" },
    disarm: { label: "Disarm", doing: "disarming" },
    ack_warning: { label: "Ack", doing: "acking" },
    find_ble: { label: "Turn on rocket Bluetooth", doing: "turning rocket Bluetooth on" },
    find_beeper: { label: "Beep", doing: "asking for the beeper" },
    unlock: { label: "Unlock", doing: "unlocking" },
    sim_on: { label: "Sim on", doing: "turning sim on" },
    sim_off: { label: "Sim off", doing: "turning sim off" },
    sim_boost: { label: "Sim boost", doing: "sim boost" },
    retrieval_profile: { label: "Retrieval profile", doing: "changing the retrieval profile" },
  };
  // PLACEHOLDER: the retrieval profiles the control offers, by the number sent in the command's code.
  // The set of profiles and their labels are an open item in tracker/flight.md; today the only profile
  // is 0, the default (proto/topics/retrieval_profile.yaml). Replace this with the profile list from
  // proto/ once flight's job settles it.
  const PROFILES = [{ number: 0, label: "Default" }];
  // Each cmd_result put into words, with the next step for a refusal (a refusal's reason and
  // next step stay until a new command or a state change). The rocket decides; the page only reads it.
  const RESULT = {
    worked: { text: "worked" },
    wrong_phase: { text: "refused, wrong state", next: "The rocket does not take this command in its current state." },
    replay: { text: "refused, old command number", next: "Tap again. The ground station signs the rocket's next number." },
    bad_signature: { text: "refused, bad signature", next: "The ground station and the rocket must be built with the same key file." },
    nogo: { text: "refused, a hard stop is active", next: "Clear the hard stop, then tap again." },
    warn_not_acked: { text: "refused, a warning is not acked", next: "Ack each warning, then tap again." },
    sim_rule: { text: "refused, sim rule", next: "Sim changes only at pad safe." },
    busy: { text: "refused, rocket busy", next: "Tap again shortly." },
    not_applied: { text: "not applied", next: "Tap again." },
    moving: { text: "refused, the rocket is moving", next: "Hold the rocket still for 10 s, then tap again." },
    wrong_path: { text: "refused, not valid on this path", next: "Unlock over Bluetooth or USB, not LoRa." },
    no_beeper: { text: "refused, no beeper on this rocket", next: "Use Turn on rocket Bluetooth instead." },
  };
  const ICON = {
    ok: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    warn: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3L22.5 21h-21z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M12 10v5M12 17.6v.4" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/></svg>',
    stop: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 2.5h8l5.5 5.5v8L16 21.5H8L2.5 16V8z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M8 8l8 8M16 8l-8 8" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/></svg>',
    clock: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M12 6.5V12l4 2.5" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  function esc(t) {
    return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
  }
  function ageText(s) {
    if (s < 100) return Math.round(s) + " s";
    if (s < 6000) return Math.round(s / 60) + " min";
    return Math.round(s / 3600) + " h";
  }
  function row(k, v, icon) {
    return '<div class="row"><span class="k">' + esc(k) + '</span><span class="v' + (icon ? " v-" + icon : "") + '">' + (icon ? ICON[icon] : "") + esc(v) + "</span></div>";
  }
  function card(title, body, count) {
    return "<h2>" + esc(title) + (count === undefined ? "" : ' <span class="count">' + count + "</span>") + "</h2>" +
      (body ? '<div class="card">' + body + "</div>" : "");
  }
  function chList(mask) {
    const on = [1, 2, 3, 4].filter(function (n) { return (mask >> (n - 1)) & 1; });
    return on.length ? on.map(function (n) { return "channel " + n; }).join(", ") : "none";
  }

  // Opts (tests): timeZone and locale for the times shown; the phone's own when not given.
  function Viewer(Msg, opts) {
    this.Msg = Msg;
    this.timeZone = opts && opts.timeZone;
    this.locale = opts && opts.locale;
    this.wire = Msg.TABLE.wire.find(function (l) { return l.name === "lora_packet"; });
    this.loss = new LossCounter();
    this.repeats = new RepeatFilter();
    this.view = "pad"; // kept by the page, with the tap and keepalive state below
    this.lastTap = null; // { label, time, tap, status: confirm | cancelled | sending | sent | not_sent, error }
    this.confirmArm = false; // the confirm step before Arm
    this.confirmUnlock = false; // the confirm step before the rocket-found unlock (#308)
    this.keepalive = { lastMs: null, tap: null, error: "" };
    this.cmd = null; // last type 3 command report
    this.cmdAtMs = 0;
    this.outcome = { key: "", state: null }; // rocket state when an outcome was first shown
    this.ble = "idle"; // idle | connecting | connected | disconnected
    this.env = null; // last good envelope
    this.envAtMs = 0;
    this.fresh = false;
    this.pkt = null; // last decoded packet
    this.last = null; // last type 4 report, the ground station's saved packet with its stamps
    this.restored = false; // pkt is the ground station's packet from before its restart
    this.tracker = false; // the page's own Bluetooth link to the Tracker is up
    this.err = "";
    this.unread = false; // the newest packet could not be read
  }
  Viewer.prototype.field = function (name) {
    return this.wire.fields.find(function (f) { return f.name === name; });
  };
  Viewer.prototype.bits = function (name) {
    const set = {};
    if (this.pkt) this.Msg.bitNames(this.field(name), this.pkt[name]).forEach(function (b) { set[b] = true; });
    return set;
  };
  // The only place the view changes. Called from a tab tap.
  Viewer.prototype.selectView = function (name) {
    if (VIEWS.indexOf(name) >= 0) this.view = name;
    return this.view;
  };
  // A tap on a page button. Returns the intent to write ({ cmd, channel, code, tap }), or null
  // when the tap only changes what the page shows (the Arm confirm step). tapByte is
  // the page's own byte for this tap (1-255); the relay echoes it so the page can tell its own
  // refused tap from another phone's.
  Viewer.prototype.press = function (name, arg, timeText, tapByte) {
    const tap = { label: "", time: String(timeText), tap: tapByte, status: "sending", error: "" };
    let intent = null;
    this.confirmArm = false;
    this.confirmUnlock = false;
    if (name === "arm") {
      this.confirmArm = true;
      tap.label = "Arm";
      tap.status = "confirm";
    } else if (name === "arm-cancel") {
      tap.label = "Arm";
      tap.status = "cancelled";
    } else if (name === "arm-confirm") {
      tap.label = "Confirm arm";
      intent = { cmd: "arm" };
    } else if (name === "disarm") {
      tap.label = "Disarm";
      intent = { cmd: "disarm" };
    } else if (name === "find-ble") {
      // Find is two commands, one per button (lora.md, Find), each its own hold at the relay.
      tap.label = "Turn on rocket Bluetooth";
      intent = { cmd: "find_ble" };
    } else if (name === "find-beeper") {
      tap.label = "Beep";
      intent = { cmd: "find_beeper" };
    } else if (name === "profile") {
      // One retrieval-profile change per tap, the profile number in code (lora_uplink).
      const prof = PROFILES.find(function (x) { return String(x.number) === String(arg); });
      if (!prof) return null;
      tap.label = "Retrieval profile " + prof.label;
      intent = { cmd: "retrieval_profile", code: prof.number };
    } else if (name === "sim-on" || name === "sim-off") {
      tap.label = name === "sim-on" ? "Sim on" : "Sim off";
      intent = { cmd: name === "sim-on" ? "sim_on" : "sim_off" };
    } else if (name === "unlock") {
      this.confirmUnlock = true;
      tap.label = "Unlock";
      tap.status = "confirm";
    } else if (name === "unlock-cancel") {
      tap.label = "Unlock";
      tap.status = "cancelled";
    } else if (name === "unlock-confirm") {
      tap.label = "Confirm unlock";
      // The signed bytes go to the Tracker over the page's own Bluetooth link, so without that link
      // the page does not ask the relay to sign one. The Tracker and flight judge the unlock.
      if (!this.tracker) {
        tap.status = "not_sent";
        tap.error = "connect to the Tracker on the Bench tab first";
      } else {
        // via tells the page to read the signed bytes back and write them to the rocket.
        // The relay does not put this command on LoRa.
        intent = { cmd: "unlock", via: "rocket-ble" };
      }
    } else if (name === "ack") {
      // One ack_warning per tap, with the code the format file gives that warn bit (warn.ack).
      // A hard stop or a bit the file does not name has no code, so nothing is sent.
      tap.label = "Ack " + (WARN[arg] || arg);
      const code = this.Msg.ackCode(this.field("warn"), arg);
      if (code === undefined) {
        tap.status = "not_sent";
        tap.error = "this warning has no ack code";
      } else {
        intent = { cmd: "ack_warning", code: code };
      }
    } else {
      return null;
    }
    this.lastTap = tap;
    if (intent) intent.tap = tapByte;
    return intent;
  };
  // The page reports whether the write reached the ground station. err is "" when it did.
  // The rocket's answer on the XIAO-LOG unlock characteristic: one cmd_result byte.
  Viewer.prototype.noteUnlock = function (resultByte) {
    if (!this.lastTap) return;
    const name = this.Msg.enumName(this.Msg.fieldOf("lora_packet", "cmd_result"), resultByte);
    const words = RESULT[name] || { text: "outcome " + resultByte };
    this.lastTap.status = "answered";
    this.lastTap.answer = words.text + (words.next ? " " + words.next : "");
  };
  Viewer.prototype.sent = function (err) {
    if (!this.lastTap) return;
    this.lastTap.status = err ? "not_sent" : "sent";
    this.lastTap.error = err || "";
  };
  // The keepalive timer (PG-3). True when the page should write a keepalive now: armed on
  // the pad, Bluetooth up, the page in the foreground, no command held at the relay, and 20 s since
  // the last one. The first period starts when the page first sees the rocket armed, so a reload
  // sends nothing at once (PG-2). Backgrounding pauses it; back in the foreground an overdue
  // keepalive goes at once.
  Viewer.prototype.keepaliveDue = function (nowMs, visible) {
    const k = this.keepalive;
    if (this.rocketState().state !== "armed" || this.ble !== "connected") {
      k.lastMs = null;
      return false;
    }
    if (k.lastMs === null) {
      k.lastMs = nowMs;
      return false;
    }
    if (!visible || (this.cmd && this.cmd.state === "holding")) return false;
    return nowMs - k.lastMs >= KEEPALIVE_MS;
  };
  Viewer.prototype.keepaliveIntent = function (nowMs, tapByte) {
    this.keepalive.lastMs = nowMs;
    this.keepalive.tap = tapByte;
    this.keepalive.error = "";
    return { cmd: "keepalive", tap: tapByte };
  };
  Viewer.prototype.keepaliveSent = function (err) { this.keepalive.error = err || ""; };
  Viewer.prototype.setBle = function (s) { this.ble = s; };
  Viewer.prototype.setTracker = function (up) { this.tracker = !!up; };
  Viewer.prototype.onEnvelope = function (env, nowMs) {
    this.err = "";
    if (env.last) {
      this.onLast(env.last);
      return;
    }
    if (env.command) {
      this.cmd = env.command;
      this.cmdAtMs = nowMs;
      this.noteOutcome();
      return;
    }
    if (env.err) {
      if (!env.skip) this.err = env.err;
      return;
    }
    this.env = env;
    this.envAtMs = nowMs;
    this.fresh = this.repeats.isNew(env);
    if (!this.fresh) return; // keepalive repeat: link numbers move, the packet does not
    try {
      this.pkt = this.Msg.decodeWire("lora_packet", env.packet);
      this.restored = false;
      this.unread = false;
      this.loss.add(this.pkt.seq);
      if (!this.isGo()) this.confirmArm = false; // the confirm step belongs to the GO view
      this.noteOutcome();
    } catch (e) {
      // A packet this page cannot read (wrong version or size) is reported, not shown.
      this.unread = true;
      this.err = "packet not read: " + String(e.message || e);
    }
  };
  // Type 4. After a ground station restart its saved packet is shown, marked from before restart,
  // until a new packet comes (GS.md, Last known packet). A packet this page has heard live since is
  // newer, so a report that is not from before restart only refreshes the stamps.
  Viewer.prototype.onLast = function (last) {
    this.last = last;
    if (!last.fromBeforeRestart) {
      this.restored = false;
      return;
    }
    try {
      this.pkt = this.Msg.decodeWire("lora_packet", last.packet);
      this.restored = true;
      this.unread = false;
    } catch (e) {
      this.err = "saved packet not read: " + String(e.message || e);
    }
  };
  // A phone clock time in the phone's own time zone, labelled, with the date when it is not today
  // (WEB.md, Time). For example "3:42 PM CST" or "Nov 20, 3:42 PM CST".
  Viewer.prototype.localTime = function (ms, nowMs) {
    const day = { year: "numeric", month: "numeric", day: "numeric", timeZone: this.timeZone };
    const same = new Intl.DateTimeFormat(this.locale, day).format(ms) === new Intl.DateTimeFormat(this.locale, day).format(nowMs);
    const opts = { hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone: this.timeZone };
    if (!same) {
      opts.month = "short";
      opts.day = "numeric";
    }
    return new Intl.DateTimeFormat(this.locale, opts).format(ms);
  };
  // When the saved packet was heard, and when the last packet with a good fix was heard, for example
  // "last heard 3:42 PM CST, last good fix heard 3:41 PM CST". Only the heard time when no packet with
  // a good fix has been heard; "time not known" when the ground station had no phone time then.
  Viewer.prototype.heardText = function (nowMs) {
    const l = this.last;
    if (!l) return "";
    const when = function (ms, v) { return ms === null ? "time not known" : v.localTime(ms, nowMs); };
    return "last heard " + when(l.arrivalMs, this) + (l.goodFixHeard ? ", last good fix heard " + when(l.goodFixMs, this) : "");
  };
  // An outcome is shown until a new command or a state change. The page notes the rocket
  // state when it first sees each outcome; a later packet in another state ends the display.
  Viewer.prototype.noteOutcome = function () {
    const c = this.cmd;
    if (!c || (c.state !== "echoed" && c.state !== "no_reply")) return;
    const key = [c.state, c.cmd, c.cmdNumber, c.code, c.result, c.tap].join(",");
    if (key !== this.outcome.key) this.outcome = { key: key, state: this.rocketState().state };
  };
  Viewer.prototype.cmdName = function (value) {
    return this.Msg.enumName(this.Msg.fieldOf("lora_uplink", "cmd"), value);
  };
  Viewer.prototype.cmdLabel = function (c) {
    const name = this.cmdName(c.cmd);
    const known = CMD[name];
    if (!known) return { label: "Command " + c.cmd, doing: "sending command " + c.cmd };
    if (name === "ack_warning") return { label: "Ack code 0x" + c.code.toString(16).padStart(4, "0"), doing: "acking" };
    if (name === "retrieval_profile") {
      const prof = PROFILES.find(function (x) { return x.number === c.code; });
      return { label: "Retrieval profile " + (prof ? prof.label : "number " + c.code), doing: known.doing };
    }
    return known;
  };
  // The command in flight and its outcome, from the relay's type 3 report. Null
  // when there is nothing to show: no report, Bluetooth down, idle, a keepalive (a keepalive the
  // rocket does not echo is silent; its line is on the armed pad view), or an outcome whose
  // state has since changed.
  Viewer.prototype.command = function (nowMs) {
    const c = this.cmd;
    if (!c || this.ble !== "connected" || c.state === "idle") return null;
    if (this.cmdName(c.cmd) === "keepalive") return null;
    const lbl = this.cmdLabel(c);
    const age = c.ageS + Math.max(0, nowMs - this.cmdAtMs) / 1000;
    if (c.state === "holding") {
      return { kind: "holding", doing: lbl.doing, text: lbl.label + ": sent to the ground station, waiting for the rocket, " + ageText(age) };
    }
    if (this.outcome.state !== this.rocketState().state) return null;
    if (c.state === "no_reply") {
      return { kind: "no_reply", text: lbl.label + ": no reply from the rocket", next: "Check the link, then tap again." };
    }
    if (c.state !== "echoed") return { kind: "no_reply", text: lbl.label + ": relay " + c.state };
    const name = this.Msg.enumName(this.Msg.fieldOf("lora_packet", "cmd_result"), c.result);
    const r = RESULT[name] || { text: "outcome " + c.result + " (not known to this page)" };
    return { kind: name === "worked" ? "worked" : "refused", text: lbl.label + " " + r.text, next: r.next || "" };
  };
  // A tap of this page's that the relay did not send: busy (another command was held) or invalid (a
  // command or field the relay does not send). Null when the latest refusal is not this page's tap.
  Viewer.prototype.refusedMine = function () {
    const c = this.cmd;
    const mine = !!c && this.ble === "connected" && c.refused !== "none" && !!this.lastTap && this.lastTap.status === "sent" && c.refusedTap === this.lastTap.tap;
    return mine ? c.refused : null;
  };
  // Age of the last packet now: its age at the ground station plus the time since that report.
  Viewer.prototype.ageS = function (nowMs) {
    if (!this.env || this.env.ageS === null) return null;
    return this.env.ageS + Math.max(0, nowMs - this.envAtMs) / 1000;
  };
  Viewer.prototype.linkState = function (nowMs) {
    const age = this.ageS(nowMs);
    const bleUp = this.ble === "connected";
    const stale = age === null || age > STALE_AFTER_S;
    const weak = !!this.env && (this.env.snrDb < WEAK_SNR_DB || this.env.rssiDbm < WEAK_RSSI_DBM);
    const level = !bleUp || stale || this.unread || this.restored ? "lost" : weak ? "weak" : "healthy";
    let packet = age === null ? "no packet yet" : (level === "lost" ? "last packet " : "packet ") + ageText(age) + " ago";
    if (this.restored) packet = "no packet since the ground station restarted";
    const text = "Link " + level + (bleUp ? "" : " · phone not connected") +
      (this.unread ? " · packet not readable, see Link" : "") + " · " + packet;
    return { age: age, stale: stale || this.unread || this.restored, weak: weak, bleUp: bleUp, level: level, text: text };
  };
  // Rocket state as best known. armedText is the GO view wording.
  Viewer.prototype.rocketState = function () {
    if (!this.pkt) return { word: "NO DATA", sub: "no packet yet", tone: "idle", text: "unknown", state: null };
    const name = this.Msg.enumName(this.field("state"), this.pkt.state);
    const ph = STATE[name] || { word: "STATE " + this.pkt.state, sub: "unknown to this page", tone: "idle", text: "state " + this.pkt.state };
    const fl = this.bits("flags");
    let sub = ph.sub;
    let text = ph.text;
    if (name === "armed") {
      if (fl.sim) sub = "sim, pyro locked out";
      text = fl.sim ? "armed (" + sub + ")" : "armed on pad";
    } else if (fl.sim) {
      sub += ", sim";
      text += " (sim)";
    }
    if (IN_FLIGHT[name] && !fl.armed) {
      sub += ", not armed";
      text += " (not armed)";
    }
    // The command in flight beside the state, for example "pad safe (arming)".
    const c = this.cmd;
    if (c && this.ble === "connected" && c.state === "holding" && this.cmdName(c.cmd) !== "keepalive") {
      text += " (" + this.cmdLabel(c).doing + ")";
    }
    return { word: ph.word, sub: sub, tone: ph.tone, text: text, state: name };
  };
  Viewer.prototype.banners = function () {
    const fl = this.bits("flags");
    if (fl.sim) return [{ kind: "sim", text: "SIM" }];
    return [];
  };
  // fault_armed: the rocket stays armed and advises a disarm. An ack clears the banner, not the fault.
  Viewer.prototype.faultArmed = function () {
    const bit = this.field("warn").bits.fault_armed;
    const on = !!this.pkt && !!((this.pkt.warn >> bit) & 1) && !!BEFORE_LAUNCH[this.rocketState().state];
    let reason = "";
    if (on) {
      const f = this.field("fault_armed_reason");
      const name = this.Msg.enumName(f, this.pkt.fault_armed_reason);
      // Reason none with the bit set: no reason is shown, and none is made up.
      if (name !== "none") reason = FAULT_REASON[name] || "Reason " + (this.pkt.fault_armed_reason & f.mask) + " (not known to this page)";
    }
    return { on: on, acked: on && !!((this.pkt.warn_acked >> bit) & 1), reason: reason };
  };
  Viewer.prototype.warnings = function () {
    const out = { hard: [], warn: [] };
    if (!this.pkt) return out;
    const f = this.field("warn");
    const hard = this.Msg.hardStops(f, this.pkt.warn);
    const names = {};
    Object.keys(f.bits).forEach(function (k) { names[f.bits[k]] = k; });
    for (let bit = 0; bit < 16; bit++) {
      if (!((this.pkt.warn >> bit) & 1)) continue;
      const known = WARN[names[bit]];
      const item = {
        bit: bit,
        key: names[bit],
        name: known || "Code " + bit + " (not known to this page)",
        known: !!known,
        acked: !!((this.pkt.warn_acked >> bit) & 1),
      };
      (hard.indexOf(names[bit]) >= 0 ? out.hard : out.warn).push(item);
    }
    return out;
  };

  Viewer.prototype.headHtml = function (nowMs) {
    const st = this.rocketState();
    const ln = this.linkState(nowMs);
    const stale = !!this.pkt && (ln.stale || !ln.bleUp);
    const icon = stale ? "clock" : st.tone === "safe" || st.tone === "landed" ? "ok" : st.tone === "idle" ? "clock" : "warn";
    let lost = stale ? '<div class="lastknown">last known' + (ln.age === null || this.restored ? "" : ", " + esc(ageText(ln.age)) + " ago") + "</div>" : "";
    if (this.restored) lost += '<div class="restored">from before restart · ' + esc(this.heardText(nowMs)) + "</div>";
    return '<div class="pin t-' + st.tone + (stale ? " stale" : "") + '"><div class="state">' + ICON[icon] +
      '<span class="word">' + esc(st.word) + '</span><span class="sub">' + esc(st.sub) + "</span></div>" + lost + this.commandHtml(nowMs) +
      '<div class="linkline l-' + ln.level + '">' + ICON[ln.level === "healthy" ? "ok" : ln.level === "weak" ? "warn" : "stop"] +
      "<span>" + esc(ln.text) + "</span></div></div>";
  };
  // Pinned under the state on every view: the command in flight, then its outcome and next step.
  Viewer.prototype.commandHtml = function (nowMs) {
    const cm = this.command(nowMs);
    const icon = { holding: "clock", worked: "ok", refused: "stop", no_reply: "stop" };
    let out = cm ? '<div class="cmdline c-' + cm.kind + '" role="status">' + ICON[icon[cm.kind]] + "<span>" + esc(cm.text) +
      (cm.next ? '<span class="next">' + esc(cm.next) + "</span>" : "") + "</span></div>" : "";
    const why = this.refusedMine();
    if (why === "busy") {
      out += '<div class="cmdline c-refused" role="status">' + ICON.stop + "<span>" + esc(this.lastTap.label) +
        ' not sent: another command was in flight.<span class="next">Not applied, tap again.</span></span></div>';
    } else if (why) {
      out += '<div class="cmdline c-refused" role="status">' + ICON.stop + "<span>" + esc(this.lastTap.label) +
        ' not sent: the ground station does not send this command.<span class="next">Update the page or the ground station so they match.</span></span></div>';
    }
    return out;
  };
  Viewer.prototype.bannersHtml = function () {
    const fa = this.faultArmed();
    return (fa.on && !fa.acked ? '<div class="banner b-fault" role="alert"><div class="what">' + ICON.stop +
      "<span>FAULT WHILE ARMED: DISARM ADVISED</span></div>" +
      (fa.reason ? '<div class="reason">' + esc(fa.reason) + "</div>" : "") + "</div>" : "") + this.banners().map(function (b) {
      return '<div class="banner b-' + b.kind + '" role="status">' + esc(b.text) + "</div>";
    }).join("");
  };
  // GO view line 1: link health first (packet age, signal strength, Bluetooth).
  Viewer.prototype.padLinkHtml = function (nowMs) {
    const ln = this.linkState(nowMs);
    const e = this.env;
    return card(this.isGo() ? "1. Link" : "Link",
      row("Last packet", ln.age === null ? "none yet" : ageText(ln.age) + " ago" + (ln.stale ? ", stale" : ""), ln.age !== null && !ln.stale ? "ok" : "stop") +
      row("Signal", e && ln.age !== null ? e.rssiDbm + " dBm, " + (ln.weak ? "weak" : "good") : "unknown", e && ln.age !== null ? (ln.weak ? "warn" : "ok") : "") +
      row("Bluetooth", ln.bleUp ? "connected" : "not connected", ln.bleUp ? "ok" : "stop"));
  };
  // The GO view is what the Pad tab shows before arming (David, 2026-11-15).
  Viewer.prototype.isGo = function () {
    const ph = this.rocketState().state;
    return ph === null || ph === "boot" || ph === "safe";
  };
  Viewer.prototype.lastTapHtml = function () {
    const t = this.lastTap;
    if (!t) return "";
    const what = {
      confirm: t.label === "Unlock" ? "Tap Confirm unlock to send it to the rocket over Bluetooth." : "Tap Confirm arm to send it.",
      cancelled: "Cancelled, not sent.",
      sending: "Sending to the ground station.",
      sent: "Sent to the ground station. The rocket decides.",
      answered: t.answer || "The rocket answered.",
      not_sent: "Not sent: " + t.error + ".",
    }[t.status];
    return '<p class="note">Last tap: ' + esc(t.label) + ", " + esc(t.time) + ". " + esc(what) + "</p>";
  };
  // The keepalive line on the armed pad view: the page's own 20 s timer.
  Viewer.prototype.keepaliveText = function (nowMs) {
    const k = this.keepalive;
    const c = this.cmd;
    let last = "none sent yet";
    if (k.lastMs !== null && k.tap !== null) last = "last sent " + ageText(Math.max(0, nowMs - k.lastMs) / 1000) + " ago";
    if (k.error) last = "last one not sent: " + k.error;
    else if (c && this.ble === "connected" && this.cmdName(c.cmd) === "keepalive" && c.state === "echoed") {
      const name = this.Msg.enumName(this.Msg.fieldOf("lora_packet", "cmd_result"), c.result);
      last += name === "worked" ? ", worked" : ", " + (RESULT[name] || { text: "outcome " + c.result }).text;
    }
    return "every " + KEEPALIVE_MS / 1000 + " s while this page is open, " + last;
  };
  Viewer.prototype.gpsText = function () {
    const p = this.pkt;
    const fix = this.Msg.enumName(this.field("fix_type"), p.fix_type);
    const kind = fix === "fix_3d" ? "3D fix" : fix === "fix_2d" ? "2D fix" : "no fix";
    return kind + ", " + p.num_sv + " satellites";
  };
  // Values the packet sends when the health board has not published (proto/lora_packet.yaml): shown as no data.
  const NO_VBAT = 0;
  const NO_HEALTH = 0xff;
  const NO_GUIDE_AGE = 0xffff;
  Viewer.prototype.battText = function () {
    if (this.pkt.vbat_dv === NO_VBAT) return "no data";
    const low = Object.keys(this.bits("batt"));
    return (this.pkt.vbat_dv / 10).toFixed(1) + " V" + (low.length ? ", " + low.join(", ").replace(/_/g, " ") : "");
  };
  // The GPS height is a fix's, or the last fix's while fix_stale; otherwise the packet sends 0, which is no data.
  Viewer.prototype.gpsHeightText = function () {
    const p = this.pkt;
    const fix = this.Msg.enumName(this.field("fix_type"), p.fix_type);
    if (fix === "none" && !this.bits("flags").fix_stale) return "no data";
    return (p.h_msl_cm / 100).toFixed(0) + " m above sea level";
  };
  // The position row label: a stale position (flags fix_stale) is the last known one.
  Viewer.prototype.posLabel = function (fl) {
    if (fl.fix_stale) return "Last position (last known, stale)";
    return fl.gps_valid ? "Position" : "Last position (not current)";
  };
  Viewer.prototype.posText = function () {
    const p = this.pkt;
    if (p.lat_e7 === INT32_MIN || p.lon_e7 === INT32_MIN) return null;
    return (p.lat_e7 / 1e7).toFixed(6) + "," + (p.lon_e7 / 1e7).toFixed(6);
  };
  // The Arm button, then the confirm step before Arm: the first tap shows Confirm arm and
  // Cancel, and only Confirm arm sends. The button shows the rocket's own answer and is never
  // disabled by the page.
  Viewer.prototype.armHtml = function (p, fl) {
    if (this.confirmArm) {
      return '<div class="btns confirm"><button type="button" class="big arm" data-press="arm-confirm">Confirm arm</button>' +
        '<button type="button" class="big refuse" data-press="arm-cancel">Cancel</button></div>';
    }
    return '<button type="button" class="big' + (p && fl.ready_to_arm ? "" : " refuse") + '" data-press="arm">' +
      (!p ? "Arm (rocket not heard)" : fl.ready_to_arm ? "Arm" : "Arm (rocket would refuse)") + "</button>";
  };
  Viewer.prototype.padMainHtml = function (nowMs) {
    const st = this.rocketState();
    const p = this.pkt;
    const fl = this.bits("flags");
    const known = this.linkState(this.envAtMs);
    const old = p && (known.stale || !known.bleUp) ? '<p class="note">Link lost. The lines below are the last known.</p>' : "";
    if (this.isGo()) {
      const w = this.warnings();
      const none = '<div class="item none"><span class="name">' + (p ? "none" : "unknown, no packet yet") + "</span></div>";
      return old + card("2. Rocket",
        row("State", st.text) +
        row("Retrieval latch", p ? (fl.retrieval_latch ? "ON" : "off") : "unknown", fl.retrieval_latch ? "warn" : "") +
        row("Sim mode", p ? (fl.sim ? "ON" : "off") : "unknown", fl.sim ? "warn" : "")) +
        card("3. Hard stops", "", p ? w.hard.length : undefined) +
        (w.hard.map(function (h) {
          return '<div class="item stop">' + ICON.stop + '<span class="name">' + esc(h.name) + '</span><span class="tag">blocks arming</span></div>';
        }).join("") || none) +
        card("4. Warnings", "", p ? w.warn.length : undefined) +
        (w.warn.map(function (x) {
          if (x.acked) return '<div class="item acked">' + ICON.ok + '<span class="name">' + esc(x.name) + '</span><span class="tag">acked</span></div>';
          return '<div class="item warn">' + ICON.warn + '<span class="name">' + esc(x.name) + "</span>" +
            (x.known ? '<button type="button" class="ack" data-press="ack" data-arg="' + esc(x.key) + '">Ack</button>' : '<span class="tag">not acked</span>') + "</div>";
        }).join("") || none) +
        // The rocket's own answer: flags bit ready_to_arm, set when an Arm sent now would
        // work. The page shows it on the line and on the button and never works it out. The button is
        // not disabled by the page.
        (!p ? '<div class="ready unknown">' + ICON.clock + "<span>READY TO ARM: UNKNOWN</span></div>" :
          fl.ready_to_arm ? '<div class="ready yes">' + ICON.ok + "<span>READY TO ARM</span></div>" :
            '<div class="ready no">' + ICON.stop + "<span>NOT READY TO ARM</span></div>") +
        '<p class="note">' + (!p ? "No packet yet, so the rocket has not answered." :
          fl.ready_to_arm ? "The rocket reports an Arm sent now would work." : "The rocket reports an Arm sent now would be refused.") + "</p>" +
        this.armHtml(p, fl) + this.lastTapHtml();
    }
    if (st.state === "armed") {
      const pos = this.posText();
      const fa = this.faultArmed();
      const fault = !fa.on ? "" : card("Fault while armed", "") + (fa.acked ?
        '<div class="item acked">' + ICON.ok + '<span class="name">' + esc(fa.reason || "Disarm advised") + '</span><span class="tag">acked</span></div>' :
        '<div class="item stop">' + ICON.stop + '<span class="name">' + esc(fa.reason || "Disarm advised") + "</span>" +
        '<button type="button" class="ack" data-press="ack" data-arg="fault_armed">Ack</button></div>') +
        '<p class="note">Disarm advised. The rocket stays armed until it is told to disarm.</p>';
      return old + fault + card("Rocket",
        row("State", st.text) + row("Altitude", p.alt_agl_m.toFixed(0) + " m above ground") +
        row("GPS", this.gpsText(), fl.gps_valid ? "ok" : "warn") + row("Battery", this.battText(), p.vbat_dv === NO_VBAT ? "" : p.batt ? "warn" : "ok") +
        row(this.posLabel(fl), pos ? pos.replace(",", ", ") : "no fix seen yet", pos && fl.fix_stale ? "warn" : "")) +
        card("Radio", row("Rocket listens", p.next_rx_ds === 65535 ? "none scheduled" : (p.next_rx_ds / 10).toFixed(1) + " s after each packet") +
          row("Keepalive", this.keepaliveText(nowMs), this.keepalive.error ? "warn" : "")) +
        '<button type="button" class="big" data-press="disarm">Disarm</button>' + this.lastTapHtml();
    }
    return old + card("Rocket", row("State", st.text)) +
      '<p class="note">The rocket is off the pad. Altitude, position and retrieval are on the Flight tab.</p>' + this.lastTapHtml();
  };
  // The rocket's own estimate rows: nav's height above the pad, its vertical speed, the peak so far and nav's
  // health. They come from nav, not the GPS fix, so they stay while gps_valid is clear.
  Viewer.prototype.navRows = function (p) {
    const q = p.nav_quality;
    const used = NAV_SENSORS.filter(function (n, i) { return (p.nav_sensors >> i) & 1; });
    const none = q === 0;
    return row("Navigation", (NAV_QUALITY[q] || "quality " + q) + (none ? "" : ", from " + (used.join(", ") || "no sensor")),
      none ? "stop" : q === 1 ? "warn" : "ok") +
      row("Highest so far", p.peak_alt_m > 0 ? p.peak_alt_m.toFixed(0) + " m above ground" : "not launched");
  };
  // The latest event (launch, apogee, landing), from the event block. The age is the packet's own, as of the
  // moment the rocket built it. No row while the event is none.
  Viewer.prototype.eventRow = function (p) {
    const name = this.Msg.enumName(this.field("event"), p.event);
    if (name === "none") return "";
    return row("Last event", (EVENT[name] || "event " + p.event) + ", " + ageText(p.event_age_ds / 10) + " before this packet");
  };
  Viewer.prototype.flightHtml = function () {
    const p = this.pkt;
    if (!p) return card("Flight", row("Rocket", "no packet yet"));
    const st = this.rocketState();
    const fl = this.bits("flags");
    const pos = this.posText();
    const up = -p.vz_n_mps;
    const faults = Object.keys(this.bits("health"));
    const noHealth = p.health === NO_HEALTH;
    const step = RETRIEVAL_STEP[(p.flags >> 11) & 7] || "step " + ((p.flags >> 11) & 7);
    const cont = [1, 2, 3, 4].map(function (n) { return n + " " + CONT[(p.pyro_cont >> (2 * n - 2)) & 3]; }).join(", ");
    let pin = '<div class="row"><span class="k">Position</span><span class="v">no fix seen yet</span></div>';
    if (pos) {
      pin = row(this.posLabel(fl), pos.replace(",", ", "), fl.gps_valid ? "ok" : "warn") +
        '<div class="links"><a class="btn" href="geo:' + pos + "?q=" + encodeURIComponent(pos + " (HT-G4)") + '">Open in Maps</a>' +
        '<a class="btn" href="https://maps.google.com/?q=' + encodeURIComponent(pos) + '">Google Maps</a></div>';
    }
    return card("Flight",
      row("State", st.text) +
      row("Altitude", p.nav_quality === 0 ? "no estimate" : p.alt_agl_m.toFixed(0) + " m above ground") +
      row("Vertical speed", p.nav_quality === 0 ? "no estimate" : Math.abs(up).toFixed(1) + " m/s " + (up >= 0 ? "up" : "down")) +
      this.navRows(p) +
      this.eventRow(p) +
      row("Height (GPS)", this.gpsHeightText())) +
      card("Position", pin + row("GPS", this.gpsText(), fl.gps_valid ? "ok" : "warn")) +
      card("Retrieval",
        row("Retrieval latch", fl.retrieval_latch ? "ON" : "off") + row("Step", step) +
        row("Rocket Bluetooth", fl.ble_on ? "ON" : "off")) + this.findHtml(st, fl) + this.profileHtml(st) +
      card("Health",
        row("Sensor faults", noHealth ? "no data" : faults.length ? faults.join(", ").replace(/_/g, " ") : "none", noHealth ? "" : faults.length ? "stop" : "ok") +
        row("Battery", this.battText(), p.vbat_dv === NO_VBAT ? "" : p.batt ? "warn" : "ok") +
        row("Guide data", fl.guide_stale ? "stale, " + (p.guide_age_ds === NO_GUIDE_AGE ? "age unknown" : (p.guide_age_ds / 10).toFixed(1) + " s old") : "current", fl.guide_stale ? "warn" : "ok") +
        (fl.altimeter_only ? row("Mode", "altimeter only", "warn") : "") +
        (fl.warm_restart ? row("Restart", "restarted in flight", "warn") : "")) +
      card("Pyro",
        row("Fired", chList(p.pyro_fired)) + row("Continuity", cont) + row("Locked out", chList(p.pyro_locked)));
  };
  // Find: two commands, one button each, each with its own answer (lora.md, Find). Shown in retrieval,
  // where the rocket takes them. Beep stays on a rocket with no beeper; the rocket answers "no beeper".
  Viewer.prototype.findHtml = function (st, fl) {
    if (st.state !== "retrieval" && !fl.retrieval_latch) return "";
    return card("Find", "") +
      '<button type="button" class="big" data-press="find-ble">Turn on rocket Bluetooth</button>' +
      '<p class="note">Then connect to the Tracker from the Bench tab within a minute. Its Bluetooth goes off again when idle; tap again to restart it.</p>' +
      '<button type="button" class="big" data-press="find-beeper">Beep</button>' +
      this.unlockHtml() + this.lastTapHtml();
  };
  // The retrieval-profile change: in flight it applies at landing, in Retrieval at once (flight.md,
  // Commands). One button per profile, one command per tap; the rocket judges it.
  const PROFILE_STATES = { boost: true, descent: true, retrieval: true };
  Viewer.prototype.profileHtml = function (st) {
    if (!PROFILE_STATES[st.state]) return "";
    return card("Retrieval profile", "") +
      '<p class="note">' + (st.state === "retrieval" ? "Changes how the rocket beacons now." : "Changes how the rocket beacons after landing.") + "</p>" +
      PROFILES.map(function (x) {
        return '<button type="button" class="big" data-press="profile" data-arg="' + x.number + '">Use profile: ' + esc(x.label) + "</button>";
      }).join("") + (st.state === "retrieval" ? "" : this.lastTapHtml());
  };
  // Rocket found, unlock (#308). The first tap asks for a confirm. Confirm is the only tap that
  // returns an intent, and that intent is marked rocket-ble so the page does not leave it on LoRa.
  Viewer.prototype.unlockHtml = function () {
    if (this.confirmUnlock) {
      return '<div class="btns confirm"><button type="button" class="big" data-press="unlock-confirm">Confirm unlock</button>' +
        '<button type="button" class="big refuse" data-press="unlock-cancel">Cancel</button></div>';
    }
    return '<button type="button" class="big" data-press="unlock">Rocket found, unlock</button>';
  };
  Viewer.prototype.benchHtml = function () {
    const p = this.pkt;
    if (!p) return card("Sim", row("Rocket", "no packet yet"));
    const fl = this.bits("flags");
    return card("Sim", row("Sim mode", fl.sim ? "ON" : "off", fl.sim ? "warn" : "") + row("Locked out", chList(p.pyro_locked))) +
      '<div class="btns"><button type="button" data-press="sim-on">Sim on</button><button type="button" data-press="sim-off">Sim off</button></div>' +
      '<p class="note">The rocket takes sim on and off only at pad safe.</p>' + this.lastTapHtml();
  };
  Viewer.prototype.pktHtml = function () {
    const p = this.pkt;
    const Msg = this.Msg;
    if (!p) return row("Packet", "no packet");
    return this.wire.fields.map(function (f) {
      const v = p[f.name];
      let t;
      if (f.bits) {
        const names = Msg.bitNames(f, v);
        t = "0x" + Number(v).toString(16) + (names.length ? " [" + names.join(", ") + "]" : "");
      } else if (f.enum) t = String(Msg.enumName(f, v) || v);
      else t = (typeof v === "number" && !Number.isInteger(v) ? v.toFixed(2) : String(v)) + (f.unit && f.unit !== "1" ? " " + f.unit : "");
      return row(f.name, t);
    }).join("");
  };
  Viewer.prototype.linkHtml = function (nowMs) {
    const e = this.env;
    const ln = this.linkState(nowMs);
    if (!e) return row("Last packet", "none yet") + row("Bluetooth", ln.bleUp ? "connected" : "not connected");
    return row("Last packet", ln.age === null ? "none yet" : (this.fresh ? "NEW" : "repeat") + ", age " + ln.age.toFixed(1) + " s" + (ln.stale ? " STALE" : ""),
      ln.age !== null && !ln.stale ? "ok" : "stop") +
      row("RSSI", e.rssiDbm + " dBm") + row("SNR", e.snrDb.toFixed(2) + " dB", ln.weak ? "warn" : "") +
      row("Received", String(e.rxOk)) + row("RX errors (CRC or header)", String(e.rxErr), e.rxErr ? "warn" : "") +
      row("Rejected (format or version)", String(e.rxRejected), e.rxRejected ? "stop" : "") +
      row("Loss (sequence gaps)", this.loss.missed + " (" + this.loss.percent().toFixed(1) + " %)", this.loss.missed ? "warn" : "") +
      row("Bluetooth", ln.bleUp ? "connected" : "not connected", ln.bleUp ? "ok" : "stop");
  };
  // Every region of the page as HTML text. index.html writes a region only when its text changed.
  Viewer.prototype.regions = function (nowMs) {
    return {
      head: this.headHtml(nowMs),
      banners: this.bannersHtml(),
      padLink: this.padLinkHtml(nowMs),
      padMain: this.padMainHtml(nowMs),
      flight: this.flightHtml(),
      bench: this.benchHtml(),
      pkt: this.pktHtml(),
      link: this.linkHtml(nowMs),
      err: this.err ? '<div class="item stop">' + ICON.stop + '<span class="name">' + esc(this.err) + "</span></div>" : "",
    };
  };

  const GsEnvelope = { parse, encodeIntent, encodePhoneTime, encodePhoneLocation, PhoneFix, GsLink, LossCounter, RepeatFilter, Viewer,
    VIEWS, PROFILES, STALE_AFTER_S, TYPE_RAW_LORA, TYPE_COMMAND, TYPE_LAST, KEEPALIVE_MS, LOCATION_EVERY_MS, LOCATION_FRESH_MS };
  if (typeof module !== "undefined" && module.exports) module.exports = GsEnvelope;
  if (typeof globalThis !== "undefined") globalThis.GsEnvelope = GsEnvelope;
})();
