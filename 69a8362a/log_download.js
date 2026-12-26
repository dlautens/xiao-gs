/* The Tracker side of the phone page (docs/design/web/WEB.md; tracker/channels.md, Log download; #265): one
 * Bluetooth link to the Tracker (Tracker) for the log download and the rocket-found unlock, and the
 * download as the page shows it (Session). Separate from the ground station link in gs_envelope.js.
 * Wire layout is proto/trk_ble_command.yaml, trk_ble_chunk.yaml and trk_ble_status.yaml (the status states the
 * Tracker's protocol fingerprint, and the generated decoder refuses another protocol's;
 * storage's verdict on a mark copied or delete is trk_ble_verdict.yaml;
 * the text-log settings are trk_ble_textlog_write.yaml and trk_ble_textlog.yaml;
 * docs/design/board/tracker/channels.md, Log download). Browser: globalThis.LogDownload. Node: module.exports.
 * The page saves the file in the browser. It does not upload it anywhere. */
(function () {
  "use strict";
  const DEVICE_NAME = "XIAO-LOG";
  const SERVICE = "8aa1c001-c0de-4b1e-9a11-58414f2d4753";
  const STATUS = "8aa1c002-c0de-4b1e-9a11-58414f2d4753";
  const COMMANDS = "8aa1c003-c0de-4b1e-9a11-58414f2d4753";
  const DATA = "8aa1c004-c0de-4b1e-9a11-58414f2d4753";
  const UNLOCK = "8aa1c005-c0de-4b1e-9a11-58414f2d4753";
  const PROFILE = "8aa1c006-c0de-4b1e-9a11-58414f2d4753"; // the flight profile (trk_ble_profile*.yaml, #778)
  const TEXTLOG = "8aa1c007-c0de-4b1e-9a11-58414f2d4753"; // text-log settings (trk_ble_textlog*.yaml, #830)
  const VERDICT = "8aa1c008-c0de-4b1e-9a11-58414f2d4753"; // storage's verdict on a mark copied or delete (trk_ble_verdict.yaml, #1077)
  // The page's words for the text logger's two paths, in its order (proto/trk_ble_textlog_write.yaml).
  const TEXTLOG_PATHS = ["Bench (USB)", "Flight log"];
  const JUDGED_POLL_MS = 200;
  const JUDGED_POLLS = 10;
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
  const LOG_VERDICT = C.TABLE.enums.log_verdict.values; // storage's judgement codes, by name
  const COMMAND_FLAG = (function () {
    const f = C.fieldOf("trk_ble_command", "flags");
    const m = {};
    Object.keys(f.bits).forEach(function (k) { m[k] = 1 << f.bits[k]; });
    return m;
  })();
  const bitsOf = function (f) {
    const m = {};
    Object.keys(f.bits).forEach(function (k) { m[k] = 1 << f.bits[k]; });
    return m;
  };
  const CHUNK = C.TABLE.frame.find(function (f) { return f.name === "trk_ble_chunk"; });
  const CHUNK_FLAG = bitsOf(CHUNK.head.fields.find(function (f) { return f.name === "flags"; }));
  // The largest payload: one notify at the boards' ATT MTU of 247 (proto/trk_ble_chunk.yaml).
  const PAYLOAD_MAX = CHUNK.bytes.max;
  const SEND = C.enumOf(C.fieldOf("trk_ble_status", "send"));
  const LOG_FLAG = bitsOf(C.fieldOf("trk_ble_status", "log_flags"));
  const ROOM = bitsOf(C.fieldOf("trk_ble_status", "room"));
  const LIST_MAX = C.fieldOf("trk_ble_status", "log_id").count;
  // The text-log budget is bytes on the wire and KB on the page: 1 KB = 1000 bytes, so every whole byte count shows
  // exactly with at most three decimals. A typed KB value goes to the nearest byte; null when it isn't a number the
  // wire's u32 holds.
  function kbOf(bytes) { return String(bytes / 1000); }
  function bytesOfKb(text) {
    const n = String(text).trim() === "" ? NaN : Math.round(Number(text) * 1000);
    return Number.isFinite(n) && n >= 0 && n <= 0xffffffff ? n : null;
  }
  // The text logger's level names by value (proto/trk_ble_textlog.yaml).
  const TEXTLOG_LEVELS = (function () {
    const e = C.enumOf(C.fieldOf("trk_ble_textlog", "level"));
    const names = [];
    Object.keys(e).forEach(function (k) { names[e[k]] = k; });
    return names;
  })();
  function parseStatus(buf, M) {
    let m;
    try {
      m = codec(M).decodeWire("trk_ble_status", bytesOf(buf));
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
        copied: (m.log_flags[i] & LOG_FLAG.copied) !== 0,
        // this firmware's format or another (older or later): only this firmware's is read, so only that one
        // downloads (storage.md, The log, Formats)
        format: m.log_flags[i] & LOG_FLAG.other_format ? "other" : "this",
        closeReason: m.close_reason[i],
      });
    }
    return {
      state: m.state,
      radio: m.radio,
      send: m.send, // the last send: sending, how it ended, or none (proto/trk_ble_status.yaml)
      ask: m.ask, // the ask send answers
      room: m.room,
      freeKib: m.free_kib, // storage's erased room, whole KiB rounded down, 65535 for that or more
      needKib: m.need_kib, // the erased room an Arm needs, whole KiB rounded up, 65535 for that or more
      chunkPayload: m.chunk_payload,
      attMtu: m.att_mtu,
      logs: logs, // one page of the Tracker's logs, newest first
      first: m.first, // the newer logs before the page (0: the newest page)
      older: m.older, // the logs past it, 255 for that or more
      oldestId: m.oldest_id, // the oldest log, the one a delete takes, listed or not; 0 with none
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

  // flags: a delete's uncopied_ok (the person confirmed deleting a log that isn't copied), else 0. ask: a send's ask
  // number, which the status echoes, else 0.
  function encodeCommand(op, logId, offset, flags, ask, M) {
    return codec(M).encodeWire("trk_ble_command", { op: op, flags: (flags || 0) & 0xff, ask: (ask || 0) & 0xff,
      log_id: logId >>> 0, offset: offset >>> 0 });
  }

  function encodeChunk(logId, offset, flags, payload, M) {
    const body = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
    return codec(M).encodeWire("trk_ble_chunk", { flags: flags, log_id: logId >>> 0, offset: offset >>> 0, payload: body, crc: crc32(body) });
  }

  // The unlock write (proto/trk_ble_unlock_write.yaml).
  function encodeUnlock(M) {
    return codec(M).encodeWire("trk_ble_unlock_write", {});
  }
  // Write the unlock and read the rocket's answer, a cmd_result code (proto/trk_ble_unlock.yaml). The answer reads
  // none until flight has judged it, so the read repeats a few times. The page decides nothing: flight judges.
  function exchangeUnlock(ch, waitMs, M) {
    const C = codec(M);
    const none = C.enumOf(C.fieldOf("trk_ble_unlock", "result")).none;
    const body = encodeUnlock(C);
    const pause = waitMs === undefined ? JUDGED_POLL_MS : waitMs;
    const write = ch.writeValueWithResponse ? ch.writeValueWithResponse(body) : ch.writeValue(body);
    function read(left) {
      return Promise.resolve(ch.readValue()).then(function (got) {
        const result = C.decodeWire("trk_ble_unlock", bytesOf(got)).result;
        if (result !== none || left <= 1) return result;
        return new Promise(function (done) { setTimeout(done, pause); }).then(function () { return read(left - 1); });
      });
    }
    return Promise.resolve(write).then(function () { return read(JUDGED_POLLS); });
  }

  // The verdict characteristic's value (proto/trk_ble_verdict.yaml): storage's judgement of one mark copied or delete,
  // notified once for each, a repeated refusal included. The page matches it to the request it sent by op and log.
  function parseVerdict(buf, M) {
    let m;
    try {
      m = codec(M).decodeWire("trk_ble_verdict", bytesOf(buf));
    } catch (e) {
      return { err: "not a verdict: " + String(e.message || e) };
    }
    return { verdict: m.verdict, logId: m.log_id, ticket: m.ticket, op: m.op };
  }
  // storage's verdict in words (proto log_verdict), by the enum's names. copied and deleting are accepted: the list
  // shows the result. The rest changed nothing. A code the page has no words for shows as its number.
  const VERDICT_WORDS = {
    copied: "accepted: the Tracker marked it copied",
    deleting: "accepted: the Tracker is deleting it",
    wrong_id: "refused: the Tracker has no such log",
    not_safe: "refused: the rocket is not in Safe (on the pad, disarmed)",
    open: "refused: the log is still open",
    refused: "refused: the Tracker's flash refused it",
    not_oldest: "refused: not the oldest log",
    not_copied: "refused: not copied, confirm to delete",
  };
  function verdictText(code) {
    const name = Object.keys(LOG_VERDICT).find(function (k) { return LOG_VERDICT[k] === code; });
    return name && VERDICT_WORDS[name] ? VERDICT_WORDS[name] : "answered with code " + code;
  }

  // The text-log characteristic's read (proto/trk_ble_textlog.yaml): each path as the Tracker's text logger holds
  // it, whether it refuses changes now, and the last write's answer. The page keeps nothing of its own.
  function parseTextlog(buf, M) {
    const codecOf = codec(M);
    let m;
    try {
      m = codecOf.decodeWire("trk_ble_textlog", bytesOf(buf));
    } catch (e) {
      return { err: "not text-log settings: " + String(e.message || e) };
    }
    const paths = [];
    for (let i = 0; i < TEXTLOG_PATHS.length; i++) {
      paths.push({ enabled: m.enabled[i] !== 0, level: m.level[i], rate: m.budget_rate[i], burst: m.budget_burst[i] });
    }
    const flags = codecOf.bitNames(codecOf.fieldOf("trk_ble_textlog", "flags"), m.flags);
    return {
      locked: flags.indexOf("locked") >= 0, judged: flags.indexOf("judged") >= 0,
      result: codecOf.enumName(codecOf.fieldOf("trk_ble_textlog", "result"), m.result), writeId: m.write_id, paths: paths,
    };
  }

  // One path's whole setting as the phone writes it: req = {writeId, path, level, enabled, rate, burst}.
  function encodeTextlogWrite(req, M) {
    return codec(M).encodeWire("trk_ble_textlog_write", {
      path: req.path, level: req.level, flags: req.enabled ? 1 : 0,
      write_id: req.writeId >>> 0, budget_rate: req.rate >>> 0, budget_burst: req.burst >>> 0,
    });
  }

  // Write one path's setting and read the text logger's answer (exchangeJudged).
  function exchangeTextlog(ch, req, waitMs, M) {
    return exchangeJudged(ch, encodeTextlogWrite(req, M), function (got) { return parseTextlog(got, M); }, req.writeId, waitMs);
  }

  // The Tracker's answer to a text-log write, as the line the page shows.
  function textlogAnswerText(p) {
    if (p.err) return "Text-log change not sent: " + p.err;
    const r = p.result;
    if (r === "applied") return "Text-log change applied.";
    if (r === "locked") return "Refused: text-log changes are locked from arm until the rocket is unlocked.";
    if (r === "bad_write") return "Refused: the Tracker did not accept that setting.";
    return "The Tracker gave no answer to the text-log change.";
  }

  // A judged write on a Tracker characteristic (the flight profile, the text-log settings): write body once,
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

  // The last send's refusals as the reasons the page shows (proto/trk_ble_status.yaml send). A refused send is not a
  // stall: the page does not ask again. The other values are how a send stands, not reasons, so they have no text here.
  const SEND_REFUSAL = {};
  SEND_REFUSAL[SEND.refused] = "download refused: the Tracker sends logs only in Safe or in Retrieval, and only in a format it reads";
  SEND_REFUSAL[SEND.cant_read] = "the Tracker can't read this log from there: it isn't listed, the byte is past its end, " +
    "or a record is damaged; the Tracker's text log says which";
  function statusReasons(send) {
    return SEND_REFUSAL[send] ? [SEND_REFUSAL[send]] : [];
  }

  // The Tracker's room facts as lines (proto/trk_ble_status.yaml room, free_kib and need_kib; storage.md, Room and the
  // Arm check). Whether they block Arm is the health board's (channels.md); the page only says them.
  function roomLines(st) {
    const kib = function (n) { return sizeText(n * 1024) + (n === KIB_MAX ? " or more" : ""); };
    const out = [{ k: "Erased room", text: kib(st.freeKib), kind: "" }, { k: "An Arm needs", text: kib(st.needKib), kind: "" }];
    const open = (st.room & ROOM.open) !== 0;
    if (st.room & ROOM.flash_fault) out.push({ k: "Flash", text: "fault: the Tracker cannot write its log", kind: "stop" });
    else if (!open) out.push({ k: "Log", text: "none open" + oldestText(st, ": delete "), kind: "stop" });
    const short = roomShort(st);
    if (short) out.push({ k: "Room", text: short, kind: "stop" });
    if (st.room & ROOM.erasing) out.push({ k: "Erasing", text: "a delete is being erased; Arm waits until it ends", kind: "stop" });
    if (open && st.room & ROOM.cant_write) out.push({ k: "Writing", text: "the log is full: nothing more is written", kind: "warn" });
    return out;
  }
  const KIB_MAX = 65535;
  // The oldest log on the Tracker, the one a delete takes: the last of the newest-first list, or null. Off the page shown
  // it is named by its id alone: it is closed (only the newest log is open). Whether it is copied isn't known here, so
  // a delete asks once, as for a log that isn't copied, and only a yes sends uncopied_ok (channels.md, Making room).
  function oldestLog(st) {
    if (!st) return null;
    if (st.older > 0 && st.oldestId) return { logId: st.oldestId, open: false, copied: false, unlisted: true };
    return st.logs.length ? st.logs[st.logs.length - 1] : null;
  }
  function oldestText(st, lead) {
    const o = oldestLog(st);
    return o ? lead + "Log " + o.logId + " (oldest)" : "";
  }
  // The Arm check's short, in words, or "" when there is room: an open log with less erased room than an Arm needs
  // (free_kib moves in whole steps, so comparing the KiB is exact). Shown with the Tracker's logs and with the GO view's
  // hard stops (WEB.md, Rocket: before arming).
  function roomShort(st) {
    if (!st || !(st.room & ROOM.open) || st.freeKib >= st.needKib) return "";
    return "short by " + sizeText((st.needKib - st.freeKib) * 1024) + oldestText(st, ": delete ");
  }

  function sizeText(n) {
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
    return (n / (1024 * 1024)).toFixed(2) + " MiB";
  }

  /* Delete takes the oldest log on the Tracker, named exactly, one per request; storage judges it (storage.md, Copy
   * and delete). A log that isn't copied asks the person once, and only a yes sends the delete with uncopied_ok. A
   * copied log asks nothing more. "" when no question is needed. */
  function deleteText(l) {
    if (l.copied) return "";
    return "Log " + (l.logId >>> 0) + " isn't copied. Delete it anyway? This cannot be undone.";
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
  // A log in another or unknown format: listed but not read here (storage.md, The log, Formats).
  function formatText(l) {
    if (l.format === "other") return "another format: load firmware that can read it";
    return "";
  }

  // The one connection to the Tracker (channels.md, Log download): status notifications, the commands
  // characteristic, data chunks and the unlock. hooks: onStatus(parsed, read), onChunk(parsed), onState(up, text, link).
  // Each read and write is timed while it waits (pending), so the page can say when the Tracker stops answering
  // (WEB.md, The links); the page does not ask again.
  const NAMES = [DEVICE_NAME, "HTG4-TRK"]; // the XIAO and the HT-G4 board (channels.md, The GATT layout)
  function Tracker(hooks) {
    this.hooks = hooks;
    this.dev = null;
    this.chr = null; // { status, commands, data, unlock, profile, textlog, verdict }
    this.listened = new WeakSet(); // the devices and characteristics open has put its listener on
    this.writing = Promise.resolve();
    this.pending = {}; // id -> when a read or write that has not answered was asked
    this.asks = 0;
    this.failedAt = 0; // when the link's check (check) first failed since one last answered, or 0
  }
  Tracker.prototype.connected = function () {
    return !!this.chr && !!this.dev && !!this.dev.gatt && this.dev.gatt.connected;
  };
  // A read or write, timed until it answers or fails.
  Tracker.prototype.track = function (p) {
    const self = this;
    const id = ++this.asks;
    this.pending[id] = Date.now();
    const done = function () { delete self.pending[id]; };
    return Promise.resolve(p).then(function (v) { done(); return v; }, function (e) { done(); throw e; });
  };
  // When the oldest read or write still waiting was asked, or the check first failed; 0 with neither.
  Tracker.prototype.waitingSince = function () {
    const self = this;
    return Object.keys(this.pending).reduce(function (m, k) { return m && m < self.pending[k] ? m : self.pending[k]; }, this.failedAt);
  };
  // Chrome's Web Bluetooth errors are the same for a forget, a board out of range, and a dropped GATT
  // (WEB.md, The links). The line shows those in words; Connect opens the device list and pairs again.
  function failText(err) {
    const m = String((err && err.message) || err || "");
    if (/\bGATT\b|no longer in range/i.test(m))
      return LINK_WHY.quiet;
    return m;
  }
  // Chrome connects a device with no device list only once its own scan has heard it (WEB.md, Waits): listen for one
  // advertisement, up to HEARD_MS. Resolves true when heard, and at once where Chrome has no watchAdvertisements or
  // refuses it, so the connect runs and shows its own error; false only when the wait runs out.
  const HEARD_MS = 10000;
  function heard(dev) {
    if (typeof dev.watchAdvertisements !== "function") return Promise.resolve(true);
    const stop = new AbortController();
    return new Promise(function (done) {
      const end = function (yes) {
        clearTimeout(timer);
        dev.removeEventListener("advertisementreceived", got);
        stop.abort();
        done(yes);
      };
      const got = function () { end(true); };
      const timer = setTimeout(function () { end(false); }, HEARD_MS);
      dev.addEventListener("advertisementreceived", got);
      dev.watchAdvertisements({ signal: stop.signal }).catch(function () { end(true); }); // as with no listening: connect
    });
  }
  // Connect Tracker: always the device list. A paired Tracker connects with no PIN; one that lost this phone's pairing
  // asks for it (WEB.md, Connecting).
  Tracker.prototype.connect = async function (bluetooth) {
    return this.open(await bluetooth.requestDevice({
      filters: NAMES.map(function (n) { return { name: n }; }).concat([{ services: [SERVICE] }]),
      optionalServices: [SERVICE],
    }));
  };
  // Disconnect: releases the link on purpose, so the Tracker advertises again, and the drop reports it. With no link
  // up (the page listening for it, or waiting to try again) the link is idle at once.
  Tracker.prototype.disconnect = function () {
    if (this.connected()) this.dev.gatt.disconnect();
    else this.hooks.onState(false, "", "idle");
  };
  // The same link over a USB cable (Web Serial): the port picker, then the USB command mode.
  Tracker.prototype.connectCable = async function (serial) {
    if (this.connected()) this.dev.gatt.disconnect();
    return this.open(new CableDevice(await serial.requestPort()));
  };
  // The link is up only once the Tracker has answered the status read; until then it is connecting.
  Tracker.prototype.open = async function (dev) {
    const self = this;
    const h = this.hooks;
    h.onState(false, "", "connecting");
    this.failedAt = 0;
    const server = await this.track(dev.gatt.connect());
    const svc = await this.track(server.getPrimaryService(SERVICE));
    const want = function (uuid) { return self.track(svc.getCharacteristic(uuid)); };
    const maybe = function (uuid) { return want(uuid).catch(function () { return null; }); }; // an older build has none
    const chr = {
      status: await want(STATUS),
      commands: await want(COMMANDS),
      data: await want(DATA),
      unlock: await want(UNLOCK),
      profile: await maybe(PROFILE),
      textlog: await maybe(TEXTLOG),
      verdict: await maybe(VERDICT),
    };
    // A device, and its characteristics, can outlive an open, so each gets its listener once: two would handle each
    // notify twice.
    const listen = function (on, type, fn) {
      if (self.listened.has(on)) return;
      self.listened.add(on);
      on.addEventListener(type, fn);
    };
    listen(chr.status, "characteristicvaluechanged", function (ev) { h.onStatus(parseStatus(ev.target.value), false); });
    listen(chr.data, "characteristicvaluechanged", function (ev) { h.onChunk(parseChunk(ev.target.value)); });
    await this.track(chr.status.startNotifications());
    await this.track(chr.data.startNotifications());
    if (chr.verdict && h.onVerdict) {
      // Only a notify is an answer: a read at connect is an old one, so it is not taken.
      listen(chr.verdict, "characteristicvaluechanged", function (ev) { h.onVerdict(parseVerdict(ev.target.value)); });
      await this.track(chr.verdict.startNotifications());
    }
    listen(dev, "gattserverdisconnected", function () {
      self.chr = null;
      self.pending = {};
      self.failedAt = 0;
      h.onState(false, "Tracker disconnected", "idle");
    });
    this.dev = dev;
    this.chr = chr;
    h.onStatus(parseStatus(await this.track(chr.status.readValue())), true);
    h.onState(true, "", "up");
    // The flight profile's read, as bytes (flight_profile.js parses it), or null when the build has none.
    if (h.onProfile) {
      if (chr.profile) h.onProfile(bytesOf(await this.track(chr.profile.readValue())));
      else h.onProfile(null, "this Tracker build has no flight profile");
    }
    if (h.onTextlog) {
      h.onTextlog(chr.textlog ? parseTextlog(await this.track(chr.textlog.readValue())) : { err: "this Tracker link has no text-log settings" });
    }
    return this.command(OP.list, 0, 0);
  };
  // The link's check (WEB.md, The links): while it is up, the status is read every CHECK_MS, so a link that died
  // without Chrome saying so ends as no answer after QUIET_MS. One read at a time; the cable reads its own every second.
  const CHECK_MS = 5000;
  Tracker.prototype.check = function () {
    if (!this.connected() || this.dev.cable || Object.keys(this.pending).length) return null;
    const self = this;
    // A check that fails counts as unanswered from then on, until one answers.
    return this.track(this.chr.status.readValue()).then(function (v) {
      self.failedAt = 0;
      self.hooks.onStatus(parseStatus(v), true);
    }, function () { self.failedAt = self.failedAt || Date.now(); });
  };
  // One write on the commands characteristic (flags: a delete's uncopied_ok; ask: a send's). Resolves "" when written,
  // else the reason.
  Tracker.prototype.command = function (op, logId, offset, flags, ask) {
    if (!this.connected()) return Promise.resolve("not connected to the Tracker");
    const self = this;
    const ch = this.chr.commands;
    const bytes = encodeCommand(op, logId, offset, flags, ask);
    const done = this.writing.then(function () {
      return self.track(ch.writeValueWithResponse ? ch.writeValueWithResponse(bytes) : ch.writeValue(bytes));
    }).then(function () { return ""; }, function (e) { return String(e.message || e); });
    this.writing = done;
    return done;
  };
  // A judged write on characteristic which ("profile"): resolves the Tracker's answer (parse of the read) or {err}.
  Tracker.prototype.judged = function (which, body, parse, writeId) {
    if (!this.connected() || !this.chr[which]) return Promise.resolve({ err: "not connected to the Tracker" });
    return this.track(exchangeJudged(this.chr[which], body, parse, writeId)).catch(function (e) { return { err: String(e.message || e) }; });
  };
  // One path's text-log setting; resolves the Tracker's answer (the parsed read) or {err}.
  Tracker.prototype.setTextlog = function (req) {
    if (!this.connected() || !this.chr.textlog) return Promise.resolve({ err: "not connected to the Tracker" });
    return this.track(exchangeTextlog(this.chr.textlog, req)).catch(function (e) { return { err: String(e.message || e) }; });
  };
  // The rocket-found unlock, straight to the Tracker; resolves with its one-byte answer.
  Tracker.prototype.unlock = function () {
    if (!this.connected()) return Promise.reject(new Error("not connected to the Tracker"));
    return this.track(exchangeUnlock(this.chr.unlock));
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
  // The console command that starts the mode. The console ends a line at CR or at LF, so a CR LF ending would leave
  // the LF unread, and the mode's frame reader would count it as a bad frame (#1582). The leading CR ends any
  // half-typed line.
  const CABLE_ENTER = "\rcmdmode\r";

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
    return {
      getPrimaryService: function () {
        return Promise.resolve({
          getCharacteristic: function (uuid) {
            const ch = parseInt(String(uuid).slice(7, 8), 16);
            if (!(ch > USB_CH.mode && ch <= USB_CH.verdict)) return Promise.reject(new Error("not over the cable"));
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
      // Each listener as a browser runs an event's: one that throws is reported, and the frames after it still come.
      if (c) {
        c.value = dv;
        c.listeners.forEach(function (fn) {
          try { fn({ target: c }); } catch (e) { (globalThis.reportError || console.error)(e); }
        });
      }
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
    for (;;) {
      let got;
      try { got = await r.read(); } catch (e) { break; } // the cable was pulled
      if (got.done) break;
      this.reader.push(got.value).forEach(this.take.bind(this));
    }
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
  // The list's start of one log can move a little (a GPS time follows the Tracker's time fit) or change kind (board
  // time until the fit, GPS time after); a later log of the same id opened at another power-up, seconds or more apart.
  const START_SLACK_US = 1000000n;
  function sameStart(a, b) {
    if (a.gpsTime !== b.gpsTime) return true; // not comparable: the size alone tells
    return (a.startUs > b.startUs ? a.startUs - b.startUs : b.startUs - a.startUs) <= START_SLACK_US;
  }

  function Receiver(logId, sizeBytes, start) {
    this.logId = logId >>> 0;
    this.sizeBytes = sizeBytes;
    this.start = start; // the list's start and its kind when the copy began
    this.listedMax = sizeBytes; // the largest size the list gave this log since: a log only grows
    this.offset = 0;
    this.parts = [];
    this.done = false;
    this.whole = false;
    this.closedAsked = false; // the log was closed when the running send was asked
    this.corrupt = false;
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
  const LOG_NAME_MAX = C.TABLE.log.types.find(function (t) { return t.name === "log_name"; })
    .fields.find(function (f) { return f.name === "name"; }).count;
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

  // The log reader (flight_log.js) holds the page's one GPS-to-UTC rule: the epoch and the leap seconds, the
  // log's own count where the log has one (DESIGN.md, Time).
  const FL = globalThis.FlightLog || (typeof require === "function" ? require("./flight_log.js") : null);
  if (!FL) throw new Error("the log reader is not loaded");
  const GPS_EPOCH_MS = FL.GPS_EPOCH_MS;
  const US_PER_MS = 1000n;
  const PER_BILLION = 1000000000n;
  // The marker kind a reboot writes (proto/log_record.yaml) and the time model's flags (proto/topics/time_model.yaml).
  const MARKER_REBOOT = C.enumOf(C.TABLE.log.types.find(function (t) { return t.name === "marker"; })
    .fields.find(function (f) { return f.name === "kind"; })).reboot;
  const TIME_MODEL_FLAGS = C.TABLE.layouts.find(function (l) { return l.name === "time_model"; })
    .fields.find(function (f) { return f.name === "flags"; });

  // A log's GPS start from the page's copy of it, for a log the Tracker lists without one because it
  // resumed after a reboot (#592; DESIGN.md, Time: conversion to GPS time happens
  // when the log is read). The flight header's board time, converted with the newest valid time model
  // the opening boot recorded, as storage converts it (timemodel::gps_time). The opening boot ends at the
  // first reboot mark. null when the copy holds no header yet, or that boot recorded no valid
  // model. M: the generated codec (proto/gen/htg4_msg.js), the browser's HTG4Msg by default.
  function startInLog(bytes, M) {
    if (!bytes || bytes.length === 0) return null;
    return startOf(readCopy(bytes, M).records);
  }
  // The records of the page's copy of a log, and other: the fingerprint it was written under when that is another
  // protocol's, else null. The page reads none of such a log's records, but it still sends and saves; the page for
  // its fingerprint reads it (storage.md, Formats; WEB.md, Where it's served; #1707).
  function readCopy(bytes, M) {
    if (!bytes || bytes.length === 0) return { records: [], other: null };
    try {
      return { records: codec(M).decodeLog(bytes).records, other: null };
    } catch (e) {
      if (e.fingerprint === undefined) throw e;
      return { records: [], other: e.fingerprint >>> 0 };
    }
  }
  function startOf(records) {
    let start = null;
    let model = null;
    for (const r of records) {
      if (start === null) {
        if (r.name === "flight_header") start = r.t_us;
        continue;
      }
      if (r.name === "marker" && r.values && r.values.kind === MARKER_REBOOT) break;
      if (r.name === "time_model" && r.values && C.bitNames(TIME_MODEL_FLAGS, r.values.flags).indexOf("valid") >= 0) model = r.values;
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
    const records = readCopy(bytes, M).records;
    const named = nameOf(records);
    const us = startOf(records);
    const board = /^boot-\d+-(.+?)(-\d+)?$/.exec(named);
    if (us !== null && board) {
      const d = new Date(GPS_EPOCH_MS + Number(us / US_PER_MS) - FL.leapS(records) * 1000);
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

  // The Tracker's log download as the page shows it (WEB.md, The Tracker; channels.md, Log download): the
  // status and the list from the Tracker, and the page's copy of each log it has received. The page
  // decides nothing about the log; storage judges mark copied and delete. opts: timeZone, locale (tests).
  function Session(opts) {
    this.timeZone = opts && opts.timeZone;
    this.locale = opts && opts.locale;
    this.msg = opts && opts.msg; // the generated codec, for a start read from the copy (startInLog)
    this.starts = {}; // log id -> {offset, us, leap}: the start and leap seconds read from the copy at that many bytes
    this.status = null;
    this.up = false; // the Tracker answered the status read on this connection
    this.link = "idle"; // idle | listening | connecting | up | not_heard | cant (WEB.md, The links)
    this.state = ""; // the last link failure in words, or ""
    this.listed = false; // a status after the list request came: only then is the log list the Tracker's answer
    this.waiting = 0; // when the oldest read or write still waiting on the Tracker was asked (Tracker.waitingSince), or 0
    this.cable = false; // this browser has Web Serial, so By cable is offered
    this.overCable = false; // this connection is the USB cable, not Bluetooth
    this.folds = {}; // parts he opened: a log, a page of logs, paired phones, a Tracker link
    this.whyOpen = false; // the link line's longer text is shown whole (a tap on it), not cut to one line
    this.retrying = false; // auto-reconnect is under way, so the line offers Disconnect
    this.copies = {}; // log id -> Receiver
    this.saved = {}; // log id -> bytes saved to the phone
    this.asked = 0; // the log a send runs for, until the copy has the last mark, it is stopped or refused, or a send brings nothing
    this.askedFrom = 0; // the copy's offset when that send was asked
    // The running send's ask number, 1 to 255, which the status echoes with how it ends. It starts at random, so two
    // phones' asks rarely share a number and a dropped ask shows another phone's send.
    this.askNo = Math.floor(Math.random() * 255);
    // The ask before it. A re-ask comes at most once per good byte (retried), after chunks of the send it replaces, so
    // only that one send can still show running: any other running ask is another phone's.
    this.askBefore = 0;
    this.retried = -1; // the byte a bad chunk last asked again from
    this.note = "";
    this.err = "";
    this.requested = null; // {op, logId}: the mark copied or delete sent and not yet answered
    this.verdicts = {}; // log id -> the words of storage's last verdict on it
    this.deleting = 0; // the log a delete storage accepted is erasing, until it leaves the list
    this.uncopied = {}; // log id -> storage said not copied: the next delete asks, whatever the list says
    this.textlog = null; // the Tracker's last text-log read (parseTextlog), or {err}
    this.textDraft = {}; // path index -> what the controls hold before Set; the page's only text-log state
    this.textNote = ""; // the Tracker's answer to the last Set
    this.writeId = (Date.now() >>> 0) || 1; // names each text-log write; the read answers with it
  }
  // The link came up to this Tracker: key is its Bluetooth device id, or the cable's port. Log ids repeat across
  // Trackers, so what the page holds by log id is dropped for another Tracker: copies, saved bytes, starts, verdicts,
  // a delete under way and the not-copied answers. A Tracker reached over the other link, or by a replugged cable (a
  // new port), counts as another Tracker, and its copies start again. True when the Tracker is another.
  Session.prototype.device = function (key) {
    if (key === this.deviceKey) return false;
    this.deviceKey = key;
    this.copies = {};
    this.saved = {};
    this.starts = {};
    this.verdicts = {};
    this.deleting = 0;
    this.uncopied = {};
    return true;
  };
  // The link changed (Tracker hooks.onState). link names the state; up alone means up or idle (tests).
  Session.prototype.setLink = function (up, text, link) {
    this.up = up;
    this.link = link || (up ? "up" : "idle");
    this.state = text || "";
    if (!up) {
      this.listed = false;
      this.overCable = false;
      this.asked = 0;
      this.requested = null;
      this.textlog = null;
      this.textDraft = {};
      this.textNote = "";
    }
  };
  // The Tracker's text-log read, at connect and after each Set. The controls show it until he edits them.
  Session.prototype.onTextlog = function (p) {
    this.textlog = p;
    if (!p.err) this.textDraft = {};
  };
  // A control changed: kept as the draft. The redraw patches the card and leaves the focused field alone.
  Session.prototype.textlogEdit = function (path, field, value) {
    const d = this.textDraft[path] || (this.textDraft[path] = {});
    d[field] = value;
  };
  // What a path's controls show: the draft over the Tracker's setting, the budget in KB.
  Session.prototype.textlogShown = function (path) {
    const have = this.textlog && !this.textlog.err ? this.textlog.paths[path] : null;
    const d = this.textDraft[path] || {};
    return {
      enabled: d.enabled !== undefined ? d.enabled : have ? have.enabled : false,
      level: d.level !== undefined ? d.level : have ? have.level : 0,
      rate: d.rate !== undefined ? d.rate : kbOf(have ? have.rate : 0),
      burst: d.burst !== undefined ? d.burst : kbOf(have ? have.burst : 0),
    };
  };
  // Set on one path: the write to send, or null (and a note) when a budget is not a number of KB the wire holds.
  Session.prototype.textlogSet = function (path) {
    const v = this.textlogShown(path);
    const rate = bytesOfKb(v.rate);
    const burst = bytesOfKb(v.burst);
    if (!(path >= 0 && path < TEXTLOG_PATHS.length) || rate === null || burst === null) {
      this.textNote = "Budget: a number of KB (1 KB = 1000 bytes), per second and for a burst.";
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
  // Storage's verdict, notified for each mark copied or delete. It answers the request this page sent when its op and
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
    if (v.verdict === LOG_VERDICT.not_copied) this.uncopied[v.logId] = true;
    if (v.op === VERDICT_OP.delete && v.verdict !== LOG_VERDICT.deleting) this.deleting = 0;
  };
  Session.prototype.say = function (text) {
    this.note = text;
    if (typeof console !== "undefined" && console.log) console.log("log download: " + text);
  };
  Session.prototype.entry = function (logId) {
    const logs = this.status ? this.status.logs : [];
    const o = oldestLog(this.status);
    return logs.find(function (l) { return l.logId === logId; }) || (o && o.logId === logId ? o : null);
  };
  // read: the status read at connect, which comes before the list request, so its log rows are not yet an answer.
  Session.prototype.onStatus = function (st, read) {
    if (st.err) {
      this.err = "Tracker status not read: " + st.err;
      return null;
    }
    this.err = "";
    this.status = st;
    if (!read) this.listed = true;
    // A delete storage accepted ends with the log leaving the list; a refusal changes nothing, so no status follows
    // it, and the row shows storage's verdict instead (onVerdict, #1077).
    const gone = this.deleting;
    if (gone && !st.logs.some(function (l) { return l.logId === gone; }) && st.oldestId !== gone) {
      this.note = "Log " + gone + " deleted by the Tracker";
      this.deleting = 0;
      delete this.copies[gone];
      delete this.saved[gone];
      delete this.starts[gone];
      delete this.verdicts[gone];
    }
    // The copy's progress is shown against the listed size; the last mark, not the size, ends it.
    const self = this;
    st.logs.forEach(function (l) {
      const r = self.copies[l.logId];
      if (r) {
        r.sizeBytes = l.sizeBytes;
        if (l.sizeBytes > r.listedMax) r.listedMax = l.sizeBytes;
      }
    });
    // Only the status that names this ask ends it: one from before the Tracker judged the ask names an earlier one
    // (#760), and a send that starts and ends in one pass still names it (channels.md, Log download; #1168).
    if (!this.asked) return null;
    // Another phone's send was running when this ask reached the Tracker, which drops it (#1514). A second phone whose
    // ask happens to match this page's ask before (1 in 255) is missed, and accepted.
    if (st.send === SEND.sending && st.ask !== this.askNo && st.ask !== this.askBefore) {
      this.asked = 0;
      this.say("another download is running");
      return null;
    }
    // A status from before the Tracker judged this ask, or this ask's send still running.
    if (st.ask !== this.askNo || st.send === SEND.sending) return null;
    if (SEND_REFUSAL[st.send]) {
      this.asked = 0;
      return null;
    }
    // The send ended before the last mark (a dropped notify, a read that timed out), or had nothing to send. Ask again
    // only when it brought something: a send that brings nothing would bring nothing again, so it stops and says so
    // (#1156).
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
    // A new number, never 0 and never the one the Tracker last named, so no status before this ask's can end it.
    const last = this.status ? this.status.ask : 0;
    this.askBefore = this.askNo;
    do this.askNo = this.askNo % 255 + 1; while (this.askNo === last);
    return { op: OP.send, logId: r.logId, offset: r.offset, ask: this.askNo };
  };
  // Send log X from byte N: from the start, or from where the page's copy stopped (resume after a drop).
  // Returns the command to write, or null. A log in another or unknown format isn't read here.
  Session.prototype.download = function (logId) {
    const l = this.entry(logId);
    if (!l || l.format !== "this") return null;
    // Another phone's send is already running: this page does not start a second one (#1514).
    if (this.status && this.status.send === SEND.sending && !this.asked) {
      this.say("another download is running");
      return null;
    }
    let r = this.copies[logId];
    // A copy goes on only in the log it came from: the list's start is the copy's (sameStart), and the log hasn't
    // shrunk below a size the list gave it (an open log's copy can run past the listed size, so that isn't the test).
    // Otherwise the id names another log, and its copy starts from 0.
    if (r && (!sameStart(r.start, l) || l.sizeBytes < r.listedMax)) {
      delete this.saved[logId];
      delete this.starts[logId];
      r = null;
    }
    if (!r) r = this.copies[logId] = new Receiver(logId, l.sizeBytes, { startUs: l.startUs, gpsTime: l.gpsTime });
    this.note = "";
    this.retried = -1;
    return this.ask(r);
  };
  // Ask for the page of the list that starts from logs past the newest; the status that follows lists it.
  Session.prototype.listPage = function (from) {
    return { op: OP.list, logId: 0, offset: from };
  };
  Session.prototype.stop = function () {
    this.asked = 0;
    return { op: OP.stop, logId: 0, offset: 0 };
  };
  // An automatic re-ask (after a mid-copy status stop, or a bad chunk) whose write dies: the page
  // is no longer downloading. Keep the copy so Resume can continue from the last good byte.
  Session.prototype.reaskFailed = function (err) {
    this.asked = 0;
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
  // (a failed CRC or a gap), or, when the chunk ends a full, checked copy of a closed log, the mark copied (storage.md,
  // Copy and delete); else null. A chunk that is dropped says why, on the page and on the console.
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
        return this.markCopied(r.logId);
      }
      return null;
    }
    // Once per good byte: the replaced send's later chunks fail the same way, and asking for each would end this ask.
    if (this.retried === r.offset) return null;
    this.retried = r.offset;
    this.say((chunk.err ? "dropped a chunk: " + chunk.err : "chunk " + got.reason) + " at byte " + r.offset + ", asking again from there");
    return this.ask(r);
  };
  // A full, checked copy: a closed log up to its last mark, each chunk through its CRC (WEB.md).
  Session.prototype.checked = function (logId) {
    const l = this.entry(logId);
    const r = this.copies[logId];
    return !!l && !!r && !l.open && r.done && r.whole;
  };
  // Mark copied: sent by the page itself when a download ends in a full, checked copy of a closed log the Tracker
  // doesn't list as copied, and offered as a button when that one was refused or lost. An open log is never marked.
  Session.prototype.canMarkCopied = function (logId) {
    const l = this.entry(logId);
    const r = this.requested;
    return this.checked(logId) && !l.copied && !(r && r.logId === logId);
  };
  Session.prototype.markCopied = function (logId) {
    if (!this.canMarkCopied(logId)) return null;
    this.requested = { op: VERDICT_OP.mark_copied, logId: logId };
    delete this.verdicts[logId];
    return { op: OP.mark_copied, logId: logId, offset: 0 };
  };
  // Delete is offered on the oldest log alone, closed and not being downloaded; several old logs go one request after
  // another, each as the person asks. The Tracker judges each one.
  Session.prototype.canDelete = function (logId) {
    const o = oldestLog(this.status);
    return !!o && o.logId === logId && !o.open && this.asked !== logId && this.deleting !== logId;
  };
  // The question before a delete, or "" when it needs none (deleteText): a log storage said isn't copied asks too.
  Session.prototype.deleteQuestion = function (logId) {
    const l = this.entry(logId);
    if (!l) return "";
    return deleteText({ logId: l.logId, copied: l.copied && !this.uncopied[logId] });
  };
  // The delete to send after the question, if any, was answered yes: uncopied_ok when the log isn't copied, since only
  // a yes gets here.
  Session.prototype.deleteLog = function (logId) {
    if (!this.canDelete(logId)) return null;
    const ok = this.deleteQuestion(logId) !== "";
    this.note = "Delete sent for log " + logId;
    this.deleting = logId;
    this.requested = { op: VERDICT_OP.delete, logId: logId };
    delete this.verdicts[logId];
    const cmd = { op: OP.delete, logId: logId, offset: 0 };
    if (ok) cmd.flags = COMMAND_FLAG.uncopied_ok;
    return cmd;
  };
  Session.prototype.markSaved = function (logId) {
    const r = this.copies[logId];
    if (r) this.saved[logId] = r.offset;
  };
  // The GPS start and the leap seconds read from the page's copy of a log, read again only when the copy has
  // grown. null with no copy yet.
  Session.prototype.copyTime = function (logId) {
    const r = this.copies[logId];
    if (!r || r.offset === 0) return null;
    const seen = this.starts[logId];
    if (seen && seen.offset === r.offset) return seen;
    const read = readCopy(r.bytes(), this.msg);
    return (this.starts[logId] = { offset: r.offset, us: startOf(read.records), leap: FL.leapS(read.records), other: read.other });
  };
  // A log's start: GPS time shown in the phone's local time once the rocket had a fix, otherwise time
  // since boot. Storage gives no start for a log that resumed after a reboot; the page reads it from
  // its copy after download (#592).
  Session.prototype.startText = function (l, nowMs) {
    let us = l.startUs;
    let gps = l.gpsTime;
    // The copy is read for the start when the list has none, and for its leap seconds once it is whole.
    const copy = us === 0n || this.checked(l.logId) ? this.copyTime(l.logId) : null;
    if (copy && copy.other !== null) {
      return "the copy is from protocol " + copy.other.toString(16).padStart(8, "0") + ": View flight links the page that reads it";
    }
    if (us === 0n) {
      us = copy && copy.us;
      if (us === null) return this.checked(l.logId) ? "start time not in the log: no GPS time before the reboot" : "start time after download";
      gps = true;
    }
    const ms = Number(us / US_PER_MS);
    if (!gps) return "started " + Math.round(ms / 60000) + " min after boot";
    const utc = GPS_EPOCH_MS + ms - (copy ? copy.leap : FL.LEAP_S) * 1000;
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
    const dmg = r.corrupt ? ", the log has a damaged record" : "";
    if (this.checked(logId)) return "full copy, checked" + (this.saved[logId] === r.offset ? ", saved" : ", not saved yet") + dmg;
    if (this.asked === logId) return "downloading " + sizeText(r.offset) + " of about " + sizeText(r.sizeBytes) + dmg;
    if (r.done) {
      const l = this.entry(logId);
      return "a snapshot of " + sizeText(r.offset) + "; " + (l && l.open ? "the log is still being written" : "the log has closed since") +
        ", so Download the rest fetches what was written after" + dmg;
    }
    return "have " + sizeText(r.offset) + " of about " + sizeText(r.sizeBytes) + dmg;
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
  // A read or write that has waited this long has not been answered (WEB.md, The links): the Tracker answers in
  // milliseconds. The page says so and does not ask again.
  const QUIET_MS = 5000;
  // What the page can confirm about the Tracker link: cant, idle, listening, connecting, up (answering), quiet (a read
  // or write unanswered for QUIET_MS), not_heard.
  Session.prototype.linkState = function (nowMs) {
    if ((this.link === "up" || this.link === "connecting") && this.waiting && nowMs - this.waiting > QUIET_MS) return "quiet";
    return this.link;
  };
  const LINK_WORDS = {
    cant: "no Bluetooth here",
    idle: "not connected",
    listening: "listening",
    connecting: "connecting",
    up: "answering",
    not_heard: "not heard",
  };
  // Why, when the short word does not say it all. It shares the line, cut until a tap shows it whole (whyOpen).
  const LINK_WHY = {
    cant: "This browser has no Web Bluetooth: use Chrome over HTTPS.",
    quiet: "Out of range, or no PIN prompt? Pair it in this device's Bluetooth settings first, with the PIN, then Connect.",
    not_heard: "Out of range or its Bluetooth is off. In Retrieval, Turn on rocket Bluetooth first.",
  };
  // The Tracker's line at the top of every screen: one line, its state in words, and one button (WEB.md, The links).
  // Connect when the link is idle; Disconnect while it is connected or the page is retrying. By cable is on the Tracker
  // cable fold. Longer text is cut with an ellipsis; a tap shows it whole without growing the pinned area.
  Session.prototype.lineHtml = function (nowMs) {
    const s = this.linkState(nowMs);
    const word = s === "quiet" ? "no answer " + Math.round((nowMs - this.waiting) / 1000) + " s" : LINK_WORDS[s];
    const why = [LINK_WHY[s], s === "up" ? "" : this.state].filter(Boolean).join(" ");
    const shown = word + (why ? ". " + why : "");
    const held = this.retrying || s === "listening" || s === "connecting" || s === "up" || s === "quiet";
    const tap = s === "cant" ? "" : held
      ? '<button type="button" data-log="disconnect" data-id="0">Disconnect</button>'
      : '<button type="button" data-log="connect" data-id="0">Connect</button>';
    return '<div class="lk lk-' + s + (this.whyOpen ? " open" : "") + '"><div class="lkrow"><span class="lktext" data-why="trk"><b>Tracker:</b><span class="lkcut">' +
      " " + esc(shown) + "</span></span>" + tap + "</div>" +
      (this.whyOpen ? '<p class="why open" data-why="trk">' + esc(shown) + "</p>" : "") + "</div>";
  };
  // A part that folds. The closed summary is one line. Open state lives on the session, so a redraw keeps it.
  Session.prototype.part = function (key, title, body) {
    return '<details class="sub" data-logfold="' + esc(key) + '"' + (this.folds[key] ? " open" : "") +
      '><summary><h2>' + title + '</h2></summary><div class="in">' + body + "</div></details>";
  };
  // The Tracker's paired phones, its own fold under the Tracker section.
  Session.prototype.phonesHtml = function () {
    const n = this.note && this.note.indexOf("Other phones forgotten on the Tracker") === 0 ? this.note : "";
    const body = this.up
      ? '<div class="btns"><button type="button" class="refuse" data-bond="forget">Forget other phones</button></div>' +
        (n ? '<p class="note">' + esc(n) + "</p>" : "") +
        (this.err && this.err.indexOf("Forget other phones") === 0 ? '<p class="note bad">' + esc(this.err) + "</p>" : "")
      : '<p class="note">Connect the Tracker to forget its other phones.</p>';
    return this.part("phones", "Paired phones", body);
  };
  // The Tracker's links, each its own fold under Links.
  Session.prototype.linksHtml = function (nowMs) {
    const s = this.linkState(nowMs);
    const word = s === "quiet" ? "no answer " + Math.round((nowMs - this.waiting) / 1000) + " s" : LINK_WORDS[s];
    const ble = this.overCable ? "not the link in use" : word;
    let out = this.part("trkble", "Tracker Bluetooth", '<div class="card"><div class="row"><span class="k">Tracker</span><span class="v">' + esc(ble) + "</span></div></div>");
    if (this.cable) {
      const cable = this.overCable ? word : "not connected";
      const byCable = this.overCable ? "" :
        '<div class="btns"><button type="button" data-log="cable" data-id="0">By cable</button></div>';
      out += this.part("cable", "Tracker cable", '<div class="card"><div class="row"><span class="k">Cable</span><span class="v">' + esc(cable) + "</span></div></div>" + byCable);
    }
    return out;
  };
  // The text-log card: each path as the Tracker holds it, and one Set per path. The text logger judges;
  // the page shows its answer (channels.md, Text log settings).
  Session.prototype.textlogHtml = function () {
    const t = this.textlog;
    let out = "<h2>Text logs</h2>";
    if (!t) return out + '<p class="note">Reading the text-log settings.</p>';
    if (t.err) return out + '<p class="note bad">' + esc(t.err) + "</p>";
    out += '<div class="card fp">';
    if (t.locked) {
      out += '<p class="note bad">Locked: the Tracker refuses text-log changes from arm until the rocket is unlocked.</p>';
    }
    for (let i = 0; i < TEXTLOG_PATHS.length; i++) {
      const v = this.textlogShown(i);
      const id = ' data-path="' + i + '"';
      const levels = TEXTLOG_LEVELS.map(function (name, n) {
        return '<option value="' + n + '"' + (Number(v.level) === n ? " selected" : "") + ">" + name + "</option>";
      }).join("");
      out += '<div class="row"><span class="k">' + esc(TEXTLOG_PATHS[i]) + '</span><span class="v">' +
        (t.paths[i].enabled ? "on" : "off") + ", " + TEXTLOG_LEVELS[t.paths[i].level] + ", " + kbOf(t.paths[i].rate) + " KB/s, burst " +
        kbOf(t.paths[i].burst) + " KB</span></div>" +
        '<div class="btns"><label><input type="checkbox" data-tl="enabled"' + id + (v.enabled ? " checked" : "") + "> on</label>" +
        '<label>level <select data-tl="level"' + id + ">" + levels + "</select></label>" +
        '<label>KB/s <input type="number" min="0" step="any" inputmode="decimal" data-tl="rate"' + id + ' value="' + esc(v.rate) + '"></label>' +
        '<label>burst KB <input type="number" min="0" step="any" inputmode="decimal" data-tl="burst"' + id + ' value="' + esc(v.burst) + '"></label>' +
        '<button type="button" data-tl="set"' + id + ">Set</button></div>";
    }
    out += "</div>";
    return out + (this.textNote ? '<p class="note">' + esc(this.textNote) + "</p>" : "");
  };
  // The Tracker's logs as HTML. Buttons carry data-log (the action) and data-id (the log). The bond button is on
  // the paired-phones fold (phonesHtml). A list the Tracker has not answered shows as unanswered, never as empty.
  Session.prototype.html = function (nowMs) {
    const self = this;
    const btn = function (act, id, label, cls) {
      return '<button type="button"' + (cls ? ' class="' + cls + '"' : "") + ' data-log="' + act + '" data-id="' + id + '">' + esc(label) + "</button>";
    };
    if (!this.up) {
      return '<p class="note">Connect the Tracker for its logs, the flight profile and the unlock. Its Bluetooth is on at pad Safe, ' +
        "or in Retrieval after Turn on rocket Bluetooth. By cable: a USB cable from a computer running Chrome.</p>";
    }
    const st = this.status;
    if (!st) return '<p class="note bad">' + esc(this.err || "The Tracker's status is not read.") + "</p>";
    let out = '<div class="card">' + roomLines(st).map(function (x) {
      return '<div class="row"><span class="k">' + esc(x.k) + '</span><span class="v' + (x.kind ? " v-" + x.kind : "") + '">' + esc(x.text) + "</span></div>";
    }).join("") + "</div>";
    out += statusReasons(st.send).map(function (t) { return '<p class="note bad">' + esc(t) + "</p>"; }).join("");
    const tail = (this.note ? '<p class="note">' + esc(this.note) + "</p>" : "") + (this.err ? '<p class="note bad">' + esc(this.err) + "</p>" : "") +
      this.textlogHtml();
    if (!this.listed) return out + '<p class="note">Asked the Tracker for its logs: no answer yet.</p>' + tail;
    if (st.logs.length === 0) return out + '<p class="note">No log on the Tracker.</p>' + tail;
    // The logs come in pages of LIST_MAX, newest first. Each page and each log starts folded; a log's closed line is
    // its number and what the Tracker says. A page fold asks for its page, and the oldest page's fold also names the
    // oldest log, with Delete. While a download runs, the other pages wait, so the log being downloaded stays on the
    // list the Tracker checks a send against.
    const total = st.first + st.logs.length + st.older;
    const fold = function (from) {
      const to = Math.min(from + LIST_MAX, total);
      const o = oldestLog(st);
      const oldest = to === total && o && o.unlisted;
      const line = "Logs " + (from + 1) + "–" + to + " · " + (from < st.first ? "newer" : "older" + (oldest ? ": the oldest is Log " + o.logId : ""));
      const answer = oldest && self.verdicts[o.logId] ? '<div class="card"><div class="row"><span class="k">Answer</span><span class="v">' + esc(self.verdicts[o.logId]) + "</span></div></div>" : "";
      return self.part("page-" + from, esc(line),
        answer + '<div class="btns">' + (self.asked ? "" : btn("page", from, "Show logs " + (from + 1) + "–" + to)) +
        (oldest && self.canDelete(o.logId) ? btn("delete", o.logId, "Delete Log " + o.logId + " (oldest)", "refuse") : "") + "</div>");
    };
    for (let from = 0; from < st.first; from += LIST_MAX) out += fold(from);
    const last = st.older > 0 ? -1 : st.logs.length - 1;
    out += st.logs.map(function (l, i) {
      const r = self.copies[l.logId];
      const busy = self.asked === l.logId;
      const foreign = formatText(l);
      const label = !r || !r.offset ? "Download" : r.done ? "Download the rest" : "Resume from " + sizeText(r.offset);
      // A snapshot of an open log that has not grown past it has nothing more to fetch yet.
      const more = !r || !r.done || !l.open || l.sizeBytes > r.offset;
      let acts = busy ? btn("stop", l.logId, "Stop") : foreign || (r && self.checked(l.logId)) || !more ? "" : btn("download", l.logId, label);
      if (r && r.offset) acts += btn("save", l.logId, "Save file") + btn("view", l.logId, "View flight");
      if (self.canMarkCopied(l.logId)) acts += btn("copied", l.logId, "Mark copied");
      if (self.canDelete(l.logId)) acts += btn("delete", l.logId, "Delete Log " + l.logId + " (oldest)", "refuse");
      const named = i === 0 && st.first === 0 ? ", newest" : i === last ? ", oldest" : "";
      // One line of what the Tracker says, one of what this phone holds; the format and storage's answer only when
      // they say something.
      const says = [l.open ? "open, still being written" : closeText(l.closeReason), sizeText(l.sizeBytes),
        l.flight ? "flight" : "no launch", l.copied ? "copied" : "not copied"].join(" · ");
      const line = esc("Log " + l.logId + named + " · " + says);
      return self.part("log-" + l.logId, line,
        '<div class="card"><div class="row"><span class="k">' + esc(self.startText(l, nowMs)) + '</span><span class="v">' + esc(r ? self.copyText(l.logId) : "") + "</span></div>" +
        (foreign ? '<div class="row"><span class="k">Format</span><span class="v v-warn">' + esc(foreign) + "</span></div>" : "") +
        (self.verdicts[l.logId] ? '<div class="row"><span class="k">Answer</span><span class="v">' + esc(self.verdicts[l.logId]) + "</span></div>" : "") +
        "</div>" +
        '<div class="btns">' + acts + "</div>");
    }).join("");
    for (let from = st.first + st.logs.length; from < total; from += LIST_MAX) out += fold(from);
    return out + tail;
  };

  // The page's wiring: the Tracker's logs in region el, redrawn on each change, and its link line through onLine.
  // Its buttons may sit anywhere on the page (the link line is at the top), so taps are heard on the document.
  // onLink(up) tells the control page the Tracker link changed; more.onProfile(bytes) gets the flight profile's read at
  // each connect (flight_profile.js); more.onRoom(text) gets the Arm check's short in words ("" with room, null with no
  // Tracker), for the GO view's hard stops (WEB.md, Rocket: before arming); more.onLine(html) gets the link line.
  function bind(el, onLink, more) {
    more = more || {};
    const session = new Session();
    session.cable = typeof navigator !== "undefined" && !!navigator.serial;
    if (typeof navigator === "undefined" || !navigator.bluetooth) session.setLink(false, "", "cant");
    let shown = "";
    let phones = "";
    let links = "";
    let line = "";
    const phonesEl = typeof document !== "undefined" ? document.getElementById("r-trkPhones") : null;
    const linksEl = typeof document !== "undefined" ? document.getElementById("r-trkLink") : null;
    const draw = function () {
      session.waiting = tracker.waitingSince();
      const now = Date.now();
      const h = session.html(now);
      if (h !== shown) PagePatch.patch(el, shown = h); // in place: a field keeps its focus and text (#1198)
      if (phonesEl) {
        const p = session.phonesHtml();
        if (p !== phones) PagePatch.patch(phonesEl, phones = p);
      }
      if (linksEl) {
        const k = session.linksHtml(now);
        if (k !== links) PagePatch.patch(linksEl, links = k);
      }
      const l = session.lineHtml(now);
      if (l !== line && more.onLine) more.onLine(line = l);
    };
    const room = function () {
      if (more.onRoom) more.onRoom(session.up && session.status ? roomShort(session.status) : null);
    };
    const run = function (cmd) {
      if (!cmd) return;
      tracker.command(cmd.op, cmd.logId, cmd.offset, cmd.flags, cmd.ask).then(function (err) {
        if (err) session.commandFailed(cmd, err);
        draw();
      });
    };
    let hold = false; // auto-reconnect after a Bluetooth drop, until Disconnect
    let beenUp = false; // a drop of a link that was up; a reload's not heard stays as today
    let redialing = false;
    let resume = 0; // the log a drop interrupted, resumed once the list has it again
    const tracker = new Tracker({
      onStatus: function (st, read) {
        if (tracker.dev && tracker.dev.cable) session.overCable = true;
        run(session.onStatus(st, read));
        if (resume && session.up && session.entry(resume)) {
          const id = resume;
          resume = 0;
          run(session.download(id));
        }
        room();
        if (more.onTracker) more.onTracker(session);
        draw();
      },
      onChunk: function (c) {
        run(session.onChunk(c));
        draw();
      },
      onState: function (up, text, link) {
        if (up) {
          beenUp = true;
          // Another Tracker's log of the same id is not the one a drop interrupted.
          if (session.device(tracker.dev && (tracker.dev.cable ? tracker.dev.port : tracker.dev.id || tracker.dev))) {
            resume = 0;
          }
        }
        if (!up && hold && beenUp && session.asked) resume = session.asked;
        session.setLink(up, text, link);
        session.overCable = !!(up && tracker.dev && tracker.dev.cable);
        room();
        if (more.onTracker) more.onTracker(session);
        if (onLink) onLink(up);
        draw();
        // Only a drop (idle) redials: the "connecting" of a Connect tap is not one, so it does not open a second time.
        if (!up && link === "idle" && hold && beenUp && tracker.dev && !tracker.dev.cable) redial();
      },
      onVerdict: function (v) { session.onVerdict(v); draw(); },
      onTextlog: function (p) { session.onTextlog(p); draw(); },
      onProfile: more.onProfile,
    });
    const edited = function (ev) {
      const c = ev.target.closest && ev.target.closest("[data-tl]");
      if (!c || c.dataset.tl === "set") return;
      session.textlogEdit(Number(c.dataset.path), c.dataset.tl, c.type === "checkbox" ? c.checked : c.value);
    };
    el.addEventListener("input", edited);
    el.addEventListener("change", edited);
    const failed = function (e) {
      // Without Web Bluetooth the line stays "can't", so By cable is still the tap that helps.
      session.setLink(false, failText(e), typeof navigator === "undefined" || !navigator.bluetooth ? "cant" : "idle");
      draw();
    };
    // After a Bluetooth drop: the same listen and backoff as the ground station (WEB.md, Waits). Quiet while
    // the Tracker Bluetooth is off; it does not wait for the ground station packet.
    async function redial() {
      const dev = tracker.dev;
      if (redialing || !hold || !dev || dev.cable) return;
      redialing = true;
      session.retrying = true;
      for (let waitMs = 2000; hold && !tracker.connected(); waitMs = Math.min(2 * waitMs, 30000)) {
        session.setLink(false, "link dropped", "listening");
        draw();
        let why = "not heard";
        if (await heard(dev)) {
          if (!hold) break; // Disconnect ended the listen; do not connect
          try { await tracker.open(dev); } catch (e) { why = failText(e); }
        }
        if (!hold) {
          if (tracker.connected()) tracker.disconnect(); // a connect that finished after Disconnect
          break;
        }
        if (tracker.connected()) break;
        session.setLink(false, "Link dropped, trying again in " + waitMs / 1000 + " s: " + why, "idle");
        draw();
        await new Promise(function (ok) { setTimeout(ok, waitMs); });
      }
      session.retrying = false;
      redialing = false;
      draw();
    }
    document.addEventListener("click", function (ev) {
      const sum = ev.target.closest && ev.target.closest("details[data-logfold] > summary");
      if (sum) {
        ev.preventDefault(); // the session holds which parts are open, so a redraw keeps them
        const key = sum.parentElement.dataset.logfold;
        session.folds[key] = !session.folds[key];
        return draw();
      }
      const set = ev.target.closest("button[data-tl]");
      if (set) {
        const req = session.textlogSet(Number(set.dataset.path));
        if (req) tracker.setTextlog(req).then(function (p) { session.textlogAnswered(p); draw(); });
        draw();
        return;
      }
      if (ev.target.closest("[data-why=trk]")) {
        session.whyOpen = !session.whyOpen;
        return draw();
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
      if (act === "connect") { hold = true; tracker.connect(navigator.bluetooth).catch(failed); }
      else if (act === "disconnect") { hold = false; session.retrying = false; resume = 0; tracker.disconnect(); }
      else if (act === "cable") {
        hold = false;
        resume = 0;
        session.overCable = true;
        tracker.connectCable(navigator.serial).then(function () { draw(); }).catch(failed);
      }
      else if (act === "download") run(session.download(id));
      else if (act === "stop") run(session.stop());
      else if (act === "page") run(session.listPage(id));
      else if (act === "copied") run(session.markCopied(id));
      else if (act === "delete") {
        const question = session.deleteQuestion(id);
        if (!question || window.confirm(question)) run(session.deleteLog(id));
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
    if (typeof setInterval === "function") setInterval(function () { tracker.check(); }, CHECK_MS);
    // After a reload: the Tracker Chrome already granted this page (getDevices), once its scan has heard it, with no
    // device list (WEB.md, Connecting). Not heard: its line says so, and Connect opens the list.
    const reconnect = async function () {
      if (!navigator.bluetooth || typeof navigator.bluetooth.getDevices !== "function") return;
      try {
        const dev = (await navigator.bluetooth.getDevices()).find(function (d) { return NAMES.indexOf(d.name) >= 0; });
        if (!dev) return;
        hold = true;
        tracker.hooks.onState(false, "", "listening");
        const yes = await heard(dev);
        if (!hold) return; // Disconnect ended the listen
        if (yes) await tracker.open(dev);
        else tracker.hooks.onState(false, "", "not_heard");
      } catch (e) { failed(e); }
    };
    return { session: session, tracker: tracker, draw: draw, reconnect: reconnect };
  }

  const LogDownload = {
    DEVICE_NAME: DEVICE_NAME,
    SERVICE: SERVICE,
    STATUS: STATUS,
    COMMANDS: COMMANDS,
    DATA: DATA,
    UNLOCK: UNLOCK,
    VERDICT: VERDICT,
    encodeUnlock: encodeUnlock,
    PROFILE: PROFILE,
    TEXTLOG: TEXTLOG,
    exchangeJudged: exchangeJudged,
    parseTextlog: parseTextlog,
    encodeTextlogWrite: encodeTextlogWrite,
    exchangeTextlog: exchangeTextlog,
    textlogAnswerText: textlogAnswerText,
    reviewAddress: reviewAddress,
    exchangeUnlock: exchangeUnlock,
    heard: heard,
    failText: failText,
    HEARD_MS: HEARD_MS,
    QUIET_MS: QUIET_MS,
    CHECK_MS: CHECK_MS,
    CABLE_KEEPALIVE_MS: CABLE_KEEPALIVE_MS,
    encodeUsbFrame: encodeUsbFrame,
    UsbReader: UsbReader,
    CableDevice: CableDevice,
    Tracker: Tracker,
    Session: Session,
    statusReasons: statusReasons,
    roomLines: roomLines,
    roomShort: roomShort,
    PAYLOAD_MAX: PAYLOAD_MAX,
    parseStatus: parseStatus,
    parseChunk: parseChunk,
    encodeCommand: encodeCommand,
    encodeChunk: encodeChunk,
    Receiver: Receiver,
    startInLog: startInLog,
    fileName: fileName,
    deleteText: deleteText,
    formatText: formatText,
    parseVerdict: parseVerdict,
    verdictText: verdictText,
    closeText: closeText,
    forgetOthersText: forgetOthersText,
    bind: bind,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = LogDownload;
  if (typeof globalThis !== "undefined") globalThis.LogDownload = LogDownload;
})();
