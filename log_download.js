/* The Tracker side of the phone page (docs/design/web/WEB.md; tracker/channels.md, Log download; #265): one
 * Bluetooth link to the Tracker (Tracker) for the log download and the rocket-found unlock, and the
 * download as the page shows it (Session). Separate from the ground station link in gs_envelope.js.
 * Wire layout is proto/trk_ble_command.yaml and trk_ble_chunk.yaml (version 2) and trk_ble_status.yaml (version 4;
 * the text-log settings are trk_ble_textlog_write.yaml and trk_ble_textlog.yaml;
 * storage's verdict on a confirm or discard is trk_ble_verdict.yaml;
 * docs/design/tracker/channels.md, Log download). Browser: globalThis.LogDownload. Node: module.exports.
 * The page saves the file in the browser. It does not upload it anywhere. */
(function () {
  "use strict";
  const DEVICE_NAME = "XIAO-LOG";
  const SERVICE = "8aa1c001-c0de-4b1e-9a11-58414f2d4753";
  const STATUS = "8aa1c002-c0de-4b1e-9a11-58414f2d4753";
  const COMMANDS = "8aa1c003-c0de-4b1e-9a11-58414f2d4753";
  const DATA = "8aa1c004-c0de-4b1e-9a11-58414f2d4753";
  const UNLOCK = "8aa1c005-c0de-4b1e-9a11-58414f2d4753";
  const UNLOCK_VALUE = 0x01; // the unlock write: this one byte (channels.md, Unlock)
  const PROFILE = "8aa1c006-c0de-4b1e-9a11-58414f2d4753"; // the flight profile (trk_ble_profile*.yaml, #778)
  const TEXTLOG = "8aa1c007-c0de-4b1e-9a11-58414f2d4753"; // text-log settings (trk_ble_textlog*.yaml, #830)
  const TEXTLOG_BYTES = 48;
  const VERDICT = "8aa1c008-c0de-4b1e-9a11-58414f2d4753"; // storage's verdict on a confirm or discard (trk_ble_verdict.yaml, #1077)
  const VERDICT_BYTES = 16;
  const VERDICT_DISCARDING = 1; // log_verdict discarding
  const JUDGED_POLL_MS = 200;
  const JUDGED_POLLS = 10;
  // The text logger's four paths, in its order (proto/trk_ble_textlog_write.yaml). Its radio path is the Bluetooth
  // link here: there is no other wireless option on the page.
  const TEXTLOG_PATHS = ["Bench (USB)", "Bluetooth", "LoRa", "Flight log"];
  const TEXTLOG_LEVELS = ["error", "warn", "info", "debug"];
  const TEXTLOG_RESULT = ["none", "applied", "locked", "bad_write"]; // textlog_write_result
  const VERSION = 4; // the status characteristic's (proto/trk_ble_status.yaml): a list of 8 (#843), close reasons (#844)
  const MTU_PREFERRED = 517;
  const STATUS_BYTES = 160;
  const LIST_MAX = 8;
  const UNLOCK_POLL_MS = 200;
  const UNLOCK_POLLS = 10;
  function viewOf(buf) {
    if (buf instanceof DataView) return buf;
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  // The generated codec (proto/gen/htg4_msg.js): the browser's HTG4Msg, or the file beside the repo in Node.
  function codec(M) {
    if (M) return M;
    if (globalThis.HTG4Msg) return globalThis.HTG4Msg;
    if (typeof require === "function") return require("../../../proto/gen/htg4_msg.js");
    throw new Error("the generated codec is not loaded");
  }

  function bytesOf(buf) {
    const dv = viewOf(buf);
    return new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
  }

  // Opcodes, flag bits and the CRC come from the generated codec, so a change in proto/*.yaml reaches the page
  // with no hand edit here (WEB.md, Files only). The names are the yaml's.
  const C = codec();
  const crc32 = C.crc32;
  const OP = C.enumOf(C.fieldOf("trk_ble_command", "op"));
  const VERDICT_OP = C.enumOf(C.fieldOf("trk_ble_verdict", "op")); // the request's op as storage names it
  const bitsOf = function (f) {
    const m = {};
    Object.keys(f.bits).forEach(function (k) { m[k] = 1 << f.bits[k]; });
    return m;
  };
  const CHUNK = C.TABLE.frame.find(function (f) { return f.name === "trk_ble_chunk"; });
  const CHUNK_FLAG = bitsOf(CHUNK.head.fields.find(function (f) { return f.name === "flags"; }));
  // The largest payload: a chunk is never more than 512 bytes, the largest attribute value a phone takes (#1156).
  const PAYLOAD_MAX = CHUNK.bytes.max;
  const STATUS_FLAG = bitsOf(C.fieldOf("trk_ble_status", "flags"));
  const LOG_FLAG = bitsOf(C.fieldOf("trk_ble_status", "log_flags"));
  const ROOM = bitsOf(C.fieldOf("trk_ble_status", "room"));

  function parseStatus(buf, M) {
    const bytes = bytesOf(buf);
    if (bytes.length !== STATUS_BYTES) return { err: "status is " + bytes.length + " bytes" };
    let m;
    try {
      m = codec(M).decodeWire("trk_ble_status", bytes);
    } catch (e) {
      return { err: "not a status: " + String(e.message || e) };
    }
    const logs = [];
    const n = Math.min(m.logs, LIST_MAX);
    for (let i = 0; i < n; i++) {
      logs.push({
        logId: m.log_id[i],
        sizeBytes: m.size_bytes[i],
        startUs: m.start_t_us[i],
        open: (m.log_flags[i] & LOG_FLAG.open) !== 0,
        gpsTime: (m.log_flags[i] & LOG_FLAG.gps_time) !== 0,
        flight: (m.log_flags[i] & LOG_FLAG.flight) !== 0,
        downloaded: (m.log_flags[i] & LOG_FLAG.downloaded) !== 0,
        closeReason: m.close_reason[i],
      });
    }
    return {
      version: m.version,
      state: m.state,
      radio: m.radio,
      flags: m.flags,
      room: m.room,
      freeBytes: m.free_bytes,
      chunkPayload: m.chunk_payload,
      attMtu: m.att_mtu,
      logs: logs,
    };
  }

  function parseChunk(buf, M) {
    let m;
    try {
      m = codec(M).decodeWire("trk_ble_chunk", bytesOf(buf));
    } catch (e) {
      return { err: "not a chunk: " + String(e.message || e) };
    }
    return {
      flags: m.flags,
      length: m.length,
      logId: m.log_id,
      offset: m.offset,
      crc: m.crc,
      payload: m.payload,
    };
  }

  function encodeCommand(op, logId, offset, M) {
    return codec(M).encodeWire("trk_ble_command", { op: op, pad0: 0, log_id: logId >>> 0, offset: offset >>> 0 });
  }

  function encodeChunk(logId, offset, flags, payload, M) {
    const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    return codec(M).encodeWire("trk_ble_chunk", { flags: flags, log_id: logId >>> 0, offset: offset >>> 0, payload: body, crc: crc32(body) });
  }

  // Write the unlock (one byte, 0x01) and read the rocket's one-byte cmd_result. The answer reads 0
  // until flight has judged it, so the read repeats a few times. The page decides nothing: flight judges.
  function exchangeUnlock(ch, waitMs) {
    const body = Uint8Array.of(UNLOCK_VALUE);
    const pause = waitMs === undefined ? UNLOCK_POLL_MS : waitMs;
    const write = ch.writeValueWithResponse ? ch.writeValueWithResponse(body) : ch.writeValue(body);
    function read(left) {
      return Promise.resolve(ch.readValue()).then(function (got) {
        const dv = viewOf(got);
        if (dv.byteLength < 1) throw new Error("rocket returned no unlock result");
        const result = dv.getUint8(0);
        if (result !== 0 || left <= 1) return result;
        return new Promise(function (done) { setTimeout(done, pause); }).then(function () { return read(left - 1); });
      });
    }
    return Promise.resolve(write).then(function () { return read(UNLOCK_POLLS); });
  }

  // The verdict characteristic's value (proto/trk_ble_verdict.yaml): storage's judgement of one confirm or discard,
  // notified once for each, a repeated refusal included. The page matches it to the request it sent by op and log.
  function parseVerdict(buf, M) {
    const bytes = bytesOf(buf);
    if (bytes.length !== VERDICT_BYTES) return { err: "verdict is " + bytes.length + " bytes" };
    let m;
    try {
      m = codec(M).decodeWire("trk_ble_verdict", bytes);
    } catch (e) {
      return { err: "not a verdict: " + String(e.message || e) };
    }
    return { verdict: m.verdict, logId: m.log_id, ticket: m.ticket, op: m.op };
  }
  // storage's verdict in words (proto log_verdict). The first two are accepted: the list shows the result. The rest
  // changed nothing. A code the page has no words for shows as its number.
  const VERDICT_TEXT = [
    "accepted: the Tracker marked it downloaded",
    "accepted: the Tracker is erasing it",
    "refused: the Tracker has no such log",
    "refused: the rocket is not in Safe (on the pad, disarmed)",
    "refused: the log is still open",
    "refused: the Tracker's flash refused it",
    "refused: only a closed flight log is discarded",
  ];
  function verdictText(code) {
    return code >= 0 && code < VERDICT_TEXT.length ? VERDICT_TEXT[code] : "answered with code " + code;
  }

  // The text-log characteristic's read (proto/trk_ble_textlog.yaml): each path as the Tracker's text logger holds
  // it, whether it refuses changes now, and the last write's answer. The page keeps nothing of its own.
  function parseTextlog(buf, M) {
    const bytes = bytesOf(buf);
    if (bytes.length !== TEXTLOG_BYTES) return { err: "text-log settings are " + bytes.length + " bytes" };
    let m;
    try {
      m = codec(M).decodeWire("trk_ble_textlog", bytes);
    } catch (e) {
      return { err: "not text-log settings: " + String(e.message || e) };
    }
    const paths = [];
    for (let i = 0; i < TEXTLOG_PATHS.length; i++) {
      paths.push({ enabled: m.enabled[i] !== 0, level: m.level[i], rate: m.budget_rate[i], burst: m.budget_burst[i] });
    }
    return { locked: (m.flags & 1) !== 0, judged: (m.flags & 2) !== 0, result: m.result, writeId: m.write_id, paths: paths };
  }

  // One path's whole setting as the phone writes it: req = {writeId, path, level, enabled, rate, burst}.
  function encodeTextlogWrite(req, M) {
    return codec(M).encodeWire("trk_ble_textlog_write", {
      path: req.path, level: req.level, flags: req.enabled ? 1 : 0, pad0: 0, pad1: 0,
      write_id: req.writeId >>> 0, budget_rate: req.rate >>> 0, budget_burst: req.burst >>> 0,
    });
  }

  // A judged write on a Tracker characteristic (the text-log settings, the flight profile): write body once,
  // then read until the read names this write. The characteristic holds the last write judged, so the read
  // repeats until its write_id is this write's. parse(bytes) gives {err} or {judged, writeId, ...}. Resolves
  // the parsed read, or {err}. The Tracker decides; the page only shows its answer and never resends.
  function exchangeJudged(ch, body, parse, writeId, waitMs) {
    const pause = waitMs === undefined ? JUDGED_POLL_MS : waitMs;
    const write = ch.writeValueWithResponse ? ch.writeValueWithResponse(body) : ch.writeValue(body);
    function read(left) {
      return Promise.resolve(ch.readValue()).then(function (got) {
        const p = parse(got);
        if (p.err || (p.judged && p.writeId === writeId >>> 0)) return p;
        if (left <= 1) return { err: "the Tracker did not answer" };
        return new Promise(function (done) { setTimeout(done, pause); }).then(function () { return read(left - 1); });
      });
    }
    return Promise.resolve(write).then(function () { return read(JUDGED_POLLS); });
  }

  // Write one path's setting and read the text logger's answer (exchangeJudged).
  function exchangeTextlog(ch, req, waitMs, M) {
    return exchangeJudged(ch, encodeTextlogWrite(req, M), function (got) { return parseTextlog(got, M); }, req.writeId, waitMs);
  }

  // The Tracker's answer to a text-log write, as the line the page shows.
  function textlogAnswerText(p) {
    if (p.err) return "Text-log change not sent: " + p.err;
    const r = TEXTLOG_RESULT[p.result];
    if (r === "applied") return "Text-log change applied.";
    if (r === "locked") return "Refused: text-log changes are locked from arm until the rocket is unlocked.";
    if (r === "bad_write") return "Refused: the Tracker did not accept that setting.";
    return "The Tracker gave no answer to the text-log change.";
  }

  // The status flags as the reasons the page shows (proto/trk_ble_status.yaml flags). sending is a
  // state, not a reason, so it has no text here.
  const STATUS_REASON = [
    [STATUS_FLAG.refused, "download refused: the Tracker sends logs only on the pad, safe, or in Retrieval"],
    [STATUS_FLAG.id_mismatch, "the last request named a log the Tracker does not have; the list is read again"],
    [STATUS_FLAG.bad_offset, "the last request asked for a byte past the end of the log"],
    [STATUS_FLAG.record_too_big, "a stored record is too big for one chunk"],
  ];
  const STATUS_SENDING = STATUS_FLAG.sending;
  // A send the board refused. Not a stall: the page does not ask again.
  const STATUS_FAILED = STATUS_FLAG.refused | STATUS_FLAG.id_mismatch | STATUS_FLAG.bad_offset | STATUS_FLAG.record_too_big;
  function statusReasons(flags) {
    return STATUS_REASON.filter(function (r) { return flags & r[0]; }).map(function (r) { return r[1]; });
  }

  // The Tracker's room facts as lines (proto/trk_ble_status.yaml room, storage's logger_health flags).
  // Which of them block or warn is flight's and the health board's (channels.md); the page only says them.
  function roomLines(st) {
    const out = [{ k: "Free space", text: sizeText(st.freeBytes), kind: "" }];
    if (st.room & ROOM.flash_fault) out.push({ k: "Flash", text: "fault: the Tracker cannot write its log", kind: "stop" });
    if (st.room & ROOM.flight_held) out.push({ k: "Waiting", text: "a flight log: download and clear it, or discard it, to arm", kind: "stop" });
    if (!(st.room & ROOM.room_low_ok)) out.push({ k: "Room", text: "not enough to log a flight: download and clear", kind: "stop" });
    else if (!(st.room & ROOM.room_full_ok)) out.push({ k: "Room", text: "low: download and clear when you can", kind: "warn" });
    return out;
  }

  function sizeText(n) {
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
    return (n / (1024 * 1024)).toFixed(2) + " MiB";
  }

  /* Clear the tracker's stored log. Confirm is sent only for a closed log this page holds a full,
   * checked copy of, saved to the phone. Discard drops a log with no copy, after a confirm. Both name
   * the log id; storage judges them against the log on flash (storage.md, Lifecycle). */
  function confirmText(logId, bytes) {
    return "Saved " + bytes + " bytes of log " + (logId >>> 0) + ". Let the tracker reuse its flash?";
  }

  // Forget all but this one asks first. It clears only the Tracker's bonds, never the ground station's.
  function forgetOthersText() {
    return "Forget every other phone paired with the Tracker? This phone stays paired; the others need the PIN again. " +
      "The ground station's phones are not changed.";
  }
  // Why a closed log closed: a close_reason code (proto/log_record.yaml), the reason byte of its close mark. Its words
  // are the enum's name, so a reason the proto adds is worded with no edit here; a code with no name shows as its
  // number, so a build that adds a reason never breaks the row (#844, #1076). not_given says only "closed".
  const CLOSE_REASON = C.TABLE.enums.close_reason.values;
  function closeText(code) {
    if (code === CLOSE_REASON.not_given) return "closed";
    const name = Object.keys(CLOSE_REASON).find(function (k) { return CLOSE_REASON[k] === code; });
    return "closed: " + (name ? name.replace(/_/g, " ") : "reason " + code);
  }
  // Discard is for a closed flight log only; storage refuses any other (storage.md, Lifecycle).
  function canDiscard(l) {
    return !l.open && l.flight;
  }
  function discardText(logId) {
    return "Discard log " + (logId >>> 0) + " WITHOUT a copy? This cannot be undone.";
  }

  // The one connection to the Tracker (channels.md, Log download): status notifications, the commands
  // characteristic, data chunks and the unlock. hooks: onStatus(parsed), onChunk(parsed), onState(up, text).
  const NAMES = [DEVICE_NAME, "HTG4-TRK"]; // the XIAO and the HT-G4 board (channels.md, The GATT layout)
  function Tracker(hooks) {
    this.hooks = hooks;
    this.dev = null;
    this.chr = null; // { status, commands, data, unlock, textlog, profile }
    this.watched = null;
    this.writing = Promise.resolve();
  }
  Tracker.prototype.connected = function () {
    return !!this.chr && !!this.dev && !!this.dev.gatt && this.dev.gatt.connected;
  };
  // Opens the device list (or reuses the device picked before) and subscribes.
  Tracker.prototype.connect = async function (bluetooth) {
    const dev = (this.dev && !this.dev.cable && this.dev) || await bluetooth.requestDevice({
      filters: NAMES.map(function (n) { return { name: n }; }).concat([{ services: [SERVICE] }]),
      optionalServices: [SERVICE],
    });
    return this.open(dev);
  };
  // The same link over a USB cable (Web Serial): the port picker, then the USB command mode.
  Tracker.prototype.connectCable = async function (serial) {
    if (this.connected()) this.dev.gatt.disconnect();
    return this.open(new CableDevice(await serial.requestPort()));
  };
  Tracker.prototype.open = async function (dev) {
    const self = this;
    const h = this.hooks;
    h.onState(false, "connecting to the Tracker");
    const server = await dev.gatt.connect();
    const svc = await server.getPrimaryService(SERVICE);
    const chr = {
      status: await svc.getCharacteristic(STATUS),
      commands: await svc.getCharacteristic(COMMANDS),
      data: await svc.getCharacteristic(DATA),
      unlock: await svc.getCharacteristic(UNLOCK),
      textlog: await svc.getCharacteristic(TEXTLOG).catch(function () { return null; }), // an older build has none
      profile: await svc.getCharacteristic(PROFILE).catch(function () { return null; }), // an older build has none
      verdict: await svc.getCharacteristic(VERDICT).catch(function () { return null; }), // an older build has none
    };
    chr.status.addEventListener("characteristicvaluechanged", function (ev) { h.onStatus(parseStatus(ev.target.value)); });
    chr.data.addEventListener("characteristicvaluechanged", function (ev) { h.onChunk(parseChunk(ev.target.value)); });
    await chr.status.startNotifications();
    await chr.data.startNotifications();
    if (chr.verdict && h.onVerdict) {
      // Only a notify is an answer: a read at connect is an old one, so it is not taken.
      chr.verdict.addEventListener("characteristicvaluechanged", function (ev) { h.onVerdict(parseVerdict(ev.target.value)); });
      await chr.verdict.startNotifications();
    }
    if (this.watched !== dev) {
      this.watched = dev;
      dev.addEventListener("gattserverdisconnected", function () {
        self.chr = null;
        h.onState(false, "Tracker disconnected");
      });
    }
    this.dev = dev;
    this.chr = chr;
    h.onState(true, "connected to " + (dev.name || "the Tracker"));
    h.onStatus(parseStatus(await chr.status.readValue()));
    if (h.onTextlog) {
      h.onTextlog(chr.textlog ? parseTextlog(await chr.textlog.readValue()) : { err: "this Tracker build has no text-log settings" });
    }
    // The flight profile's read, as bytes (flight_profile.js parses it), or null on a build with none.
    if (h.onProfile) h.onProfile(chr.profile ? bytesOf(await chr.profile.readValue()) : null);
    return this.command(OP.list, 0, 0);
  };
  // One write on the commands characteristic. Resolves "" when written, else the reason.
  Tracker.prototype.command = function (op, logId, offset) {
    if (!this.connected()) return Promise.resolve("not connected to the Tracker");
    const ch = this.chr.commands;
    const bytes = encodeCommand(op, logId, offset);
    const done = this.writing.then(function () {
      return ch.writeValueWithResponse ? ch.writeValueWithResponse(bytes) : ch.writeValue(bytes);
    }).then(function () { return ""; }, function (e) { return String(e.message || e); });
    this.writing = done;
    return done;
  };
  // One path's text-log setting; resolves the Tracker's answer (the parsed read) or {err}.
  Tracker.prototype.setTextlog = function (req) {
    if (!this.connected() || !this.chr.textlog) return Promise.resolve({ err: "not connected to the Tracker" });
    return exchangeTextlog(this.chr.textlog, req).catch(function (e) { return { err: String(e.message || e) }; });
  };
  // A judged write on characteristic which ("profile"): resolves the Tracker's answer (parse of the read) or {err}.
  Tracker.prototype.judged = function (which, body, parse, writeId) {
    if (!this.connected() || !this.chr[which]) return Promise.resolve({ err: "not connected to the Tracker" });
    return exchangeJudged(this.chr[which], body, parse, writeId).catch(function (e) { return { err: String(e.message || e) }; });
  };
  // The rocket-found unlock, straight to the Tracker; resolves with its one-byte answer.
  Tracker.prototype.unlock = function () {
    if (!this.connected()) return Promise.reject(new Error("not connected to the Tracker"));
    return exchangeUnlock(this.chr.unlock);
  };

  // ---- The cable: the USB command mode (proto/usb_frame.yaml; tracker/channels.md, The USB console) ----
  // The same characteristics over the Tracker's USB port, through Web Serial. A CableDevice looks like the Bluetooth
  // device to Tracker.open, so the status, the unlock and its confirm and answer are the same code over either link.
  // A USB frame is a link frame (the generated encodeLinkFrame and decodeLinkFrame). Its type is the channel (the
  // characteristic's UUID digit, 8aa1c00N) times 16 plus the op. The page numbers each request in seq, and the
  // board's answer carries it back. The board leaves the mode after idle_exit_ms with no frame, so the page reads the
  // status every keepalive_ms.
  const USB_CH = C.TABLE.enums.usb_channel.values;
  const USB_OP = C.TABLE.enums.usb_op.values;
  const CABLE_KEEPALIVE_MS = C.TABLE.constants.usb_frame.keepalive_ms.value;
  const CABLE_ANSWER_MS = 2000; // a read or write with no answer by then failed
  const CABLE_ENTER_MS = 3000; // the board's first status after `cmdmode`
  const CABLE_ENTER = "\r\ncmdmode\r\n"; // the console command that starts the mode

  // One frame as the board's wire bytes: {channel, op, seq, body} to a zero, then the link frame.
  function encodeUsbFrame(f) {
    const wire = C.encodeLinkFrame(f.channel * 16 + f.op, f.seq || 0, f.body ? bytesOf(f.body) : null);
    const out = new Uint8Array(wire.length + 1);
    out.set(wire, 1);
    return out;
  }
  // Bytes from the port into frames: push(bytes) returns the good frames as {channel, op, seq, body}; bad counts the
  // dropped candidates (console text before the mode, a cut frame, a bad CRC).
  function UsbReader() {
    this.buf = [];
    this.bad = 0;
  }
  UsbReader.prototype.push = function (bytes) {
    const got = [];
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] !== 0) { this.buf.push(bytes[i]); continue; }
      const cand = this.buf;
      this.buf = [];
      if (cand.length === 0) continue;
      try {
        const f = C.decodeLinkFrame(Uint8Array.from(cand));
        got.push({ channel: f.type >> 4, op: f.type & 15, seq: f.seq, body: f.payload });
      } catch (e) { this.bad++; }
    }
    return got;
  };

  // One characteristic over the cable, shaped like a Web Bluetooth one for Tracker.open.
  function CableChar(dev, channel) {
    this.dev = dev;
    this.channel = channel;
    this.value = null;
    this.listeners = [];
  }
  CableChar.prototype.readValue = function () {
    return this.dev.ask(this.channel, USB_OP.read, null, USB_OP.value);
  };
  CableChar.prototype.writeValueWithResponse = function (bytes) {
    return this.dev.ask(this.channel, USB_OP.write, bytes, USB_OP.written).then(function () {});
  };
  CableChar.prototype.writeValue = CableChar.prototype.writeValueWithResponse;
  CableChar.prototype.startNotifications = function () { return Promise.resolve(this); };
  CableChar.prototype.addEventListener = function (kind, fn) {
    if (kind === "characteristicvaluechanged") this.listeners.push(fn);
  };

  // The Tracker over a USB cable: port is a Web Serial port (navigator.serial.requestPort()). opts.every and
  // opts.enterMs stand in for the clock in tests.
  function CableDevice(port, opts) {
    const self = this;
    this.port = port;
    this.name = "Tracker (cable)";
    this.cable = true;
    this.reader = new UsbReader();
    this.waiting = {}; // seq -> {want, done, fail, timer}
    this.seq = 0;
    this.chars = {};
    this.onDrop = [];
    this.timer = null;
    this.writer = null;
    this.opts = opts || {};
    this.gatt = {
      connected: false,
      connect: function () { return self.start().then(function () { return self.server(); }); },
      disconnect: function () { self.stop(true); },
    };
  }
  CableDevice.prototype.addEventListener = function (kind, fn) {
    if (kind === "gattserverdisconnected") this.onDrop.push(fn);
  };
  CableDevice.prototype.server = function () {
    const self = this;
    const served = [USB_CH.status, USB_CH.commands, USB_CH.data, USB_CH.unlock];
    return {
      getPrimaryService: function () {
        return Promise.resolve({
          getCharacteristic: function (uuid) {
            const ch = parseInt(String(uuid).slice(7, 8), 16);
            // The flight profile and the text-log settings are not carried over the cable yet: as a build with none.
            if (served.indexOf(ch) < 0) return Promise.reject(new Error("not over the cable"));
            if (!self.chars[ch]) self.chars[ch] = new CableChar(self, ch);
            return Promise.resolve(self.chars[ch]);
          },
        });
      },
    };
  };
  // One request, numbered; resolves with the answer's body as a DataView when its op is want, rejects on refused or
  // no answer.
  CableDevice.prototype.ask = function (channel, op, body, want) {
    const self = this;
    if (!this.gatt.connected) return Promise.reject(new Error("not connected to the Tracker"));
    const seq = this.seq = (this.seq + 1) & 0xFFFF;
    return new Promise(function (done, fail) {
      const w = { want: want, done: done, fail: fail };
      w.timer = setTimeout(function () { delete self.waiting[seq]; fail(new Error("no answer over the cable")); }, CABLE_ANSWER_MS);
      self.waiting[seq] = w;
      Promise.resolve(self.writer.write(encodeUsbFrame({ channel: channel, op: op, seq: seq, body: body })))
        .catch(function (e) { clearTimeout(w.timer); delete self.waiting[seq]; fail(e); });
    });
  };
  // One frame from the board: a notify goes to the characteristic's listeners; any other answers its request by seq.
  CableDevice.prototype.take = function (f) {
    const dv = viewOf(f.body);
    if (f.op === USB_OP.notify) {
      if (f.channel === USB_CH.status && this.entered) { const e = this.entered; this.entered = null; e(); }
      const c = this.chars[f.channel];
      if (c) { c.value = dv; c.listeners.forEach(function (fn) { fn({ target: c }); }); }
      return;
    }
    const w = this.waiting[f.seq];
    if (!w) return;
    clearTimeout(w.timer);
    delete this.waiting[f.seq];
    if (f.op === w.want) w.done(dv);
    else w.fail(new Error(f.op === USB_OP.refused ? "not carried over the cable" : "unexpected answer over the cable"));
  };
  // Open the port, type `cmdmode`, and wait for the board's first status.
  CableDevice.prototype.start = async function () {
    const self = this;
    await this.port.open({ baudRate: 115200 });
    this.writer = this.port.writable.getWriter();
    this.gatt.connected = true;
    const entered = new Promise(function (done, fail) {
      self.entered = done;
      setTimeout(function () { fail(new Error("the Tracker did not start command mode (an older build?)")); }, self.opts.enterMs || CABLE_ENTER_MS);
    });
    this.pump();
    await this.writer.write(new TextEncoder().encode(CABLE_ENTER));
    try { await entered; } catch (e) { this.stop(false); throw e; }
    const every = this.opts.every || setInterval;
    this.timer = every(function () {
      if (self.gatt.connected) self.ask(USB_CH.status, USB_OP.read, null, USB_OP.value).catch(function () {});
    }, CABLE_KEEPALIVE_MS);
  };
  CableDevice.prototype.pump = async function () {
    const r = this.port.readable.getReader();
    this.rd = r;
    try {
      for (;;) {
        const got = await r.read();
        if (got.done) break;
        this.reader.push(got.value).forEach(this.take.bind(this));
      }
    } catch (e) { /* the cable was pulled */ }
    this.stop(false);
  };
  // Leave the mode (exit, when asked and still up) and close the port; the page sees the link drop.
  CableDevice.prototype.stop = function (exit) {
    if (!this.gatt.connected) return;
    const self = this;
    this.gatt.connected = false;
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    Object.keys(this.waiting).forEach(function (seq) {
      const w = self.waiting[seq];
      delete self.waiting[seq];
      clearTimeout(w.timer);
      w.fail(new Error("Tracker disconnected"));
    });
    const seq = this.seq = (this.seq + 1) & 0xFFFF;
    const bye = exit ? Promise.resolve(this.writer.write(encodeUsbFrame({ channel: USB_CH.mode, op: USB_OP.exit, seq: seq }))).catch(function () {}) : Promise.resolve();
    bye.then(function () {
      try { self.writer.releaseLock(); } catch (e) { /* closed */ }
      try { if (self.rd) self.rd.cancel(); } catch (e) { /* closed */ }
      return self.port.close();
    }).catch(function () {});
    this.onDrop.forEach(function (fn) { fn(); });
  };

  // The page's copy of one log. The Tracker's last mark ends a copy (done). The listed size is the room the log
  // takes, a little more than the file, so it only bounds progress (channels.md, Transfer and resume; #1156). The
  // end is the log's own (whole) when the log was closed as the send was asked; an open log sends a snapshot of what
  // is written then, and Download again fetches the rest.
  function Receiver(logId, sizeBytes) {
    this.logId = logId >>> 0;
    this.sizeBytes = sizeBytes;
    this.offset = 0;
    this.parts = [];
    this.done = false;
    this.whole = false;
    this.closedAsked = false; // the log was closed when the running send was asked
    this.corrupt = false;
    this.truncated = false;
  }

  Receiver.prototype.accept = function (chunk) {
    if (chunk.err) return { ok: false, reason: chunk.err };
    if (crc32(chunk.payload) !== chunk.crc) return { ok: false, reason: "crc" };
    if (chunk.logId !== this.logId) return { ok: false, reason: "log" };
    if (chunk.offset + chunk.payload.length === this.offset) return { ok: true, duplicate: true };
    if (chunk.offset !== this.offset) return { ok: false, reason: "offset" };
    this.parts.push(new Uint8Array(chunk.payload));
    this.offset += chunk.payload.length;
    if (chunk.flags & CHUNK_FLAG.corrupt) this.corrupt = true;
    if (chunk.flags & CHUNK_FLAG.truncated) this.truncated = true;
    if (chunk.flags & CHUNK_FLAG.last) {
      this.done = true;
      this.whole = this.closedAsked;
    }
    return { ok: true };
  };

  Receiver.prototype.bytes = function () {
    const out = new Uint8Array(this.offset);
    let at = 0;
    this.parts.forEach(function (part) {
      out.set(part, at);
      at += part.length;
    });
    return out;
  };

  // The offload name in a log (proto/log_record.yaml, log_name), the last one that holds: 1..46 bytes from
  // the file-name set. The page saves the file under it, so a byte outside the set refuses the name.
  const LOG_NAME_MAX = 46;
  function nameChar(c) {
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;
  }
  function nameOf(records) {
    let found = "";
    records.forEach(function (r) {
      if (r.name !== "log_name" || !r.values) return;
      const n = r.values.name_len;
      if (n < 1 || n > LOG_NAME_MAX) return;
      const chars = r.values.name.slice(0, n);
      if (chars.every(nameChar)) found = String.fromCharCode.apply(null, chars);
    });
    return found;
  }

  // The flight review page's address for a log held in this page's memory (a blob: address).
  function reviewAddress(blobUrl) {
    return "flight_review.html#" + blobUrl;
  }

  function saveFile(name, bytes) {
    const blob = new Blob([bytes], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }

  // GPS time starts 1980-01-06 UTC and does not step at leap seconds; UTC is 18 s behind it since 2017.
  // The page is the one place GPS time becomes UTC (DESIGN.md, Time).
  const GPS_EPOCH_MS = Date.UTC(1980, 0, 6);
  const GPS_LEAP_S = 18;
  const US_PER_MS = 1000n;
  const PER_BILLION = 1000000000n;
  const BOOT_STEP_US = 1000000n; // a restart sets record time back by more than this (flight_log.js)
  const TIME_MODEL_VALID = 1; // proto/topics/time_model.yaml, flags bit 0

  // A log's GPS start from the page's copy of it, for a log the Tracker lists without one because it
  // resumed after a reboot (#592; DESIGN.md, Time: conversion to GPS time happens
  // when the log is read). The flight header's board time, converted with the newest valid time model
  // the opening boot recorded, as storage converts it (timemodel::gps_us). The opening boot ends where
  // record time steps back. null when the copy holds no header yet, or that boot recorded no valid
  // model. M: the generated codec (proto/gen/htg4_msg.js), the browser's HTG4Msg by default.
  function startInLog(bytes, M) {
    if (!bytes || bytes.length === 0) return null;
    return startOf(codec(M).decodeLog(bytes).records);
  }
  function startOf(records) {
    let start = null;
    let prev = null;
    let model = null;
    for (const r of records) {
      if (start === null) {
        if (r.name === "flight_header") start = prev = r.t_us;
        continue;
      }
      if (r.t_us < prev - BOOT_STEP_US) break;
      prev = r.t_us;
      if (r.name === "time_model" && r.values && (r.values.flags & TIME_MODEL_VALID) !== 0) model = r.values;
    }
    if (start === null || model === null) return null;
    const rate = BigInt(model.rate_ppb);
    const drift = (start / PER_BILLION) * rate + ((start % PER_BILLION) * rate) / PER_BILLION;
    return start + BigInt(model.gps_offset_us) + drift;
  }

  // The saved file's name (#621; DESIGN.md, Time: the page is the one place GPS time
  // becomes UTC). The log's GPS start, read from the copy (startInLog), gives YYYYMMDD-HHMMSSZ-<board>.
  // A copy with no start keeps the name the board wrote when the log opened (boot-NNNNNN-<board>), and
  // without that the log id. M: the generated codec, the browser's HTG4Msg by default.
  function fileName(logId, bytes, M) {
    const records = bytes && bytes.length ? codec(M).decodeLog(bytes).records : [];
    const named = nameOf(records);
    const us = startOf(records);
    const board = /^boot-\d+-(.+?)(-\d+)?$/.exec(named);
    if (us !== null && board) {
      const d = new Date(GPS_EPOCH_MS + Number(us / US_PER_MS) - GPS_LEAP_S * 1000);
      const p = function (n, w) { return String(n).padStart(w, "0"); };
      return p(d.getUTCFullYear(), 4) + p(d.getUTCMonth() + 1, 2) + p(d.getUTCDate(), 2) + "-" + p(d.getUTCHours(), 2) +
        p(d.getUTCMinutes(), 2) + p(d.getUTCSeconds(), 2) + "Z-" + board[1] + ".bin";
    }
    if (named) return named + ".bin";
    let hex = (logId >>> 0).toString(16);
    while (hex.length < 8) hex = "0" + hex;
    return "htg4-log-" + hex + ".bin";
  }

  function esc(t) {
    return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
  }

  // The Tracker's log download as the page shows it (WEB.md, Bench tab; channels.md, Log download): the
  // status and the list from the Tracker, and the page's copy of each log it has received. The page
  // decides nothing about the log; storage judges confirm and discard. opts: timeZone, locale (tests).
  function Session(opts) {
    this.timeZone = opts && opts.timeZone;
    this.locale = opts && opts.locale;
    this.msg = opts && opts.msg; // the generated codec, for a start read from the copy (startInLog)
    this.starts = {}; // log id -> {offset, us}: the start read from the copy at that many bytes
    this.status = null;
    this.up = false;
    this.state = "not connected";
    this.copies = {}; // log id -> Receiver
    this.saved = {}; // log id -> bytes saved to the phone
    this.asked = 0; // the log a send runs for, until the copy has the last mark, it is stopped or refused, or a send brings nothing
    this.askedFrom = 0; // the copy's offset when that send was asked
    this.boardSending = false; // the status has reported SENDING since this ask
    this.note = "";
    this.err = "";
    this.requested = null; // {op, logId}: the confirm or discard sent and not yet answered
    this.verdicts = {}; // log id -> the words of storage's last verdict on it
    this.textlog = null; // the Tracker's last text-log read (parseTextlog), or {err}
    this.textDraft = {}; // path index -> what the controls hold before Set; the page's only text-log state
    this.textNote = ""; // the Tracker's answer to the last Set
    this.writeId = (Date.now() >>> 0) || 1; // names each text-log write; the read answers with it
  }
  Session.prototype.setLink = function (up, text) {
    this.up = up;
    this.state = text;
    if (!up) {
      this.asked = 0;
      this.boardSending = false;
      this.requested = null;
      this.textlog = null;
      this.textNote = "";
    }
  };
  // Storage's verdict, notified for each confirm or discard. It answers the request this page sent when its op and
  // log match; any other (a request from the console, a late one) is not shown. A refusal changes nothing, so this
  // is the only answer the page gets to it.
  Session.prototype.onVerdict = function (v) {
    if (v.err) {
      this.err = "Tracker verdict not read: " + v.err;
      return;
    }
    const r = this.requested;
    if (!r || r.logId !== v.logId || r.op !== v.op) return;
    this.requested = null;
    this.note = ""; // "sent" is old news: the row has the answer
    this.verdicts[v.logId] = verdictText(v.verdict);
    if (v.verdict !== VERDICT_DISCARDING) this.discarding = 0;
  };
  // The Tracker's text-log read, at connect and after each Set. The controls show it until the user edits them.
  Session.prototype.onTextlog = function (p) {
    this.textlog = p;
    if (!p.err) this.textDraft = {};
  };
  // A control changed: kept as the draft, no redraw (the page re-renders only when the HTML changes).
  Session.prototype.textlogEdit = function (path, field, value) {
    const d = this.textDraft[path] || (this.textDraft[path] = {});
    d[field] = value;
  };
  // What a path's controls show: the draft over the Tracker's setting.
  Session.prototype.textlogShown = function (path) {
    const have = this.textlog && !this.textlog.err ? this.textlog.paths[path] : null;
    const d = this.textDraft[path] || {};
    return {
      enabled: d.enabled !== undefined ? d.enabled : have ? have.enabled : false,
      level: d.level !== undefined ? d.level : have ? have.level : 0,
      rate: d.rate !== undefined ? d.rate : have ? have.rate : 0,
      burst: d.burst !== undefined ? d.burst : have ? have.burst : 0,
    };
  };
  // Set on one path: the write to send, or null (and a note) when a number is not a whole byte count.
  Session.prototype.textlogSet = function (path) {
    const v = this.textlogShown(path);
    const rate = Number(v.rate);
    const burst = Number(v.burst);
    const whole = function (n) { return Number.isInteger(n) && n >= 0 && n <= 0xffffffff; };
    if (!(path >= 0 && path < TEXTLOG_PATHS.length) || !whole(rate) || !whole(burst)) {
      this.textNote = "Byte budget: whole numbers of bytes, per second and for a burst.";
      return null;
    }
    this.writeId = (this.writeId + 1) >>> 0 || 1;
    this.textNote = "";
    return { writeId: this.writeId, path: path, level: Number(v.level), enabled: !!v.enabled, rate: rate, burst: burst };
  };
  // The Tracker's answer to a Set: its line, and the settings it now holds.
  Session.prototype.textlogAnswered = function (p) {
    this.textNote = textlogAnswerText(p);
    if (!p.err) this.onTextlog(p);
  };
  Session.prototype.say = function (text) {
    this.note = text;
    if (typeof console !== "undefined" && console.log) console.log("log download: " + text);
  };
  Session.prototype.entry = function (logId) {
    const logs = this.status ? this.status.logs : [];
    return logs.find(function (l) { return l.logId === logId; }) || null;
  };
  Session.prototype.onStatus = function (st) {
    if (st.err || st.version !== VERSION) {
      this.err = "Tracker status not read: " + (st.err || "version " + st.version);
      return null;
    }
    this.err = "";
    this.status = st;
    // A discard storage accepted ends with the log leaving the list; a refusal changes nothing, so no status follows
    // it, and the row shows storage's verdict instead (onVerdict, #1077).
    if (this.discarding && !st.logs.some(function (l) { return l.logId === this.discarding; }, this)) {
      this.note = "Log " + this.discarding + " discarded by the Tracker";
      this.discarding = 0;
    }
    // The copy's progress is shown against the listed size; the last mark, not the size, ends it.
    const self = this;
    st.logs.forEach(function (l) {
      const r = self.copies[l.logId];
      if (r) r.sizeBytes = l.sizeBytes;
    });
    const sendingNow = (st.flags & STATUS_SENDING) !== 0;
    if (st.flags & STATUS_FAILED) {
      this.asked = 0;
      this.boardSending = false;
      return null;
    }
    if (sendingNow) {
      if (this.asked) this.boardSending = true;
      return null;
    }
    // A status from before the send starts has SENDING off. It must not end the ask (#760).
    if (!this.asked || !this.boardSending) return null;
    // The send ended before the last mark (a dropped notify, a read that timed out). Ask again only when it brought
    // something: a send that brings nothing would bring nothing again, so it stops and says so (#1156).
    this.boardSending = false;
    const r = this.copies[this.asked];
    if (r.offset > this.askedFrom) {
      this.say("the Tracker stopped at byte " + r.offset + " of about " + r.sizeBytes + ", asking again from there");
      return this.ask(r);
    }
    this.asked = 0;
    this.say("the Tracker's send of log " + r.logId + " ended with nothing new after byte " + r.offset + "; tap to ask again");
    return null;
  };
  // One send of the copy's log from its last good byte. Whether the log is closed now says whether its last mark will
  // be the log's own end or a snapshot's.
  Session.prototype.ask = function (r) {
    const l = this.entry(r.logId);
    r.closedAsked = !!l && !l.open;
    r.done = false;
    r.whole = false;
    this.asked = r.logId;
    this.askedFrom = r.offset;
    this.boardSending = false;
    return { op: OP.send, logId: r.logId, offset: r.offset };
  };
  // Send log X from byte N: from the start, or from where the page's copy stopped (resume after a drop).
  // Returns the command to write, or null.
  Session.prototype.download = function (logId) {
    const l = this.entry(logId);
    if (!l) return null;
    let r = this.copies[logId];
    if (!r) r = this.copies[logId] = new Receiver(logId, l.sizeBytes);
    this.note = "";
    return this.ask(r);
  };
  Session.prototype.stop = function () {
    this.asked = 0;
    this.boardSending = false;
    return { op: OP.stop, logId: 0, offset: 0 };
  };
  // An automatic re-ask (after a mid-copy status stop, or a bad chunk) whose write dies: the page
  // is no longer downloading. Keep the copy so Resume can continue from the last good byte.
  Session.prototype.reaskFailed = function (err) {
    this.asked = 0;
    this.boardSending = false;
    this.say("the download stopped" + (err ? ": " + err : ""));
  };
  // A commands write that died. A SEND (user-tapped Download/Resume, or an automatic re-ask)
  // must leave the page stopped so Resume can continue; other ops just show the write error.
  Session.prototype.commandFailed = function (cmd, err) {
    if (cmd && cmd.op === OP.send) {
      this.reaskFailed(err);
      return;
    }
    this.err = "write failed: " + err;
  };
  // A data chunk. Returns a command to write when the page must ask again from its last good offset
  // (a failed CRC or a gap), else null. A chunk that is dropped says why, on the page and on the console.
  Session.prototype.onChunk = function (chunk) {
    const r = this.copies[this.asked];
    if (!r) {
      this.say("dropped a chunk" + (chunk.err ? ": " + chunk.err : " of log " + (chunk.logId >>> 0) + " at byte " + (chunk.offset >>> 0)) +
        ": no download is asked");
      return null;
    }
    if (!chunk.err && (chunk.logId >>> 0) !== r.logId) {
      this.say("dropped a chunk of log " + (chunk.logId >>> 0) + ": the download asked for log " + r.logId);
      return null;
    }
    const got = r.accept(chunk);
    if (got.ok) {
      this.note = "";
      if (r.done) {
        this.asked = 0;
        this.boardSending = false;
      }
      return null;
    }
    this.say((chunk.err ? "dropped a chunk: " + chunk.err : "chunk " + got.reason) + " at byte " + r.offset + ", asking again from there");
    return this.ask(r);
  };
  // A full, checked copy: a closed log up to its last mark, each chunk through its CRC (WEB.md).
  Session.prototype.checked = function (logId) {
    const l = this.entry(logId);
    const r = this.copies[logId];
    return !!l && !!r && !l.open && r.done && r.whole;
  };
  // Clear appears only for a checked copy that is saved to the phone.
  Session.prototype.canClear = function (logId) {
    const r = this.copies[logId];
    return this.checked(logId) && this.saved[logId] === r.offset;
  };
  Session.prototype.clear = function (logId) {
    if (!this.canClear(logId)) return null;
    this.note = "Clear sent for log " + logId + "; the Tracker clears it on the ground, disarmed";
    this.requested = { op: VERDICT_OP.confirm, logId: logId };
    delete this.verdicts[logId];
    return { op: OP.confirm, logId: logId, offset: 0 };
  };
  // Discard without download. The page asks first (discardText); this is the command after a yes.
  Session.prototype.discard = function (logId) {
    if (!this.entry(logId)) return null;
    delete this.copies[logId];
    delete this.saved[logId];
    delete this.starts[logId];
    this.note = "Discard sent for log " + logId;
    this.discarding = logId;
    this.requested = { op: VERDICT_OP.discard, logId: logId };
    delete this.verdicts[logId];
    return { op: OP.discard, logId: logId, offset: 0 };
  };
  Session.prototype.markSaved = function (logId) {
    const r = this.copies[logId];
    if (r) this.saved[logId] = r.offset;
  };
  // The GPS start read from the page's copy of a log, read again only when the copy has grown.
  Session.prototype.copyStart = function (logId) {
    const r = this.copies[logId];
    if (!r || r.offset === 0) return null;
    const seen = this.starts[logId];
    if (seen && seen.offset === r.offset) return seen.us;
    const us = startInLog(r.bytes(), this.msg);
    this.starts[logId] = { offset: r.offset, us: us };
    return us;
  };
  // A log's start: GPS time shown in the phone's local time once the rocket had a fix, otherwise time
  // since boot. Storage gives no start for a log that resumed after a reboot; the page reads it from
  // its copy after download (#592).
  Session.prototype.startText = function (l, nowMs) {
    let us = l.startUs;
    let gps = l.gpsTime;
    if (us === 0n) {
      us = this.copyStart(l.logId);
      if (us === null) return this.checked(l.logId) ? "start time not in the log: no GPS time before the reboot" : "start time after download";
      gps = true;
    }
    const ms = Number(us / US_PER_MS);
    if (!gps) return "started " + Math.round(ms / 60000) + " min after boot";
    const utc = GPS_EPOCH_MS + ms - GPS_LEAP_S * 1000;
    const day = { year: "numeric", month: "numeric", day: "numeric", timeZone: this.timeZone };
    const same = new Intl.DateTimeFormat(this.locale, day).format(utc) === new Intl.DateTimeFormat(this.locale, day).format(nowMs);
    const o = { hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone: this.timeZone };
    if (!same) {
      o.month = "short";
      o.day = "numeric";
    }
    return "started " + new Intl.DateTimeFormat(this.locale, o).format(utc);
  };
  Session.prototype.copyText = function (logId) {
    const r = this.copies[logId];
    if (!r) return "";
    const dmg = r.corrupt || r.truncated ? ", the log has a damaged record" : "";
    if (this.checked(logId)) return "full copy, checked" + (this.saved[logId] === r.offset ? ", saved" : ", not saved yet") + dmg;
    if (this.asked === logId) return "downloading " + r.offset + " of about " + r.sizeBytes + " bytes" + dmg;
    if (r.done) {
      const l = this.entry(logId);
      return "a snapshot of " + r.offset + " bytes; " + (l && l.open ? "the log is still being written" : "the log has closed since") +
        ", so Download the rest fetches what was written after" + dmg;
    }
    return "have " + r.offset + " of about " + r.sizeBytes + " bytes" + dmg;
  };
  // Forget all but this one: the command after a yes, then the Tracker's write answer.
  Session.prototype.forgetOthers = function () {
    this.note = "";
    this.err = "";
    return { op: OP.forget_others, logId: 0, offset: 0 };
  };
  Session.prototype.forgotOthers = function (err) {
    if (err) this.err = "Forget other phones not sent: " + err;
    else this.note = "Other phones forgotten on the Tracker. This phone stays paired.";
  };
  // The Bench tab's text-log card (WEB.md, Bench tab): each path's on/off, level and byte budget, one Set each.
  // The Tracker's text logger judges the change; the page shows its answer and whether it is locked.
  Session.prototype.textlogHtml = function () {
    const t = this.textlog;
    let out = '<h2>Text logs</h2>';
    if (!t) return out + '<p class="note">Reading the text-log settings.</p>';
    if (t.err) return out + '<p class="note bad">' + esc(t.err) + "</p>";
    out += '<div class="card">';
    if (t.locked) {
      out += '<p class="note bad">Locked: the Tracker refuses text-log changes from arm until the rocket is unlocked.</p>';
    }
    for (let i = 0; i < TEXTLOG_PATHS.length; i++) {
      const v = this.textlogShown(i);
      const id = ' data-path="' + i + '"';
      const levels = TEXTLOG_LEVELS.map(function (name, n) {
        return '<option value="' + n + '"' + (Number(v.level) === n ? " selected" : "") + ">" + name + "</option>";
      }).join("");
      out += '<div class="tl"><div class="row"><span class="k">' + esc(TEXTLOG_PATHS[i]) + '</span><span class="v">' +
        (t.paths[i].enabled ? "on" : "off") + ", " + TEXTLOG_LEVELS[t.paths[i].level] + ", " + t.paths[i].rate + " B/s, burst " +
        t.paths[i].burst + " B</span></div>" +
        '<div class="btns tlset"><label><input type="checkbox" data-tl="enabled"' + id + (v.enabled ? " checked" : "") + "> on</label>" +
        '<label>level <select data-tl="level"' + id + ">" + levels + "</select></label>" +
        '<label>B/s <input type="number" min="0" step="1" inputmode="numeric" data-tl="rate"' + id + ' value="' + esc(v.rate) + '"></label>' +
        '<label>burst B <input type="number" min="0" step="1" inputmode="numeric" data-tl="burst"' + id + ' value="' + esc(v.burst) + '"></label>' +
        '<button type="button" data-tl="set"' + id + ">Set</button></div></div>";
    }
    out += "</div>";
    return out + (this.textNote ? '<p class="note">' + esc(this.textNote) + "</p>" : "");
  };
  // The Bench tab's Tracker card as HTML. Buttons carry data-log (the action) and data-id (the log); the
  // bond button carries data-bond.
  Session.prototype.html = function (nowMs) {
    const self = this;
    const btn = function (act, id, label, cls) {
      return '<button type="button"' + (cls ? ' class="' + cls + '"' : "") + ' data-log="' + act + '" data-id="' + id + '">' + esc(label) + "</button>";
    };
    let out = '<h2>Tracker logs</h2><div class="card"><div class="row"><span class="k">Tracker</span><span class="v">' + esc(this.state) + "</span></div>";
    const st = this.status;
    if (st && this.up) {
      out += roomLines(st).map(function (x) {
        return '<div class="row"><span class="k">' + esc(x.k) + '</span><span class="v' + (x.kind ? " v-" + x.kind : "") + '">' + esc(x.text) + "</span></div>";
      }).join("");
    }
    out += "</div>";
    if (!this.up) {
      return out + '<div class="btns">' + btn("connect", 0, "Connect Tracker") + btn("cable", 0, "Connect by cable") + "</div>" +
        '<p class="note">A second Bluetooth link, to the rocket itself: on the pad while safe, or in Retrieval after Turn on rocket Bluetooth. ' +
        "By cable: a USB cable from a computer running Chrome to the Tracker; no Bluetooth or Find needed.</p>";
    }
    out += statusReasons(st ? st.flags : 0).map(function (t) { return '<p class="note bad">' + esc(t) + "</p>"; }).join("");
    const bonds = '<h2>Paired phones</h2><div class="btns"><button type="button" class="refuse" data-bond="forget">Forget other phones</button></div>';
    const tail = (this.note ? '<p class="note">' + esc(this.note) + "</p>" : "") + (this.err ? '<p class="note bad">' + esc(this.err) + "</p>" : "") + this.textlogHtml() + bonds;
    if (!st || st.logs.length === 0) return out + '<p class="note">No log on the Tracker.</p>' + tail;
    out += st.logs.map(function (l, i) {
      const r = self.copies[l.logId];
      const busy = self.asked === l.logId;
      const label = !r || !r.offset ? "Download" : r.done ? "Download the rest" : "Resume from byte " + r.offset;
      // A snapshot of an open log that has not grown past it has nothing more to fetch yet.
      const more = !r || !r.done || !l.open || l.sizeBytes > r.offset;
      let acts = busy ? btn("stop", l.logId, "Stop") : (r && self.checked(l.logId)) || !more ? "" : btn("download", l.logId, label);
      if (r && r.offset) acts += btn("save", l.logId, "Save file") + btn("view", l.logId, "View flight");
      if (self.canClear(l.logId)) acts += btn("clear", l.logId, "Clear");
      if (!busy && canDiscard(l)) acts += btn("discard", l.logId, "Discard without download", "refuse");
      return '<div class="log' + (i === 0 ? " newest" : "") + '"><div class="row"><span class="k">Log ' + l.logId + (i === 0 ? ", newest" : "") +
        '</span><span class="v">' + (l.open ? "open, still being written" : closeText(l.closeReason)) + ", " + sizeText(l.sizeBytes) + "</span></div>" +
        '<div class="row"><span class="k">Kind</span><span class="v">' + (l.flight ? "flight log" : "pad log") + "</span></div>" +
        '<div class="row"><span class="k">Start</span><span class="v">' + esc(self.startText(l, nowMs)) + "</span></div>" +
        (r ? '<div class="row"><span class="k">This phone</span><span class="v">' + esc(self.copyText(l.logId)) + "</span></div>" : "") +
        (self.verdicts[l.logId] ? '<div class="row"><span class="k">Answer</span><span class="v">' + esc(self.verdicts[l.logId]) + "</span></div>" : "") +
        '<div class="btns">' + acts + "</div></div>";
    }).join("");
    return out + tail;
  };

  // The page's wiring: the Bench tab's Tracker card in region el, redrawn on each change. ask(text)
  // is the browser's confirm; onLink(up) tells the control page the Tracker link changed; more.onProfile(bytes)
  // gets the flight profile's read at each connect (flight_profile.js).
  function bind(el, onLink, more) {
    const session = new Session();
    let shown = "";
    const draw = function () {
      const h = session.html(Date.now());
      if (h !== shown) PagePatch.patch(el, shown = h); // in place: a field keeps its focus and text (#1198)
    };
    const askAgain = function (cmd) {
      if (!cmd) return;
      tracker.command(cmd.op, cmd.logId, cmd.offset).then(function (err) {
        if (err) session.commandFailed(cmd, err);
        draw();
      });
    };
    const tracker = new Tracker({
      onStatus: function (st) {
        askAgain(session.onStatus(st));
        draw();
      },
      onChunk: function (c) {
        askAgain(session.onChunk(c));
        draw();
      },
      onState: function (up, text) { session.setLink(up, text); if (onLink) onLink(up); draw(); },
      onTextlog: function (p) { session.onTextlog(p); draw(); },
      onVerdict: function (v) { session.onVerdict(v); draw(); },
      onProfile: more && more.onProfile,
    });
    const run = function (cmd) {
      if (!cmd) return;
      tracker.command(cmd.op, cmd.logId, cmd.offset).then(function (err) {
        if (err) session.commandFailed(cmd, err);
        draw();
      });
    };
    // A text-log control edited: held as the draft. A redraw patches the card and leaves the focused field alone.
    const edited = function (ev) {
      const c = ev.target.closest && ev.target.closest("[data-tl]");
      if (!c || c.dataset.tl === "set") return;
      session.textlogEdit(Number(c.dataset.path), c.dataset.tl, c.type === "checkbox" ? c.checked : c.value);
    };
    el.addEventListener("input", edited);
    el.addEventListener("change", edited);
    el.addEventListener("click", function (ev) {
      const set = ev.target.closest("button[data-tl]");
      if (set) {
        const req = session.textlogSet(Number(set.dataset.path));
        if (req) tracker.setTextlog(req).then(function (p) { session.textlogAnswered(p); draw(); });
        draw();
        return;
      }
      if (ev.target.closest("button[data-bond]")) {
        if (window.confirm(forgetOthersText())) {
          const cmd = session.forgetOthers();
          tracker.command(cmd.op, cmd.logId, cmd.offset).then(function (err) { session.forgotOthers(err); draw(); });
        }
        return;
      }
      const b = ev.target.closest("button[data-log]");
      if (!b) return;
      const id = Number(b.dataset.id);
      const act = b.dataset.log;
      if (act === "connect") {
        if (!navigator.bluetooth) session.setLink(false, "no Web Bluetooth (need Chrome, HTTPS)");
        else tracker.connect(navigator.bluetooth).catch(function (e) { session.setLink(false, String(e.message || e)); draw(); });
      } else if (act === "cable") {
        if (!navigator.serial) session.setLink(false, "no Web Serial (need Chrome on a computer)");
        else tracker.connectCable(navigator.serial).catch(function (e) { session.setLink(false, String(e.message || e)); draw(); });
      } else if (act === "download") run(session.download(id));
      else if (act === "stop") run(session.stop());
      else if (act === "clear") run(session.clear(id));
      else if (act === "discard") {
        if (window.confirm(discardText(id))) run(session.discard(id));
      } else if (act === "save" || act === "view") {
        const r = session.copies[id];
        if (!r) return;
        if (act === "save") {
          saveFile(fileName(id, r.bytes(), session.msg), r.bytes());
          session.markSaved(id);
        } else {
          // The flight review page reads the bytes from this page's memory; nothing is stored or uploaded.
          window.open(reviewAddress(URL.createObjectURL(new Blob([r.bytes()], { type: "application/octet-stream" }))), "_blank");
        }
      }
      draw();
    });
    draw();
    return { session: session, tracker: tracker, draw: draw };
  }

  const LogDownload = {
    DEVICE_NAME: DEVICE_NAME,
    SERVICE: SERVICE,
    STATUS: STATUS,
    COMMANDS: COMMANDS,
    DATA: DATA,
    UNLOCK: UNLOCK,
    VERDICT: VERDICT,
    UNLOCK_VALUE: UNLOCK_VALUE,
    TEXTLOG: TEXTLOG,
    TEXTLOG_BYTES: TEXTLOG_BYTES,
    PROFILE: PROFILE,
    exchangeJudged: exchangeJudged,
    parseTextlog: parseTextlog,
    encodeTextlogWrite: encodeTextlogWrite,
    exchangeTextlog: exchangeTextlog,
    textlogAnswerText: textlogAnswerText,
    reviewAddress: reviewAddress,
    exchangeUnlock: exchangeUnlock,
    CABLE_KEEPALIVE_MS: CABLE_KEEPALIVE_MS,
    encodeUsbFrame: encodeUsbFrame,
    UsbReader: UsbReader,
    CableDevice: CableDevice,
    Tracker: Tracker,
    Session: Session,
    statusReasons: statusReasons,
    roomLines: roomLines,
    PAYLOAD_MAX: PAYLOAD_MAX,
    MTU_PREFERRED: MTU_PREFERRED,
    VERSION: VERSION,
    parseStatus: parseStatus,
    parseChunk: parseChunk,
    encodeCommand: encodeCommand,
    encodeChunk: encodeChunk,
    Receiver: Receiver,
    startInLog: startInLog,
    fileName: fileName,
    confirmText: confirmText,
    discardText: discardText,
    parseVerdict: parseVerdict,
    verdictText: verdictText,
    closeText: closeText,
    canDiscard: canDiscard,
    forgetOthersText: forgetOthersText,
    bind: bind,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = LogDownload;
  if (typeof globalThis !== "undefined") globalThis.LogDownload = LogDownload;
})();
