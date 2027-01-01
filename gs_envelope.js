/* The ground station side of the phone page (docs/design/web/WEB.md, gs/GS.md). The down envelopes:
 * type 6, the raw LoRa packet and its receive trailer (proto/gs_envelope.yaml), type 3, the command report
 * (proto/gs_command_report.yaml) and type 4, the last known packet (proto/gs_last_packet.yaml), all
 * through the generated codec. The up messages the page writes (the command request, the phone's time
 * and its location) go through it too. GsLink is the one connection to the ground station,
 * and Viewer turns the last envelope, packet and report into the text of each page region and the taps
 * into requests. The LoRa packet is decoded by proto/gen/htg4_msg.js (HTG4Msg.decodeWire); the viewer
 * reads fields by name through that codec's table.
 * Browser: globalThis.GsEnvelope; Node: module.exports. */
(function () {
  "use strict";
  const AGE_NONE = 0xffff;
  const CS_PER_S = 100;
  const DS_PER_S = 10;
  const NEXT_UNKNOWN = 0xffff;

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
  // The header every down layout starts with (magic, type, len): gs_envelope's head in the generated table.
  function headOf(Msg) {
    const h = Msg.TABLE.frame.find(function (f) { return f.name === "gs_envelope"; }).head;
    return { name: "gs_envelope head", size: h.size, fields: h.fields };
  }
  // A down layout's envelope type: the const of its type field.
  function typeOf(Msg, name) {
    const fields = name === "gs_envelope" ? headOf(Msg).fields : Msg.TABLE.wire.find(function (l) { return l.name === name; }).fields;
    return fields.find(function (f) { return f.name === "type"; }).const;
  }

  // One down notify or read. Msg is the generated codec. A type this page does not know is skipped.
  function parse(buf, Msg) {
    const dv = viewOf(buf);
    const head = headOf(Msg);
    if (dv.byteLength < head.size) return { err: "short envelope (" + dv.byteLength + " B)" };
    const h = Msg.decodeLayout(head, bytesOf(dv, 0, head.size));
    const magic = head.fields.find(function (f) { return f.name === "magic"; }).const;
    if (h.magic !== magic) return { err: "bad envelope magic 0x" + h.magic.toString(16) };
    if (head.size + h.len > dv.byteLength) return { err: "truncated envelope, len " + h.len };
    if (h.type === typeOf(Msg, "gs_command_report")) return parseCommand(Msg, dv);
    if (h.type === typeOf(Msg, "gs_last_packet")) return parseLast(Msg, dv);
    if (h.type === typeOf(Msg, "gs_build")) return parseBuild(Msg, dv);
    if (h.type !== typeOf(Msg, "gs_envelope")) return { err: "envelope type " + h.type + " not handled", skip: true };
    let m;
    try {
      m = Msg.decodeWire("gs_envelope", bytesOf(dv, 0, head.size + h.len));
    } catch (e) {
      return { err: "gs_envelope: " + String(e.message || e) };
    }
    return {
      packet: m.pkt,
      rssiDbm: m.rssi_dbm,
      snrDb: m.snr_qdb / 4,
      ageS: m.age_ds === AGE_NONE ? null : m.age_ds / DS_PER_S,
      rxOk: m.rx_ok,
      rxErr: m.rx_err, // CRC + LoRa header errors (one count)
      rxRejected: m.rx_rejected,
      rxOther: m.rx_other,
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
      cmdNumber: m.cmd_number,
      code: m.code,
      result: m.result,
      tap: m.tap,
      refused: Msg.enumName(refused, m.refused) || "reason " + m.refused,
      refusedTap: m.refused_tap,
      ageS: m.age_cs / CS_PER_S,
    } };
  }

  // Type 5: the ground station's firmware version, build ID and protocol fingerprint, sent once when this page
  // subscribes (proto/gs_build.yaml). One this page can't read is a ground station on another protocol: foreign.
  function parseBuild(Msg, dv) {
    const d = decodePrefix(Msg, "gs_build", dv);
    const FL = globalThis.FlightLog || require("./flight_log.js");
    if (d.err) return { err: "ground station on another protocol (" + d.err + ")", foreign: FL.foreignText(Msg, "gs_build", dv) };
    const m = d.msg;
    return { build: { version: m.fw_major + "." + m.fw_minor + "." + m.fw_patch, id: FL.buildIdText(m.build_id) } };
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
  // field this message leaves at 0). The constant magic comes from the format file.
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
    const cmd = Msg.enumOf(Msg.fieldOf("lora_uplink", "cmd"))[intent.cmd];
    if (cmd === undefined) throw new Error("no uplink command " + intent.cmd);
    // The ground station sends only the commands proto says LoRa takes (lora_uplink_cmd, proto/lora_uplink.yaml).
    if (Msg.enumAttr("lora_uplink_cmd", "on_lora", cmd) !== "takes") throw new Error("LoRa does not take " + intent.cmd);
    return encodeUp(Msg, "gs_command_request", { cmd: cmd, code: intent.code || 0, tap: intent.tap & 0xff });
  }

  // Forget all but this one, for the ground station's up characteristic (proto/gs_forget_others.yaml).
  function encodeForgetOthers(Msg) {
    return encodeUp(Msg, "gs_forget_others", {});
  }
  function forgetOthersText() {
    return "Forget every other phone paired with the ground station? This phone stays paired; the others need the PIN again. " +
      "The Tracker's phones are not changed.";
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

  // While connected, the page sends each new browser fix once, and the latest one again on each connect (WEB.md,
  // Location), so the time since the ground station heard it is about the fix's age.
  function PhoneFix() {
    this.coords = null; // the browser's latest fix
    this.sent = false;
  }
  PhoneFix.prototype.update = function (position) {
    this.coords = position.coords;
    this.sent = false;
  };
  // True when a location should be written now.
  PhoneFix.prototype.due = function () {
    return !!this.coords && !this.sent;
  };
  PhoneFix.prototype.take = function () {
    this.sent = true;
    return this.coords;
  };
  PhoneFix.prototype.reset = function () { this.sent = false; };

  // The one connection to the ground station (WEB.md, Outputs): the down notifications, the up writes
  // one at a time, the phone's time on each connect and each new location once while connected.
  // uuids: { svc, down, up }. hooks: onEnvelope(env), onState(text, ble), now().
  function GsLink(Msg, uuids, hooks) {
    this.Msg = Msg;
    this.uuids = uuids;
    this.hooks = hooks;
    this.dev = null;
    this.up = null;
    this.listened = new WeakSet(); // the devices and characteristics open has put its listener on
    this.writing = Promise.resolve();
    this.fix = new PhoneFix();
    // Set when the ground station states another protocol (docs/design/messages.md, The protocol): from then on, on
    // this connection, the page reads nothing more from it and sends it nothing.
    this.foreign = "";
  }
  // One down message: parsed and handed on, unless the link has latched on another protocol.
  GsLink.prototype.down = function (value) {
    if (this.foreign) return;
    const env = parse(value, this.Msg);
    if (env.foreign) this.foreign = env.err;
    this.hooks.onEnvelope(env);
  };
  GsLink.prototype.connected = function () {
    return !!this.up && !!this.dev && !!this.dev.gatt && this.dev.gatt.connected;
  };
  // Connect: always Chrome's device list (WEB.md, Connecting). Same pick as the control page's Connect.
  GsLink.prototype.connect = async function (bluetooth) {
    return this.open(await bluetooth.requestDevice({
      filters: [{ name: "XIAO-GS" }, { services: [this.uuids.svc] }],
      optionalServices: [this.uuids.svc],
    }));
  };
  GsLink.prototype.open = async function (dev) {
    const self = this;
    const h = this.hooks;
    h.onState("connecting " + (dev.name || ""), "connecting");
    const server = await dev.gatt.connect();
    this.foreign = "";
    const svc = await server.getPrimaryService(this.uuids.svc);
    const down = await svc.getCharacteristic(this.uuids.down);
    let up = null;
    try {
      up = await svc.getCharacteristic(this.uuids.up);
    } catch (e) {
      up = null; // a ground station with no up characteristic: every tap reports not sent
    }
    await down.startNotifications();
    // A device, and its characteristics, can outlive an open, so each gets its listener once: two would handle each
    // notify twice.
    const listen = function (on, type, fn) {
      if (self.listened.has(on)) return;
      self.listened.add(on);
      on.addEventListener(type, fn);
    };
    listen(down, "characteristicvaluechanged", function (ev) {
      if (ev.target.value) self.down(ev.target.value);
    });
    listen(dev, "gattserverdisconnected", function () {
      self.up = null;
      self.fix.reset();
      h.onState("disconnected", "disconnected");
    });
    this.dev = dev;
    this.up = up;
    h.onState("subscribed", "connected");
    // The phone's clock time first on each connect, so the ground station can stamp arrivals (GS.md, Inputs).
    if (up) {
      const err = await this.write(encodePhoneTime(this.Msg, h.now()));
      if (err) h.onState("phone time not sent: " + err);
    }
    try {
      this.down(await down.readValue());
    } catch (e) { /* the notify path is enough */ }
  };
  // Disconnect: releases the link on purpose, so the ground station advertises again, and the drop reports it. With no
  // link up (the page listening for it, or waiting to try again) the link is idle at once.
  GsLink.prototype.disconnect = function () {
    if (this.connected()) this.dev.gatt.disconnect();
    else this.hooks.onState("", "idle");
  };
  // One up write, after any write before it. Resolves "" when the ground station took it, else the reason.
  GsLink.prototype.write = function (bytes) {
    const ch = this.up;
    if (this.foreign) return Promise.resolve(this.foreign);
    if (!ch || !this.connected()) return Promise.resolve("phone not connected to the ground station");
    const done = this.writing.then(function () {
      return ch.writeValueWithResponse ? ch.writeValueWithResponse(bytes) : ch.writeValue(bytes);
    }).then(function () { return ""; }, function (e) { return String(e.message || e); });
    this.writing = done;
    return done;
  };
  // Forget all but this one (proto/gs_forget_others.yaml, #762): the ground station clears its own bonds but
  // this phone's. Nothing goes over LoRa. Resolves "" when the ground station took it, else the reason.
  GsLink.prototype.forgetOthers = function () {
    return this.write(encodeForgetOthers(this.Msg));
  };
  // One command request. The relay holds it, signs it and retries it; the page does not resend.
  GsLink.prototype.request = function (intent) {
    return this.write(encodeIntent(this.Msg, intent));
  };
  // The location, when one is due (PhoneFix). Null when nothing was written.
  GsLink.prototype.tick = function (nowMs) {
    if (!this.connected() || !this.fix.due()) return null;
    return this.write(encodePhoneLocation(this.Msg, this.fix.take()));
  };
  // Downlink loss from seq gaps (WEB.md, Links section). The Tracker keeps seq across wakes and restarts and starts it
  // at 0 only with a new log (#1459), so any forward gap is loss, and a backward jump is a new log or
  // a restart and starts a new count. A wrap at 16 bits is a backward jump too: it comes after days of sending, and
  // only packets lost right across it go uncounted. Counts each new seq once.
  function LossCounter() {
    this.last = null;
    this.got = 0;
    this.missed = 0;
  }
  LossCounter.prototype.add = function (seq) {
    if (this.last === seq) return;
    if (this.last !== null && seq > this.last) this.missed += seq - this.last - 1;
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
  // The page is a viewer and a sender. It keeps the last tap, the Arm confirm step and its keepalive timer, and
  // decides nothing: every line below is a field of the last packet, envelope or command report put into words. A
  // tap becomes one intent; the relay holds, signs and retries it, and the rocket decides.
  // The ground station sends its command report about once a second (GS.md, Outputs), so a link that brings
  // nothing for this long is not answering (WEB.md, The links).
  const GS_QUIET_MS = 3000;
  // The link is weak below this SNR (WEB.md, What David sees and taps): within 5 dB of SF10's demodulation limit.
  const WEAK_SNR_DB = -10;
  const INT32_MIN = -2147483648;
  // Display names for the health items (proto/health.yaml, enum health_item). Each item's level and its
  // class in each mission list (show, ack or block) come from the generated codec's table, not from here.
  const ITEM = {
    gps_not_reported: "GPS not reported",
    gps_poor_fix: "GPS poor",
    gps_no_3d_fix: "GPS no 3D",
    gps_receiver_faulted: "GPS fault",
    baro_not_reported: "Baro not reported",
    baro_stale: "Baro reading stale",
    baro_faulted: "Baro fault",
    baro_never_sampled: "Baro never sampled",
    accel_not_reported: "Accel not reported",
    accel_stale: "Accel reading stale",
    accel_int1_lost: "Accel interrupt lost: reading slow",
    accel_faulted: "Accel fault",
    accel_never_sampled: "Accel never sampled",
    logger_not_reported: "Log not reported",
    logger_room_short: "Log space short",
    logger_erasing: "Erasing a deleted log",
    logger_no_log_open: "No log open",
    logger_flash_faulted: "Flash fault",
    logger_psram_missing: "No PSRAM: not logging",
    lora_not_reported: "LoRa not reported",
    lora_radio_faulted: "LoRa fault",
    lora_send_failing: "LoRa sends were failing until this packet",
    pack_not_reported: "Battery not reported",
    pack_below_warning: "Battery low (warning)",
    pack_low: "Battery too low to fly",
    supervisor_not_reported: "Supervisor not reported",
    supervisor_board_time_lower_bound: "Board time is a lower bound after a reset",
    supervisor_task_missed: "A task stopped checking in",
    supervisor_critical_down: "Critical task down, resets stopped",
    link_not_reported: "Guide link not reported",
    link_guide_degraded: "Guide degraded",
    link_guide_faulted: "Guide faulted",
    link_down: "Guide link down",
    flight_not_reported: "Flight not reported",
    flight_power_off: "Power off before the next flight",
    flight_fault_armed_link_lost: "Fault while armed: link lost 60 s",
    flight_fault_armed_xiao_restarted: "Fault while armed: XIAO restarted",
    ble_not_reported: "Bluetooth not reported",
    ble_off: "Bluetooth off",
    ble_advertising: "Bluetooth advertising",
    ble_connected: "Bluetooth connected",
    fake_not_reported: "Faked parts not reported",
    fake_accel: "Accel faked",
    fake_power: "Battery faked",
    fake_rtc: "Clock chip faked",
    fake_baro: "Barometer faked",
    fake_flash: "Log flash faked",
  };
  // Flight's own items before launch, one per reason, each with its own ack. The page shows the reason text.
  // A restart while armed is a notice. Link lost keeps its warning.
  const RESTART_NOTICE = "RESTARTED WHILE ARMED";
  const LINK_LOST_BANNER = "LINK LOST WHILE ARMED";
  const FAULT_REASON = {
    flight_fault_armed_link_lost: "Link lost 60 s",
    flight_fault_armed_xiao_restarted: "XIAO restarted",
  };
  function isRestartItem(key) {
    return key === "flight_fault_armed_xiao_restarted";
  }
  // The battery's own items: the voltage row says which one is active.
  const PACK = { pack_below_warning: { text: "below warning level", icon: "warn" }, pack_low: { text: "too low", icon: "stop" } };
  // Fault while armed is shown only before launch (GO-NOGO); the rocket clears it at launch detection.
  const BEFORE_LAUNCH = { boot: true, safe: true, armed: true };
  // A launch while safe flies these states with the armed flag clear, and pyro stays locked out for
  // that whole flight. The page says so beside the state.
  const IN_FLIGHT = { boost: true, descent: true };
  // The one state list (proto/states.yaml), packet v6. A code not here is shown as unknown.
  const STATE = {
    boot: { word: "STARTING", sub: "booting", tone: "idle", text: "starting up" },
    safe: { word: "SAFE", sub: "on pad, not armed", tone: "safe", text: "pad safe" },
    armed: { word: "ARMED", sub: "on pad", tone: "armed", text: "armed on pad" },
    boost: { word: "BOOST", sub: "in flight", tone: "flight", text: "boost" },
    descent: { word: "DESCENT", sub: "in flight", tone: "flight", text: "descent" },
    retrieval: { word: "RETRIEVAL", sub: "landed, waiting to be found", tone: "landed", text: "retrieval" },
  };
  // Display wording for the event codes (the generated event_code enum). A code this page does not know
  // is shown by its number; none shows no row.
  const EVENT = { launch: "Launch", apogee: "Apogee", landing: "Landing", burnout: "Burnout" };
  // Nav's summary (nav_quality) and the inputs its filter uses (nav_sensors bits), issue #507.
  const NAV_QUALITY = { none: "no estimate", poor: "reduced accuracy", good: "good" };
  const NAV_SENSORS = { baro: "barometer", gps: "GPS", accel: "accelerometer" };
  // The armed keepalive is the page's timer: provisional 20 s. It runs
  // only while the rocket is armed on the pad and the page is in the foreground (PG-3).
  const KEEPALIVE_MS = 20000;
  // Display wording for the command in flight and its outcome (lora_uplink cmd names).
  const CMD = {
    arm: { label: "Arm", doing: "arming" },
    keepalive: { label: "Keepalive", doing: "keeping the link alive" },
    disarm: { label: "Disarm", doing: "disarming" },
    ack_warning: { label: "Ack", doing: "acking" },
    find_ble: { label: "Turn on rocket Bluetooth", doing: "turning rocket Bluetooth on" },
    find_beeper: { label: "Beep", doing: "asking for the beeper" },
    unlock: { label: "Unlock", doing: "unlocking" },
    retrieval_profile: { label: "Retrieval profile", doing: "changing the retrieval profile" },
  };
  // Each cmd_result put into words, with the next step for a refusal (a refusal's reason and
  // next step stay until a new command or a state change). The rocket decides; the page only reads it.
  // worked_not_logged took effect through the RTC-memory copy while the log couldn't take its record (tracker/
  // storage.md, Restart): it shows as worked, with what it means.
  const RESULT = {
    worked: { text: "worked" },
    worked_not_logged: { text: "done, not logged", worked: true, next: "It took effect, but the log is full, so the flight log doesn't show it." },
    wrong_phase: { text: "refused, wrong state", next: "The rocket does not take this command in its current state." },
    replay: { text: "refused, old command number", next: "Tap again. The ground station signs the rocket's next number." },
    bad_signature: { text: "refused, bad signature", next: "The ground station and the rocket must be built with the same key file." },
    nogo: { text: "refused, a hard stop is active", next: "Clear the hard stop, then tap again." },
    warn_not_acked: { text: "refused, a warning is not acked", next: "Ack each warning, then tap again." },
    busy: { text: "refused, rocket busy", next: "Tap again shortly." },
    not_applied: { text: "not applied", next: "Tap again." },
    wrong_path: { text: "refused, not valid on this path", next: "Unlock over Bluetooth or USB, not LoRa." },
    no_beeper: { text: "refused, no beeper on this rocket", next: "Use Turn on rocket Bluetooth instead." },
    unknown_option: { text: "refused, this Tracker doesn't know that option", next: "Update the Tracker to the ground station's version, then tap again." },
  };
  // No log open: a log opens only at a power-up, and only with room for it (storage.md, The log), so a full Tracker
  // needs a delete, and then a power-cycle into Safe.
  // Said on the hard stop, so it isn't a surprise at the pad.
  const NO_LOG_WHY = "A log opens only at a power-up, with room for it: if the Tracker is full, delete its oldest log " +
    "from the Tracker screen; then power the Tracker off and on in Safe, then Arm.";
  const ICON = {
    ok: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    warn: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3L22.5 21h-21z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M12 10v5M12 17.6v.4" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/></svg>',
    stop: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 2.5h8l5.5 5.5v8L16 21.5H8L2.5 16V8z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/><path d="M8 8l8 8M16 8l-8 8" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/></svg>',
    info: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M12 11v6M12 7.2v.4" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"/></svg>',
    clock: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="none" stroke="currentColor" stroke-width="2.6"/><path d="M12 6.5V12l4 2.5" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  function esc(t) {
    return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
  }
  // A countdown or a lateness as m:ss (h:mm:ss past an hour).
  function clockText(s) {
    const t = Math.max(0, Math.round(s));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
    const mm = h ? String(m).padStart(2, "0") : String(m);
    return (h ? h + ":" : "") + mm + ":" + String(sec).padStart(2, "0");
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
  // A part that folds: its title opens and closes it. Every part starts closed. Which are open is the page's own
  // state (Viewer.folds, set by a tap), so a redraw keeps each as he left it. opt.bare leaves the body as it is
  // (hard-stop and warning items); otherwise the body sits in a card. opt.count is the number on the title.
  Viewer.prototype.fold = function (key, title, body, opt) {
    const open = this.folds[key] === true;
    const tone = opt && opt.count ? " " + opt.tone : "";
    const count = opt && opt.count !== undefined ? ' <span class="count' + tone + '">' + opt.count + "</span>" : "";
    const inner = opt && opt.bare ? body : '<div class="card">' + body + "</div>";
    return '<details class="rf" data-fold="' + key + '"' + (open ? " open" : "") + "><summary><h2>" + esc(title) + count + "</h2></summary>" +
      '<div class="in">' + inner + "</div></details>";
  };
  // A tap on a fold's title: open or close it.
  Viewer.prototype.toggleFold = function (key) {
    this.folds[key] = this.folds[key] !== true;
  };
  function armedNotice(items, title, icon, cls, note) {
    if (!items.length) return "";
    return card(title, "") + items.map(function (x) {
      return x.acked ?
        '<div class="item acked">' + ICON.ok + '<span class="name">' + esc(x.reason) + '</span><span class="tag">acked</span></div>' :
        '<div class="item ' + cls + '">' + icon + '<span class="name">' + esc(x.reason) + "</span>" +
        '<button type="button" class="ack" data-press="ack" data-arg="' + esc(x.key) + '">Ack</button></div>';
    }).join("") + '<p class="note">' + note + "</p>";
  }
  // A pyro channel set as words, in channel order: bit n-1 is channel n (f is the field, set its bit names).
  function chList(f, set) {
    const on = Object.keys(set).map(function (b) { return f.bits[b] + 1; }).sort(function (x, y) { return x - y; });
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
    this.lastTap = null; // { label, time, tap, status: confirm | cancelled | sending | sent | not_sent, error }
    this.confirmArm = false; // the confirm step before Arm
    this.confirmUnlock = false; // the confirm step before the rocket-found unlock (#308)
    this.keepalive = { lastMs: null, tap: null, error: "" };
    this.cmd = null; // last type 3 command report
    this.cmdAtMs = 0;
    this.outcome = { key: "", state: null }; // rocket state when an outcome was first shown
    this.ble = "idle"; // idle | listening | connecting | connected | disconnected | not_heard | cant (GsLink and the page)
    this.bleText = ""; // the last connect failure in words, shown on the link line
    this.whyOpen = false; // the link line's longer text is shown whole (a tap on it), not cut to one line
    this.retrying = false; // auto-reconnect is under way, so the line offers Disconnect
    this.folds = {}; // the Ground station section's parts he opened or closed (fold), by key
    this.bleAtMs = 0; // when ble last changed
    this.heardMs = 0; // when the ground station last sent anything
    this.heard = false; // it has sent something on this connection
    this.foreign = ""; // why, once it stated another protocol on this connection
    this.env = null; // last good envelope
    this.envAtMs = 0;
    this.fresh = false;
    this.pkt = null; // last decoded packet
    this.gsBuild = null; // the ground station's type 5 build: { version, id }; null until one is heard
    this.pageStamp = "dev"; // the commit this page was mirrored from, or "dev" (tools/web-stamp.py); the page sets it
    this.saved = null; // the published page this phone holds for no signal, {build, protocol}, {} with none, null until
    // page.js (checkSaved) has looked
    this.last = null; // last type 4 report, the ground station's saved packet with its stamps
    this.restored = false; // pkt is the ground station's packet from before its restart
    this.tracker = false; // the page's own link to the Tracker is up (Bluetooth or the cable)
    this.trkForeign = ""; // why the Tracker can't be used from this page (setTracker)
    this.cable = false; // that link is the USB cable
    this.trkStatus = null; // the Tracker's status over the cable, used when there is no ground station packet
    this.profile = null; // the flight profile's Pad lines from the Tracker's read (flight_profile.js), null when not read
    this.room = null; // the Arm check's short in words from the Tracker's status, "" with room, null with no Tracker
    this.presets = []; // the retrieval presets by number and name (setPresets), none before a read
    this.err = "";
    this.bondNote = null; // the last Forget other phones answer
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
  // A tap on a page button. Returns the intent to write ({ cmd, code, tap } for the ground station,
  // { tracker: "unlock", tap } for the Tracker), or null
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
      const prof = this.presets.find(function (x) { return String(x.number) === String(arg); });
      if (!prof) return null;
      tap.label = "Retrieval profile " + prof.label;
      intent = { cmd: "retrieval_profile", code: prof.number };
    } else if (name === "unlock") {
      this.confirmUnlock = true;
      tap.label = "Unlock";
      tap.status = "confirm";
    } else if (name === "unlock-cancel") {
      tap.label = "Unlock";
      tap.status = "cancelled";
    } else if (name === "unlock-confirm") {
      tap.label = "Confirm unlock";
      // The unlock goes only to the Tracker, over the page's own Bluetooth link; the ground station has
      // no part in it (channels.md, Unlock). flight judges it.
      if (!this.tracker) {
        tap.status = "not_sent";
        tap.error = this.trkForeign ? "wrong page for the Tracker. " + this.trkForeign.replace(/\.$/, "") : "connect the Tracker first";
      } else {
        intent = { tracker: "unlock" };
      }
    } else if (name === "ack") {
      // One ack_warning per tap. The code is the item byte (proto/health.yaml). An item whose class in the
      // list the packet's flags pick is not ack, or one the table does not name, takes no ack: nothing is sent.
      tap.label = "Ack " + (ITEM[arg] || arg);
      const code = this.Msg.TABLE.enums.health_item.values[arg];
      if (code === undefined || this.itemClass(code) !== "ack") {
        tap.status = "not_sent";
        tap.error = "this item takes no ack";
      } else {
        intent = { cmd: "ack_warning", code: code };
      }
    } else {
      return null;
    }
    // A command for the ground station goes only if proto says LoRa takes it (lora_uplink_cmd).
    if (intent && intent.cmd && !this.viaLora(intent.cmd)) {
      tap.status = "not_sent";
      tap.error = "LoRa does not take this command";
      intent = null;
    }
    this.lastTap = tap;
    if (intent) intent.tap = tapByte;
    return intent;
  };
  Viewer.prototype.viaLora = function (name) {
    const code = this.Msg.enumOf(this.Msg.fieldOf("lora_uplink", "cmd"))[name];
    return code !== undefined && this.Msg.enumAttr("lora_uplink_cmd", "on_lora", code) === "takes";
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
  // The ground station link's own state, from GsLink and the page; text is a failure in words, or "".
  Viewer.prototype.setBle = function (s, nowMs, text) {
    if (s !== this.ble) {
      this.heard = false;
      this.foreign = "";
    }
    this.ble = s;
    this.bleAtMs = nowMs || 0;
    this.bleText = text || "";
  };
  // What the page can confirm about the ground station link (WEB.md, The links): cant, idle, listening, connecting, answering,
  // foreign (on another protocol), quiet (connected, nothing for GS_QUIET_MS), not_heard. Answering needs something
  // heard on this connection.
  Viewer.prototype.gsLink = function (nowMs) {
    if (this.ble !== "connected") return this.ble === "disconnected" ? "idle" : this.ble;
    if (this.foreign) return "foreign";
    if (nowMs - (this.heard ? this.heardMs : this.bleAtMs) <= GS_QUIET_MS) return this.heard ? "answering" : "connecting";
    return "quiet";
  };
  const LINK_WORDS = {
    cant: "no Bluetooth here",
    idle: "not connected",
    listening: "listening",
    connecting: "connecting",
    answering: "answering",
    foreign: "wrong page", // short: the line is cut beside its button
    not_heard: "not heard",
  };
  // Why, when the short word does not say it all. It shares the line, cut until a tap shows it whole (whyOpen).
  const LINK_WHY = {
    cant: "This browser has no Web Bluetooth: use Chrome over HTTPS.",
    quiet: "Out of range, or no PIN prompt? Pair it in this device's Bluetooth settings first, with the PIN, then Connect.",
    not_heard: "Out of range or off. Tap Connect to pick it.",
  };
  // The ground station's link as a row of the link cards.
  Viewer.prototype.gsRow = function (nowMs) {
    const s = this.gsLink(nowMs);
    return row("Ground station", LINK_WORDS[s] || "not answering", s === "answering" ? "ok" : "stop");
  };
  // The ground station's line at the top of every screen: one line, its state in words, and one button (WEB.md, The links).
  // Connect when the link is idle; Disconnect while it is connected or the page is retrying. Longer text is cut with an
  // ellipsis; a tap shows it whole without growing the pinned area.
  Viewer.prototype.gsLineHtml = function (nowMs) {
    const s = this.gsLink(nowMs);
    const word = s === "quiet" ? "no answer " + ageText((nowMs - (this.heard ? this.heardMs : this.bleAtMs)) / 1000) : LINK_WORDS[s];
    const why = [s === "foreign" ? this.foreign : LINK_WHY[s], s === "answering" ? "" : this.bleText].filter(Boolean).join(" ");
    const shown = word + (why ? ". " + why : "");
    const held = this.retrying || s === "listening" || s === "connecting" || s === "answering" || s === "foreign" || s === "quiet";
    const tap = s === "cant" ? "" : held
      ? '<button type="button" data-link="gs-off">Disconnect</button>'
      : '<button type="button" data-link="gs">Connect</button>';
    return '<div class="lk lk-' + s + (this.whyOpen ? " open" : "") + '"><div class="lkrow"><span class="lktext" data-why="gs"><b>Ground station:</b><span class="lkcut">' +
      " " + esc(shown) + "</span></span>" + tap + "</div>" +
      (this.whyOpen ? '<p class="why open" data-why="gs">' + esc(shown) + "</p>" : "") + "</div>";
  };
  // foreign: why, when the Tracker is on another protocol (log_download.js), else "".
  Viewer.prototype.setTracker = function (up, foreign) {
    this.tracker = !!up;
    this.trkForeign = foreign || "";
  };
  // Over the cable with no ground station packet, the Rocket view uses the Tracker's status (channels.md, With a cable instead).
  Viewer.prototype.setCable = function (session) {
    this.cable = !!(session && session.up && session.overCable);
    this.trkStatus = this.cable && session.status && !session.status.err ? session.status : null;
  };
  // The Arm check's short in words from the Tracker's status ("short by 1.2 MiB: delete Log 4 (oldest)"), "" with room,
  // or null with no Tracker connected (log_download.js roomShort). The packet carries only the item, so the GO view
  // names what to delete from here (WEB.md, Rocket; storage.md, Room and the Arm check).
  Viewer.prototype.setRoom = function (text) { this.room = text === undefined ? null : text; };
  // The flight profile's Pad lines, {profile, guide}, read from the Tracker while it is connected (WEB.md, Rocket).
  Viewer.prototype.setProfile = function (lines) { this.profile = lines || null; };
  // The retrieval presets by number and name, from the flight profile the page read from the Tracker on the
  // pad, or the one it last saved there (flight_profile.js presetList; #328). The ground station link carries
  // no names, so the preset buttons wait for them.
  Viewer.prototype.setPresets = function (list) { this.presets = list || []; };
  // The GO view's flight-profile rows: the packet does not carry the profile, so they come from the Tracker.
  Viewer.prototype.profileRows = function () {
    const f = this.profile;
    if (!f) return row("Flight profile", "Tracker not connected: profile not read");
    return row("Flight profile", f.profile) + (f.guide ? row("Guide", f.guide) : "");
  };
  Viewer.prototype.onEnvelope = function (env, nowMs) {
    this.err = "";
    this.heardMs = nowMs;
    this.heard = true;
    if (env.last) {
      this.onLast(env.last);
      return;
    }
    if (env.build) {
      this.gsBuild = env.build;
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
      if (env.foreign) this.foreign = env.foreign;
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
    if (name === "ack_warning") {
      const item = this.Msg.enumName(this.field("health_items"), c.code);
      return { label: "Ack " + (ITEM[item] || "item 0x" + c.code.toString(16).padStart(2, "0")), doing: "acking" };
    }
    if (name === "retrieval_profile") {
      const prof = this.presets.find(function (x) { return x.number === c.code; });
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
      const nc = this.nextContact(nowMs);
      const wait = !nc ? "waiting for the rocket" : nc.missed ? "waiting, the rocket's beacon is late"
        : "waiting for next contact in " + clockText(nc.inS);
      return { kind: "holding", doing: lbl.doing, text: lbl.label + ": sent to the ground station, " + wait + ", " + ageText(age) };
    }
    if (this.outcome.state !== this.rocketState().state) return null;
    if (c.state === "no_reply") {
      return { kind: "no_reply", text: lbl.label + ": no reply from the rocket", next: "Check the link, then tap again." };
    }
    if (c.state !== "echoed") return { kind: "no_reply", text: lbl.label + ": relay " + c.state };
    const name = this.Msg.enumName(this.Msg.fieldOf("lora_packet", "cmd_result"), c.result);
    const r = RESULT[name] || { text: "outcome " + c.result + " (not known to this page)" };
    return { kind: name === "worked" || r.worked ? "worked" : "refused", text: lbl.label + " " + r.text, next: r.next || "" };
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
  // The next contact the last packet announced (next_tx_ds; lora.md, Listen window; #327): due in inS, or
  // missed once the age passes it plus the slack from proto/lora_packet.yaml (lateS past its time). Null with no
  // packet, an unknown next packet, or a packet saved from before a ground station restart.
  Viewer.prototype.nextContact = function (nowMs) {
    const age = this.ageS(nowMs);
    if (!this.pkt || this.restored || age === null || this.pkt.next_tx_ds === NEXT_UNKNOWN) return null;
    const k = this.Msg.TABLE.constants.lora_packet;
    const nextS = this.pkt.next_tx_ds / DS_PER_S;
    const graceS = nextS * k.next_tx_slack_pct.value / 100 + k.next_tx_slack_ds.value / DS_PER_S;
    return { inS: nextS - age, missed: age > nextS + graceS, lateS: age - nextS };
  };
  Viewer.prototype.linkState = function (nowMs) {
    const age = this.ageS(nowMs);
    const bleUp = this.ble === "connected";
    const nc = this.nextContact(nowMs);
    // The announced next packet sets when the link is lost: a missed beacon. With none announced, nothing is due, so
    // age alone never makes it lost (GS.md, Outputs).
    const stale = age === null || (!!nc && nc.missed);
    const weak = !!this.env && this.env.snrDb < WEAK_SNR_DB;
    const level = !bleUp || stale || this.unread || this.restored ? "lost" : weak ? "weak" : "healthy";
    let packet = age === null ? "no packet yet" : (level === "lost" ? "last packet " : "packet ") + ageText(age) + " ago";
    if (this.restored) packet = "no packet since the ground station restarted";
    const unannounced = !!this.pkt && !this.restored && age !== null && this.pkt.next_tx_ds === NEXT_UNKNOWN;
    const next = this.unread ? "" : unannounced ? " · next not announced" : !nc ? "" : nc.missed ? " · beacon missed, due " + clockText(nc.lateS) + " ago"
      : " · next contact in " + clockText(nc.inS);
    const text = "Link " + level + (bleUp ? "" : " · phone not connected") +
      (this.unread ? " · packet not readable, see Link" : "") + " · " + packet + next;
    return { age: age, stale: stale || this.unread || this.restored, weak: weak, bleUp: bleUp, level: level, text: text, next: nc };
  };
  // Rocket state as best known. armedText is the GO view wording.
  Viewer.prototype.rocketState = function () {
    if (!this.pkt) {
      if (this.cable && this.trkStatus) {
        const name = this.Msg.enumName(this.Msg.fieldOf("trk_ble_status", "state"), this.trkStatus.state);
        const ph = STATE[name] || { word: "STATE " + this.trkStatus.state, sub: "unknown to this page", tone: "idle", text: "state " + this.trkStatus.state };
        return { word: ph.word, sub: ph.sub, tone: ph.tone, text: ph.text, state: name };
      }
      return { word: "NO DATA", sub: "no packet yet", tone: "idle", text: "unknown", state: null };
    }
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
  // The mission list the rocket applies (flags bit guide_installed), and an item's class in it, from the
  // generated codec's table. An item the table does not name reads as its default: faulted, block.
  Viewer.prototype.itemList = function () { return this.bits("flags").guide_installed ? "guide" : "no_guide"; };
  Viewer.prototype.itemClass = function (code) { return this.Msg.enumAttr("health_item", this.itemList(), code); };
  // The health items in the packet, most severe first, as the health board sent them. noData: the board
  // has not published (more set with every item 0), never "all clear". more: the board lists more than fit.
  Viewer.prototype.healthItems = function () {
    const out = { items: [], more: false, noData: false };
    if (!this.pkt) return out;
    const marks = this.bits("health_marks");
    const f = this.field("health_items");
    const self = this;
    this.pkt.health_items.forEach(function (code, i) {
      if (code === 0) return;
      const key = self.Msg.enumName(f, code);
      const known = key !== undefined && ITEM[key] !== undefined;
      out.items.push({
        code: code,
        key: key,
        name: known ? ITEM[key] : "Item 0x" + code.toString(16).toUpperCase().padStart(2, "0") + " (not known to this page)",
        known: known,
        cls: self.itemClass(code),
        level: self.Msg.enumAttr("health_item", "level", code),
        acked: !!marks["acked_" + i],
      });
    });
    out.more = !!marks.more && out.items.length > 0;
    out.noData = !!marks.more && out.items.length === 0;
    return out;
  };
  // Before launch: flight's own items, each with its own ack. A restart is a notice. Link lost stays a
  // warning. An ack clears that line. The rocket stays armed.
  Viewer.prototype.faultArmed = function () {
    const items = !this.pkt || !BEFORE_LAUNCH[this.rocketState().state] ? [] :
      this.healthItems().items.filter(function (x) { return FAULT_REASON[x.key] !== undefined && x.cls === "ack"; });
    items.forEach(function (x) { x.reason = FAULT_REASON[x.key]; });
    return { on: items.length > 0, items: items, unacked: items.filter(function (x) { return !x.acked; }) };
  };
  // The GO view's lists: hard stops (class block), warnings (class ack) and items shown only (class show).
  Viewer.prototype.warnings = function () {
    const h = this.healthItems();
    const by = function (cls) { return h.items.filter(function (x) { return x.cls === cls; }); };
    return { hard: by("block"), warn: by("ack"), shown: by("show"), more: h.more, noData: h.noData };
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
  function reasonLines(items) {
    return items.map(function (x) { return '<div class="reason">' + esc(x.reason) + "</div>"; }).join("");
  }
  function bannerBlock(kind, role, icon, title, items) {
    return '<div class="banner b-' + kind + '" role="' + role + '"><div class="what">' + icon +
      "<span>" + title + "</span></div>" + reasonLines(items) + "</div>";
  }
  Viewer.prototype.bannersHtml = function () {
    // Link lost is the warning. A restart while armed is a notice, with a reason line for each one not acked.
    const fa = this.faultArmed();
    const restart = fa.unacked.filter(function (x) { return isRestartItem(x.key); });
    const lost = fa.unacked.filter(function (x) { return !isRestartItem(x.key); });
    return (lost.length ? bannerBlock("fault", "alert", ICON.stop, LINK_LOST_BANNER, lost) : "") +
      (restart.length ? bannerBlock("notice", "status", ICON.info, RESTART_NOTICE, restart) : "") + this.banners().map(function (b) {
      return '<div class="banner b-' + b.kind + '" role="status">' + esc(b.text) + "</div>";
    }).join("");
  };
  // GO view line 1: link health first (packet age, signal strength, Bluetooth).
  Viewer.prototype.padLinkHtml = function (nowMs) {
    const ln = this.linkState(nowMs);
    const e = this.env;
    return this.fold("link", this.isGo() ? "1. Link" : "Link",
      (e && e.rxOther ? row("Link", "Tracker heard on another protocol: reflash", "stop") : "") +
      row("Last packet", ln.age === null ? "none yet" : ageText(ln.age) + " ago" + (ln.stale ? ", stale" : ""), ln.age !== null && !ln.stale ? "ok" : "stop") +
      row("Signal", e && ln.age !== null ? "SNR " + e.snrDb.toFixed(1) + " dB, " + (ln.weak ? "weak" : "good") : "unknown", e && ln.age !== null ? (ln.weak ? "warn" : "ok") : "") +
      this.gsRow(nowMs));
  };
  // The pad's position and fix, as the flight shows them, so the fix is seen before arming.
  Viewer.prototype.padFixRows = function (p, fl) {
    if (!p) return "";
    const pos = this.posText();
    return row(this.posLabel(fl), pos ? pos.replace(",", ", ") : "no fix seen yet", pos && fl.fix_stale ? "warn" : "") +
      row("GPS", this.gpsText(), fl.gps_valid ? "ok" : "warn");
  };
  // The GO view is what the Ground station section shows before arming.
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
  // The GPS row. With fix_stale, fix_type is the last fix's and num_sv is 0 (proto/lora_packet.yaml), so the row
  // says there is no current fix and names the last one's kind, always 2D or 3D, as the ground station's Fix row does
  // (GS.md, Outputs).
  Viewer.prototype.gpsText = function () {
    const p = this.pkt;
    const fix = this.Msg.enumName(this.field("fix_type"), p.fix_type);
    if (this.bits("flags").fix_stale) return "no fix, last " + (fix === "fix_3d" ? "3D" : "2D");
    const kind = fix === "fix_3d" ? "3D fix" : fix === "fix_2d" ? "2D fix" : "no fix";
    return kind + ", " + p.num_sv + " satellites";
  };
  // Values the packet sends when the health board has not published (proto/lora_packet.yaml): shown as no data.
  const NO_VBAT = 0;
  const NO_GUIDE_AGE = 0xffff;
  // The battery row: the pack voltage with the pack's own item (below warning level, too low), if one is listed.
  Viewer.prototype.battRow = function () {
    const pack = this.healthItems().items.map(function (x) { return PACK[x.key]; }).filter(function (x) { return x; })[0];
    if (this.pkt.vbat_dv === NO_VBAT) return row("Battery", "no data" + (pack ? ", " + pack.text : ""), pack ? pack.icon : "");
    return row("Battery", (this.pkt.vbat_dv / 10).toFixed(1) + " V" + (pack ? ", " + pack.text : ""), pack ? pack.icon : "ok");
  };
  // The GPS height is a fix's, or the last fix's while fix_stale; otherwise the packet sends 0, which is no data.
  Viewer.prototype.gpsHeightText = function () {
    const p = this.pkt;
    const fix = this.Msg.enumName(this.field("fix_type"), p.fix_type);
    if (fix === "none" && !this.bits("flags").fix_stale) return "no data";
    return (p.h_msl_cm / 100).toFixed(0) + " m above sea level";
  };
  // The position row label: a position is current (gps_valid) or the last known one (fix_stale; #1108).
  Viewer.prototype.posLabel = function (fl) {
    return fl.fix_stale ? "Last position (last known, stale)" : "Position";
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
      const none = '<div class="item none"><span class="name">' + (!p ? "unknown, no packet yet" : w.noData ? "no data, the health board has not reported" : "none") + "</span></div>";
      const count = function (list) { return p && !w.noData ? list.length : undefined; };
      // The one Arm check: how much is short and the oldest log to delete, from the Tracker when it is connected.
      const roomWhy = this.room ? "Tracker: " + this.room : this.room === "" ? "Tracker: room enough now; the rocket's next packet will say" :
        "Connect the Tracker to see how much is short and which log to delete";
      const hard = (w.hard.map(function (h) {
          return '<div class="item stop">' + ICON.stop + '<span class="name">' + esc(h.name) + '</span><span class="tag">blocks arming</span></div>' +
            (h.key === "logger_room_short" ? '<p class="note">' + esc(roomWhy) + "</p>" : "") +
            (h.key === "logger_no_log_open" ? '<p class="note">' + esc(NO_LOG_WHY) + "</p>" : "");
        }).join("") || none);
      const warn = (w.warn.map(function (x) {
          if (x.acked) return '<div class="item acked">' + ICON.ok + '<span class="name">' + esc(x.name) + '</span><span class="tag">acked</span></div>';
          return '<div class="item warn">' + ICON.warn + '<span class="name">' + esc(x.name) + "</span>" +
            (x.known ? '<button type="button" class="ack" data-press="ack" data-arg="' + esc(x.key) + '">Ack</button>' : '<span class="tag">not acked</span>') + "</div>";
        }).join("") || none) +
        // Items the table shows only: listed, with no ack, and they do not stop Arm.
        w.shown.map(function (x) {
          return '<div class="item shown">' + ICON.info + '<span class="name">' + esc(x.name) + '</span><span class="tag">shown</span></div>';
        }).join("") +
        (w.more ? '<p class="note">The rocket lists more items than this packet shows.</p>' : "");
      return old + this.fold("rocket", "2. Rocket",
        row("State", st.text) +
        row("Sim mode", p ? (fl.sim ? "ON" : "off") : "unknown", fl.sim ? "warn" : "") + this.padFixRows(p, fl) + this.profileRows()) +
        this.fold("hard", "3. Hard stops", hard, { bare: true, count: count(w.hard), tone: "stop" }) +
        this.fold("warn", "4. Warnings", warn, { bare: true, count: count(w.warn), tone: "warn" }) +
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
    if (!p && this.cable && this.trkStatus) {
      const from = this.rocketState();
      if (from.state === "armed") return this.fold("armed", "Rocket", row("State", from.text)) + this.lastTapHtml();
      if (from.state === "boost" || from.state === "descent" || from.state === "retrieval") return this.flightHtml();
    }
    if (st.state === "armed") {
      const pos = this.posText();
      const fa = this.faultArmed();
      const restarts = fa.items.filter(function (x) { return isRestartItem(x.key); });
      const lost = fa.items.filter(function (x) { return !isRestartItem(x.key); });
      const fault = armedNotice(restarts, "Restarted while armed", ICON.info, "shown",
        "The board restarted while armed. It stays armed until a disarm. An ack clears this notice.") +
        armedNotice(lost, "Link lost while armed", ICON.stop, "stop",
          "Disarm advised. The rocket stays armed until it is told to disarm.");
      return old + fault + this.fold("armed", "Rocket",
        row("State", st.text) + row("Altitude", p.alt_agl_m.toFixed(0) + " m above ground") +
        row("GPS", this.gpsText(), fl.gps_valid ? "ok" : "warn") + this.battRow() +
        row(this.posLabel(fl), pos ? pos.replace(",", ", ") : "no fix seen yet", pos && fl.fix_stale ? "warn" : "")) +
        this.fold("radio", "Radio", row("Next packet", p.next_tx_ds === NEXT_UNKNOWN ? "not announced" : (p.next_tx_ds / DS_PER_S).toFixed(1) + " s after the last") +
          row("Keepalive", this.keepaliveText(nowMs), this.keepalive.error ? "warn" : "")) +
        '<button type="button" class="big" data-press="disarm">Disarm</button>' + this.lastTapHtml();
    }
    return this.flightHtml();
  };
  // The rocket's screen follows its state: the GO view before arming, armed on the pad, then flight and retrieval.
  Viewer.prototype.rocketHtml = function (nowMs) {
    const st = this.rocketState().state;
    return (this.isGo() || st === "armed" ? this.padLinkHtml(nowMs) : "") + this.padMainHtml(nowMs);
  };
  // The rocket's own estimate rows: nav's height above the pad, its vertical speed, the peak so far and nav's
  // health. They come from nav, not the GPS fix, so they stay while gps_valid is clear.
  Viewer.prototype.navRows = function (p) {
    const q = this.Msg.enumName(this.field("nav_quality"), p.nav_quality);
    const bit = this.field("nav_sensors").bits;
    const used = Object.keys(this.bits("nav_sensors")).sort(function (x, y) { return bit[x] - bit[y]; })
      .map(function (b) { return NAV_SENSORS[b] || b; });
    const none = q === "none";
    return row("Navigation", (NAV_QUALITY[q] || "quality " + p.nav_quality) + (none ? "" : ", from " + (used.join(", ") || "no sensor")),
      none ? "stop" : q === "poor" ? "warn" : "ok") +
      row("Highest so far", p.peak_alt_m > 0 ? p.peak_alt_m.toFixed(0) + " m above ground" : "not launched");
  };
  // The latest event (launch, apogee, landing), from the event block. The age is the packet's own, as of the
  // moment the rocket built it. No row while the event is none.
  Viewer.prototype.eventRow = function (p) {
    const name = this.Msg.enumName(this.field("event"), p.event);
    if (name === "none") return "";
    const label = EVENT[name] || "event " + p.event;
    // 65535 is the field's max: the age is that or more.
    if (p.event_age_ds === 65535) return row("Last event", label + ", 6553 s or more before this packet");
    return row("Last event", label + ", " + ageText(p.event_age_ds / 10) + " before this packet");
  };
  // The retrieval preset from the packet (lora.md, The packet; #1119): in flight (inUse false) the one for landing,
  // or a change sent in flight that waits for it; in Retrieval the one in use. Named from setPresets, else by
  // number. No row before flight has said.
  Viewer.prototype.presetRow = function (inUse) {
    const parts = this.field("retrieval_preset").parts;
    const none = this.Msg.TABLE.constants.lora_packet.preset_none.value;
    const active = this.Msg.partValue(parts.active, this.pkt.retrieval_preset);
    const stored = this.Msg.partValue(parts.stored, this.pkt.retrieval_preset);
    const presets = this.presets;
    const name = function (n) {
      const prof = presets.find(function (x) { return x.number === n; });
      return prof ? prof.label : "preset " + n;
    };
    if (active === none) return "";
    if (inUse) return row("Retrieval preset", name(active) + ", in use");
    if (stored !== none) return row("Retrieval preset", name(stored) + ", applies at landing");
    return row("Retrieval preset", name(active) + " at landing");
  };
  Viewer.prototype.flightHtml = function () {
    const p = this.pkt;
    if (!p) {
      // Cable only, no ground station packet: state from the Tracker, and in Retrieval the unlock (channels.md).
      if (this.cable && this.trkStatus) {
        const st = this.rocketState();
        const bleOn = this.trkStatus.radio !== 0;
        const retrieval = this.fold("retrieval", "Retrieval", row("Rocket Bluetooth", bleOn ? "ON" : "off"));
        return this.fold("flight", "Flight", row("State", st.text)) + retrieval +
          this.findHtml(st) + this.profileHtml(st);
      }
      return this.fold("flight", "Flight", row("Rocket", "no packet yet"));
    }
    const st = this.rocketState();
    const fl = this.bits("flags");
    const pos = this.posText();
    const up = -p.vz_n_mps;
    const h = this.healthItems();
    const worst = h.items.some(function (x) { return x.level === "faulted"; }) ? "stop" : h.items.some(function (x) { return x.level === "degraded"; }) ? "warn" : "ok";
    const healthText = h.noData ? "no data" : h.items.length ? h.items.map(function (x) { return x.name + (x.cls === "ack" && x.acked ? " (acked)" : ""); }).join(", ") +
      (h.more ? ", and more items than this packet shows" : "") : "none";
    const M = this.Msg;
    const ch = this.field("pyro_cont").parts.ch;
    const cont = Array.from({ length: ch.count }, function (x, i) {
      const code = M.partValue(ch, p.pyro_cont, i);
      return (i + 1) + " " + (M.enumName(ch, code) || "class " + code);
    }).join(", ");
    let pin = '<div class="row"><span class="k">Position</span><span class="v">no fix seen yet</span></div>';
    if (pos) {
      pin = row(this.posLabel(fl), pos.replace(",", ", "), fl.gps_valid ? "ok" : "warn") +
        '<div class="links"><a class="btn" href="geo:' + pos + "?q=" + encodeURIComponent(pos + " (HT-G4)") + '">Open in Maps</a>' +
        '<a class="btn" href="https://maps.google.com/?q=' + encodeURIComponent(pos) + '">Google Maps</a></div>';
    }
    const noNav = this.Msg.enumName(this.field("nav_quality"), p.nav_quality) === "none";
    // In flight the preset goes under Flight, in Retrieval under Retrieval.
    const inUse = st.state === "retrieval";
    const preset = this.presetRow(inUse);
    return this.fold("flight", "Flight",
      row("State", st.text) +
      row("Altitude", noNav ? "no estimate" : p.alt_agl_m.toFixed(0) + " m above ground") +
      row("Vertical speed", noNav ? "no estimate" : Math.abs(up).toFixed(1) + " m/s " + (up >= 0 ? "up" : "down")) +
      this.navRows(p) +
      this.eventRow(p) +
      row("Height (GPS)", this.gpsHeightText()) +
      (inUse ? "" : preset)) +
      this.fold("position", "Position", pin + row("GPS", this.gpsText(), fl.gps_valid ? "ok" : "warn")) +
      this.fold("retrieval", "Retrieval",
        (inUse ? preset : "") +
        row("Rocket Bluetooth", fl.ble_on ? "ON" : "off")) + this.findHtml(st) + this.profileHtml(st) +
      this.fold("health", "Health",
        row("Health items", healthText, h.noData ? "" : worst) +
        this.battRow() +
        row("Guide data", fl.guide_stale ? "stale, " + (p.guide_age_ds === NO_GUIDE_AGE ? "age unknown" : (p.guide_age_ds / 10).toFixed(1) + " s old") : "current", fl.guide_stale ? "warn" : "ok") +
        (fl.altimeter_only ? row("Mode", "altimeter only", "warn") : "") +
        (fl.warm_restart ? row("Restart", "restarted in flight", "warn") : "")) +
      this.fold("pyro", "Pyro",
        row("Fired", chList(this.field("pyro_fired"), this.bits("pyro_fired"))) + row("Continuity", cont) + row("Locked out", chList(this.field("pyro_locked"), this.bits("pyro_locked"))));
  };
  // Find: two commands, one button each, each with its own answer (lora.md, Find). Shown in retrieval,
  // where the rocket takes them. Beep stays on a rocket with no beeper; the rocket answers "no beeper".
  Viewer.prototype.findHtml = function (st) {
    if (st.state !== "retrieval") return "";
    return card("Find", "") +
      '<button type="button" class="big" data-press="find-ble">Turn on rocket Bluetooth</button>' +
      '<p class="note">Then connect the Tracker within a minute. Its Bluetooth goes off again when idle; tap again to restart it.</p>' +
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
      (this.presets.length ? this.presets.map(function (x) {
        return '<button type="button" class="big" data-press="profile" data-arg="' + x.number + '">Use preset: ' + esc(x.label) + "</button>";
      }).join("") : '<p class="note">The preset names come from the Tracker. Connect it once on the pad to read them.</p>') + (st.state === "retrieval" ? "" : this.lastTapHtml());
  };
  // Rocket found, unlock (#308). The first tap asks for a confirm. Confirm is the only tap that
  // returns an intent, and that intent is for the Tracker, never the ground station.
  Viewer.prototype.unlockHtml = function () {
    if (this.confirmUnlock) {
      return '<div class="btns confirm"><button type="button" class="big" data-press="unlock-confirm">Confirm unlock</button>' +
        '<button type="button" class="big refuse" data-press="unlock-cancel">Cancel</button></div>';
    }
    return '<button type="button" class="big" data-press="unlock">Rocket found, unlock</button>';
  };
  Viewer.prototype.linkHtml = function (nowMs) {
    const e = this.env;
    const ln = this.linkState(nowMs);
    if (!e) return row("Last packet", "none yet");
    return (e.rxOther ? row("Link", "Tracker heard on another protocol: reflash", "stop") : "") + row("Last packet", ln.age === null ? "none yet" : (this.fresh ? "NEW" : "repeat") + ", age " + ln.age.toFixed(1) + " s" + (ln.stale ? " STALE" : ""),
      ln.age !== null && !ln.stale ? "ok" : "stop") +
      row("RSSI", e.rssiDbm + " dBm") + row("SNR", e.snrDb.toFixed(2) + " dB", ln.weak ? "warn" : "") +
      row("Received", String(e.rxOk)) + row("RX errors (CRC or header)", String(e.rxErr), e.rxErr ? "warn" : "") +
      row("Rejected (format or version)", String(e.rxRejected), e.rxRejected ? "stop" : "") +
      row("Loss (sequence gaps)", this.loss.missed + " (" + this.loss.percent().toFixed(1) + " %)", this.loss.missed ? "warn" : "");
  };
  // The Links section's ground-station parts: LoRa, this phone's Bluetooth to the ground station, and its paired phones.
  Viewer.prototype.linksHtml = function (nowMs) {
    const phones = this.ble === "connected" ? this.bondsHtml().replace(/^<h2>Paired phones<\/h2>/, "") :
      '<p class="note">Connect the ground station to forget its other phones.</p>';
    return this.fold("lora", "LoRa", this.linkHtml(nowMs)) +
      this.fold("gsble", "Ground station Bluetooth", this.gsRow(nowMs)) +
      this.fold("gsphones", "Paired phones", phones, { bare: true });
  };
  // The ground station's paired phones: forget all but this one, while the ground station is connected.
  Viewer.prototype.forgotOthers = function (err) {
    this.bondNote = err ? { bad: true, text: "Forget other phones not sent: " + err } : { bad: false, text: "Other phones forgotten on the ground station. This phone stays paired." };
  };
  Viewer.prototype.bondsHtml = function () {
    if (this.ble !== "connected") return "";
    const n = this.bondNote;
    return '<h2>Paired phones</h2><div class="btns"><button type="button" class="refuse" data-gsbond="forget">Forget other phones</button></div>' +
      (n ? '<p class="note' + (n.bad ? " bad" : "") + '">' + esc(n.text) + "</p>" : "");
  };
  // The footer on every screen: the commit this page was mirrored from beside the ground station's build, so a
  // phone holding an old page shows a different commit than the one just published (#366). A published page also says
  // what opens with no signal: this page, a newer one, or none (WEB.md, With no signal).
  Viewer.prototype.buildHtml = function () {
    const gs = this.gsBuild
      ? "ground station " + this.gsBuild.version + " build " + (this.gsBuild.id || "unknown")
      : "ground station build not heard";
    const s = this.saved;
    const mine = (globalThis.FlightLog || require("./flight_log.js")).protocolText(this.Msg.TABLE.fingerprint);
    // Only the main address moves to another protocol; this page's own stays at its folder.
    const kept = !s ? ""
      : !s.build ? ", <b>not saved for no signal</b>"
      : s.build === this.pageStamp ? ", saved: opens with no signal"
      : s.protocol === mine ? ", <b>not the newest: reload for " + esc(s.build) + "</b>"
      : ", <b>don't reload: this address is now on another protocol, " + esc(s.protocol) + '. This page stays at <a href="' + mine + '/control.html">' +
        mine + "/control.html</a></b>";
    return "page " + esc(this.pageStamp) + kept + " &middot; " + esc(gs);
  };

  // Every region of the page as HTML text. The page writes a region only when its text changed, wherever its layout
  // puts it.
  Viewer.prototype.regions = function (nowMs) {
    return {
      head: this.headHtml(nowMs),
      banners: this.bannersHtml(),
      gsLine: this.gsLineHtml(nowMs),
      rocket: this.rocketHtml(nowMs),
      link: this.linksHtml(nowMs) +
        (this.err ? '<div class="item stop">' + ICON.stop + '<span class="name">' + esc(this.err) + "</span></div>" : ""),
      build: this.buildHtml(),
    };
  };

  const GsEnvelope = { parse, encodeIntent, encodePhoneTime, encodePhoneLocation, encodeForgetOthers, forgetOthersText, PhoneFix, GsLink, LossCounter, RepeatFilter, Viewer,
    KEEPALIVE_MS };
  if (typeof module !== "undefined" && module.exports) module.exports = GsEnvelope;
  if (typeof globalThis !== "undefined") globalThis.GsEnvelope = GsEnvelope;
})();
