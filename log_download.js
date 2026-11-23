/* The Tracker side of the phone page (docs/design/web/WEB.md; tracker/channels.md, Log download; #265): one
 * Bluetooth link to the Tracker (Tracker) for the log download and the rocket-found unlock, and the
 * download as the page shows it (Session). Separate from the ground station link in gs_envelope.js.
 * Wire layout is proto/trk_ble_command.yaml, trk_ble_chunk.yaml and trk_ble_status.yaml (version 2;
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
  const UNLOCK_BYTES = 18;
  const VERSION = 2;
  const PAYLOAD_MAX = 498;
  const MTU_PREFERRED = 517;
  const STATUS_BYTES = 88;
  const LIST_MAX = 4;
  const OP_LIST = 1;
  const OP_SEND = 2;
  const OP_STOP = 3;
  const OP_CONFIRM = 4;
  const OP_DISCARD = 5;
  const FLAG_LAST = 1;
  const FLAG_CORRUPT = 2;
  const FLAG_TRUNCATED = 4;
  const STATUS_REFUSED = 16;
  const LOG_OPEN = 1;
  const LOG_GPS_TIME = 2;
  const UNLOCK_POLL_MS = 200;
  const UNLOCK_POLLS = 10;
  const CRC_POLY = 0xedb88320;

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i];
      for (let bit = 0; bit < 8; bit++) {
        const mask = -(crc & 1);
        crc = (crc >>> 1) ^ (CRC_POLY & mask);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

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
        open: (m.log_flags[i] & LOG_OPEN) !== 0,
        gpsTime: (m.log_flags[i] & LOG_GPS_TIME) !== 0,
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

  // Write the relay's signed 18-byte uplink and read the rocket's one-byte cmd_result. The answer
  // reads 0 until lora and flight have judged it, so the read repeats a few times. The characteristic
  // decides nothing: lora checks the bytes and flight judges the unlock.
  function exchangeUnlock(ch, bytes, waitMs) {
    const body = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (body.length !== UNLOCK_BYTES) return Promise.reject(new Error("signed unlock is 18 bytes"));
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

  // The status flags as the reasons the page shows (proto/trk_ble_status.yaml flags). sending is a
  // state, not a reason, so it has no text here.
  const STATUS_REASON = [
    [STATUS_REFUSED, "download refused: the Tracker sends logs only on the pad, safe, or in Retrieval"],
    [2, "the last request named a log the Tracker does not have; the list is read again"],
    [4, "the last request asked for a byte past the end of the log"],
    [8, "a stored record is too big for one chunk"],
  ];
  const STATUS_SENDING = 1;
  function statusReasons(flags) {
    return STATUS_REASON.filter(function (r) { return flags & r[0]; }).map(function (r) { return r[1]; });
  }

  // The Tracker's room facts as lines (proto/trk_ble_status.yaml room, storage's logger_health flags).
  // Which of them block or warn is flight's and the health board's (channels.md); the page only says them.
  const ROOM = { open: 1, closed_waiting: 2, flash_fault: 4, room_low_ok: 8, room_full_ok: 16 };
  function roomLines(st) {
    const out = [{ k: "Free space", text: sizeText(st.freeBytes), kind: "" }];
    if (st.room & ROOM.flash_fault) out.push({ k: "Flash", text: "fault: the Tracker cannot write its log", kind: "stop" });
    if (st.room & ROOM.closed_waiting) out.push({ k: "Waiting", text: "a closed log: download and clear it, or discard it", kind: "warn" });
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

  function discardText(logId) {
    return "Discard log " + (logId >>> 0) + " WITHOUT a copy? This cannot be undone.";
  }

  // The one connection to the Tracker (channels.md, Log download): status notifications, the commands
  // characteristic, data chunks and the unlock. hooks: onStatus(parsed), onChunk(parsed), onState(up, text).
  const NAMES = [DEVICE_NAME, "HTG4-TRK"]; // the XIAO and the HT-G4 board (channels.md, The GATT layout)
  function Tracker(hooks) {
    this.hooks = hooks;
    this.dev = null;
    this.chr = null; // { status, commands, data, unlock }
    this.watched = null;
    this.writing = Promise.resolve();
  }
  Tracker.prototype.connected = function () {
    return !!this.chr && !!this.dev && !!this.dev.gatt && this.dev.gatt.connected;
  };
  // Opens the device list (or reuses the device picked before) and subscribes.
  Tracker.prototype.connect = async function (bluetooth) {
    const dev = this.dev || await bluetooth.requestDevice({
      filters: NAMES.map(function (n) { return { name: n }; }).concat([{ services: [SERVICE] }]),
      optionalServices: [SERVICE],
    });
    return this.open(dev);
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
    };
    chr.status.addEventListener("characteristicvaluechanged", function (ev) { h.onStatus(parseStatus(ev.target.value)); });
    chr.data.addEventListener("characteristicvaluechanged", function (ev) { h.onChunk(parseChunk(ev.target.value)); });
    await chr.status.startNotifications();
    await chr.data.startNotifications();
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
    return this.command(OP_LIST, 0, 0);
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
  // The signed unlock bytes from the ground station; resolves with the Tracker's one-byte answer.
  Tracker.prototype.unlock = function (bytes) {
    if (!this.connected()) return Promise.reject(new Error("not connected to the Tracker"));
    return exchangeUnlock(this.chr.unlock, bytes);
  };

  function Receiver(logId, sizeBytes) {
    this.logId = logId >>> 0;
    this.sizeBytes = sizeBytes;
    this.offset = 0;
    this.parts = [];
    this.done = sizeBytes === 0;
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
    if (chunk.flags & FLAG_CORRUPT) this.corrupt = true;
    if (chunk.flags & FLAG_TRUNCATED) this.truncated = true;
    if (chunk.flags & FLAG_LAST || (this.sizeBytes !== 0 && this.offset >= this.sizeBytes)) this.done = true;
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

  const LOG_SYNC = 0x4cc3;
  const LOG_NAME_TYPE = 0x000b;
  const LOG_HEADER = 16; // proto/log_record.yaml version 2
  const LOG_CRC = 4;
  const LOG_PAYLOAD_MAX = 1024;
  const LOG_NAME_MAX = 46;

  function nameChar(c) {
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;
  }

  function nameInLog(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let found = "";
    let off = 0;
    while (off + LOG_HEADER + LOG_CRC <= data.length) {
      const sync = data[off] | (data[off + 1] << 8);
      if (sync !== LOG_SYNC) {
        off += 1;
        continue;
      }
      const type = data[off + 2] | (data[off + 3] << 8);
      const len = data[off + 6] | (data[off + 7] << 8);
      const frame = LOG_HEADER + len + LOG_CRC;
      if (len > LOG_PAYLOAD_MAX || off + frame > data.length) {
        off += 1;
        continue;
      }
      const body = data.subarray(off, off + LOG_HEADER + len);
      const crcAt = off + LOG_HEADER + len;
      const crc = (data[crcAt] | (data[crcAt + 1] << 8) | (data[crcAt + 2] << 16) | (data[crcAt + 3] << 24)) >>> 0;
      if (crc32(body) !== crc) {
        off += 1;
        continue;
      }
      if (type === LOG_NAME_TYPE && len >= 2) {
        const nameLen = data[off + LOG_HEADER + 1];
        if (nameLen > 0 && nameLen <= LOG_NAME_MAX && 2 + nameLen <= len) {
          let text = "";
          let ok = true;
          for (let i = 0; i < nameLen; i++) {
            const c = data[off + LOG_HEADER + 2 + i];
            if (!nameChar(c)) {
              ok = false;
              break;
            }
            text += String.fromCharCode(c);
          }
          if (ok) found = text;
        }
      }
      off += frame;
    }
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
  // resumed after a reboot (David, 2026-11-22, #592; DESIGN.md, Time: conversion to GPS time happens
  // when the log is read). The flight header's board time, converted with the newest valid time model
  // the opening boot recorded, as storage converts it (timemodel::gps_us). The opening boot ends where
  // record time steps back. null when the copy holds no header yet, or that boot recorded no valid
  // model. M: the generated codec (proto/gen/htg4_msg.js), the browser's HTG4Msg by default.
  function startInLog(bytes, M) {
    M = M || globalThis.HTG4Msg;
    if (!M || !bytes || bytes.length === 0) return null;
    let start = null;
    let prev = null;
    let model = null;
    for (const r of M.decodeLog(bytes).records) {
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

  // The saved file's name (David, 2026-11-22, #621; DESIGN.md, Time: the page is the one place GPS time
  // becomes UTC). The log's GPS start, read from the copy (startInLog), gives YYYYMMDD-HHMMSSZ-<board>.
  // A copy with no start keeps the name the board wrote when the log opened (boot-NNNNNN-<board>), and
  // without that the log id. M: the generated codec, the browser's HTG4Msg by default.
  function fileName(logId, bytes, M) {
    const named = bytes ? nameInLog(bytes) : "";
    const us = bytes ? startInLog(bytes, M) : null;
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
    this.sending = 0; // the log a send was asked for, 0 when none
    this.note = "";
    this.err = "";
  }
  Session.prototype.setLink = function (up, text) {
    this.up = up;
    this.state = text;
    if (!up) this.sending = 0;
  };
  Session.prototype.entry = function (logId) {
    const logs = this.status ? this.status.logs : [];
    return logs.find(function (l) { return l.logId === logId; }) || null;
  };
  Session.prototype.onStatus = function (st) {
    if (st.err || st.version !== VERSION) {
      this.err = "Tracker status not read: " + (st.err || "version " + st.version);
      return;
    }
    this.err = "";
    this.status = st;
    // An open log grows: a copy that reached the end it had is not complete any more.
    const self = this;
    st.logs.forEach(function (l) {
      const r = self.copies[l.logId];
      if (!r) return;
      r.sizeBytes = l.sizeBytes;
      r.done = r.offset >= l.sizeBytes && (!l.open || r.done);
    });
    if (!(st.flags & STATUS_SENDING)) this.sending = 0;
  };
  // Send log X from byte N: from the start, or from where the page's copy stopped (resume after a drop).
  // Returns the command to write, or null.
  Session.prototype.download = function (logId) {
    const l = this.entry(logId);
    if (!l) return null;
    let r = this.copies[logId];
    if (!r) r = this.copies[logId] = new Receiver(logId, l.sizeBytes);
    this.sending = logId;
    this.note = "";
    return { op: OP_SEND, logId: logId, offset: r.offset };
  };
  Session.prototype.stop = function () {
    this.sending = 0;
    return { op: OP_STOP, logId: 0, offset: 0 };
  };
  // A data chunk. Returns a command to write when the page must ask again from its last good offset
  // (a failed CRC or a gap), else null. A chunk of a log the page did not ask for is ignored.
  Session.prototype.onChunk = function (chunk) {
    const r = this.copies[this.sending];
    if (!r) return null;
    const got = r.accept(chunk);
    if (got.ok) {
      this.note = "";
      if (r.done) this.sending = 0;
      return null;
    }
    if (got.reason === "log") return null;
    this.note = "chunk " + got.reason + " at byte " + r.offset + ", asking again from there";
    return { op: OP_SEND, logId: r.logId, offset: r.offset };
  };
  // A full, checked copy: every byte of a closed log, each chunk through its CRC (WEB.md).
  Session.prototype.checked = function (logId) {
    const l = this.entry(logId);
    const r = this.copies[logId];
    return !!l && !!r && !l.open && r.done && r.offset === l.sizeBytes;
  };
  // Clear appears only for a checked copy that is saved to the phone (David, 2026-11-11).
  Session.prototype.canClear = function (logId) {
    const r = this.copies[logId];
    return this.checked(logId) && this.saved[logId] === r.offset;
  };
  Session.prototype.clear = function (logId) {
    if (!this.canClear(logId)) return null;
    this.note = "Clear sent for log " + logId + "; the Tracker clears it on the ground, disarmed";
    return { op: OP_CONFIRM, logId: logId, offset: 0 };
  };
  // Discard without download. The page asks first (discardText); this is the command after a yes.
  Session.prototype.discard = function (logId) {
    if (!this.entry(logId)) return null;
    delete this.copies[logId];
    delete this.saved[logId];
    delete this.starts[logId];
    this.note = "Discard sent for log " + logId;
    return { op: OP_DISCARD, logId: logId, offset: 0 };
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
  // its copy after download (David, 2026-11-22, #592).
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
    return (this.sending === logId ? "downloading " : "have ") + r.offset + " of " + r.sizeBytes + " bytes" + dmg;
  };
  // The Bench tab's Tracker card as HTML. Buttons carry data-log (the action) and data-id (the log).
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
      return out + '<div class="btns">' + btn("connect", 0, "Connect Tracker") + "</div>" +
        '<p class="note">A second Bluetooth link, to the rocket itself: on the pad while safe, or in Retrieval after Turn on rocket Bluetooth.</p>';
    }
    out += statusReasons(st ? st.flags : 0).map(function (t) { return '<p class="note bad">' + esc(t) + "</p>"; }).join("");
    const tail = (this.note ? '<p class="note">' + esc(this.note) + "</p>" : "") + (this.err ? '<p class="note bad">' + esc(this.err) + "</p>" : "");
    if (!st || st.logs.length === 0) return out + '<p class="note">No log on the Tracker.</p>' + tail;
    out += st.logs.map(function (l, i) {
      const r = self.copies[l.logId];
      const busy = self.sending === l.logId;
      let acts = busy ? btn("stop", l.logId, "Stop") : r && self.checked(l.logId) ? "" :
        btn("download", l.logId, r && r.offset ? "Resume from byte " + r.offset : "Download");
      if (r && r.offset) acts += btn("save", l.logId, "Save file") + btn("view", l.logId, "View flight");
      if (self.canClear(l.logId)) acts += btn("clear", l.logId, "Clear");
      if (!busy) acts += btn("discard", l.logId, "Discard without download", "refuse");
      return '<div class="log' + (i === 0 ? " newest" : "") + '"><div class="row"><span class="k">Log ' + l.logId + (i === 0 ? ", newest" : "") +
        '</span><span class="v">' + (l.open ? "open" : "closed") + ", " + sizeText(l.sizeBytes) + "</span></div>" +
        '<div class="row"><span class="k">Start</span><span class="v">' + esc(self.startText(l, nowMs)) + "</span></div>" +
        (r ? '<div class="row"><span class="k">This phone</span><span class="v">' + esc(self.copyText(l.logId)) + "</span></div>" : "") +
        '<div class="btns">' + acts + "</div></div>";
    }).join("");
    return out + tail;
  };

  // The page's wiring: the Bench tab's Tracker card in region el, redrawn on each change. ask(text)
  // is the browser's confirm; onLink(up) tells the control page the Tracker link changed.
  function bind(el, onLink) {
    const session = new Session();
    let shown = "";
    const draw = function () {
      const h = session.html(Date.now());
      if (h !== shown) el.innerHTML = shown = h;
    };
    const tracker = new Tracker({
      onStatus: function (st) { session.onStatus(st); draw(); },
      onChunk: function (c) {
        const again = session.onChunk(c);
        if (again) tracker.command(again.op, again.logId, again.offset);
        draw();
      },
      onState: function (up, text) { session.setLink(up, text); if (onLink) onLink(up); draw(); },
    });
    const run = function (cmd) {
      if (!cmd) return;
      tracker.command(cmd.op, cmd.logId, cmd.offset).then(function (err) {
        if (err) session.err = "write failed: " + err;
        draw();
      });
    };
    el.addEventListener("click", function (ev) {
      const b = ev.target.closest("button[data-log]");
      if (!b) return;
      const id = Number(b.dataset.id);
      const act = b.dataset.log;
      if (act === "connect") {
        if (!navigator.bluetooth) session.setLink(false, "no Web Bluetooth (need Chrome, HTTPS)");
        else tracker.connect(navigator.bluetooth).catch(function (e) { session.setLink(false, String(e.message || e)); draw(); });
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
    UNLOCK_BYTES: UNLOCK_BYTES,
    reviewAddress: reviewAddress,
    exchangeUnlock: exchangeUnlock,
    Tracker: Tracker,
    Session: Session,
    statusReasons: statusReasons,
    roomLines: roomLines,
    PAYLOAD_MAX: PAYLOAD_MAX,
    MTU_PREFERRED: MTU_PREFERRED,
    VERSION: VERSION,
    OP_LIST: OP_LIST,
    OP_SEND: OP_SEND,
    OP_STOP: OP_STOP,
    OP_CONFIRM: OP_CONFIRM,
    OP_DISCARD: OP_DISCARD,
    FLAG_LAST: FLAG_LAST,
    FLAG_CORRUPT: FLAG_CORRUPT,
    FLAG_TRUNCATED: FLAG_TRUNCATED,
    STATUS_REFUSED: STATUS_REFUSED,
    crc32: crc32,
    parseStatus: parseStatus,
    parseChunk: parseChunk,
    encodeCommand: encodeCommand,
    encodeChunk: encodeChunk,
    Receiver: Receiver,
    nameInLog: nameInLog,
    startInLog: startInLog,
    fileName: fileName,
    confirmText: confirmText,
    discardText: discardText,
    bind: bind,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = LogDownload;
  if (typeof globalThis !== "undefined") globalThis.LogDownload = LogDownload;
})();
