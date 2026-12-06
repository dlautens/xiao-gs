/* The flight profile on the phone page (docs/design/web/WEB.md, Bench tab and Pad tab; tracker/flight.md, The
 * flight profile; tracker/channels.md, Flight profile; #778). The Bench tab's builder and standard profiles, and
 * the Pad tab's summary line. The Tracker holds the profile and judges every write: the page reads what is on
 * the Tracker, puts a record together, sends it, and shows the Tracker's answer. It decides nothing about it.
 * Wire layout is proto/trk_profile.yaml inside trk_ble_profile_write.yaml (the write) and trk_ble_profile.yaml
 * (the read), all through the generated codec. The link is log_download.js's Tracker, on the flight-profile
 * characteristic. Browser: globalThis.FlightProfile. Node: module.exports. */
(function () {
  "use strict";
  const READ_BYTES = 140;
  const NAME_BYTES = 30; // proto/trk_profile.yaml name: UTF-8, 0-padded
  // The expected flight time and the Boost time within it, as flight checks them (profile.hpp, check_layout;
  // flight.md, The flight profile; #1228). The default Boost time is the firmware's (kDefaultBoostS).
  const EXPECTED_MIN_S = 60;
  const EXPECTED_MAX_S = 7200;
  const BOOST_MIN_S = 1;
  const DEFAULT_BOOST_S = 30;
  const PRESETS_MAX = 4; // proto/trk_profile.yaml: up to four retrieval presets
  const PRESET_NAME_BYTES = 12; // each preset's name in preset_name
  const U32_MAX = 0xffffffff;
  // Where this phone keeps the last profile the Tracker saved, to send again after a new image clears it
  // (WEB.md, Bench tab; #328). A convenience only: what is on the Tracker always comes from its read.
  const SAVED_KEY = "htg4.flightProfile.lastSaved";
  const U16_MAX = 0xffff;

  // The standard profiles (#778): each sent as it is, in one tap, with the retrieval presets the Tracker
  // holds now, starting from the first (#328). The Tracker judges each like any other write; an HT-G4 board
  // refuses the emulated Guide.
  const STANDARD = [
    { key: "plain", label: "Plain", name: "Plain", guide: "none", seconds: 600, boostS: DEFAULT_BOOST_S, preset: 0, rawAccel: false },
    { key: "guided", label: "Guided", name: "Guided", guide: "real", seconds: 600, boostS: DEFAULT_BOOST_S, preset: 0, rawAccel: false },
    { key: "bench", label: "Bench, emulated Guide", name: "Bench emulated Guide", guide: "emulated", seconds: 600, boostS: DEFAULT_BOOST_S, preset: 0, rawAccel: false },
  ];

  // The raw 1600 Hz accelerometer log (proto/trk_profile.yaml options; tracker/sensors/accelerometer.md, Rates).
  const RAW = { off: "off", on: "on, 1600 Hz in the event windows" };

  // The page's words for each profile_guide value (proto/trk_profile.yaml).
  const GUIDE = { none: "no Guide", real: "real Guide", emulated: "emulated Guide (XIAO bench)" };

  // The page's words for each profile_write_result (proto/trk_ble_profile.yaml): the Tracker's answer.
  const RESULT = {
    saved: "Saved on the Tracker.",
    wrong_state: "Refused: the Tracker takes a new profile only on the pad in Safe.",
    bad_record: "Refused: the Tracker could not read that profile.",
    out_of_range: "Refused: the expected flight time, the Boost time or a retrieval preset is outside what the Tracker accepts.",
    no_such_preset: "Refused: the Tracker has no such retrieval preset.",
    guide_not_in_build: "Refused: this Tracker's build does not have that Guide.",
    store_failed: "Refused: the Tracker could not save it. The last good profile stays.",
  };

  // The generated codec (proto/gen/htg4_msg.js): the browser's HTG4Msg, or the file beside the repo in Node.
  function codec(M) {
    if (M) return M;
    if (globalThis.HTG4Msg) return globalThis.HTG4Msg;
    if (typeof require === "function") return require("../../../proto/gen/htg4_msg.js");
    throw new Error("the generated codec is not loaded");
  }

  function bytesOf(buf) {
    if (buf instanceof Uint8Array) return buf;
    if (buf instanceof DataView) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    return new Uint8Array(buf);
  }

  function esc(t) {
    return String(t).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function nameBytes(name) {
    return new TextEncoder().encode(String(name));
  }

  function nameOf(bytes) {
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(Uint8Array.from(end < 0 ? bytes : bytes.slice(0, end)));
  }

  function guides(M) {
    return codec(M).TABLE.enums.profile_guide.values;
  }

  // The flight-profile characteristic's read: the profile in use (the saved record, or the default with
  // defaultInUse) and the last write judged since boot. {err} when it can't be read.
  function parseProfile(buf, M) {
    const C = codec(M);
    const bytes = bytesOf(buf);
    if (bytes.length !== READ_BYTES) return { err: "the flight profile is " + bytes.length + " bytes" };
    let m;
    let r;
    try {
      m = C.decodeWire("trk_ble_profile", bytes);
      r = C.decodeWire("trk_profile", Uint8Array.from(m.record));
    } catch (e) {
      return { err: "not a flight profile: " + String(e.message || e) };
    }
    const flags = C.bitNames(C.fieldOf("trk_ble_profile", "flags"), m.flags);
    const presets = [];
    for (let i = 0; i < r.presets && i < PRESETS_MAX; i++) {
      presets.push({
        number: i,
        label: nameOf(r.preset_name.slice(i * PRESET_NAME_BYTES, (i + 1) * PRESET_NAME_BYTES)) || "preset " + i,
        fastS: r.preset_fast_s[i], windowS: r.preset_window_s[i], firstS: r.preset_first_s[i],
        capS: r.preset_cap_s[i], growth: r.preset_growth[i],
      });
    }
    const parsed = {
      defaultInUse: flags.indexOf("default_in_use") >= 0,
      judged: flags.indexOf("judged") >= 0,
      result: C.enumName(C.fieldOf("trk_ble_profile", "result"), m.result) || "unknown",
      writeId: m.write_id,
      record: {
        guide: C.enumName(C.fieldOf("trk_profile", "guide"), r.guide) || "unknown",
        preset: r.start_preset,
        seconds: r.expected_flight_s,
        boostS: r.boost_s,
        rawAccel: C.bitNames(C.fieldOf("trk_profile", "options"), r.options).indexOf("raw_accel_log") >= 0,
        name: nameOf(r.name),
        presets: presets,
      },
    };
    // trk_ble_profile has no field today. A later codec that puts one on the read is shown, and nothing is filled in here.
    if (typeof m.field === "string" && m.field) parsed.field = m.field;
    return parsed;
  }

  // The write: req = {writeId, guide (a profile_guide name), preset, seconds, boostS, rawAccel, name, presets},
  // presets as parseProfile gives them ({label, fastS, windowS, firstS, capS, growth}). Values are checked first
  // (checkRecord); the Tracker judges again.
  function encodeProfileWrite(req, M) {
    const C = codec(M);
    const name = new Uint8Array(NAME_BYTES);
    name.set(nameBytes(req.name));
    const rawBit = C.fieldOf("trk_profile", "options").bits.raw_accel_log;
    const list = req.presets || [];
    const zeros = function () { return [0, 0, 0, 0]; };
    const fast = zeros(), win = zeros(), first = zeros(), cap = zeros(), growth = zeros();
    const pname = new Uint8Array(PRESETS_MAX * PRESET_NAME_BYTES);
    list.slice(0, PRESETS_MAX).forEach(function (p, i) {
      fast[i] = p.fastS; win[i] = p.windowS; first[i] = p.firstS; cap[i] = p.capS; growth[i] = p.growth;
      pname.set(nameBytes(p.label).slice(0, PRESET_NAME_BYTES), i * PRESET_NAME_BYTES);
    });
    const record = C.encodeWire("trk_profile", {
      guide: guides(C)[req.guide], start_preset: req.preset, expected_flight_s: req.seconds, boost_s: req.boostS,
      options: req.rawAccel ? 1 << rawBit : 0, presets: list.length, name: name,
      preset_fast_s: fast, preset_window_s: win, preset_first_s: first, preset_cap_s: cap,
      preset_growth: growth, preset_name: pname,
    });
    return C.encodeWire("trk_ble_profile_write", { pad0: 0, write_id: req.writeId >>> 0, record: record });
  }

  // Why a record can't be put into the write, or "". The expected flight time and the Boost time are checked as
  // flight checks them; for the rest, only what the bytes can hold: the Tracker judges the preset ranges, the
  // starting preset and whether its build has the Guide.
  function checkRecord(rec, M) {
    if (!Number.isInteger(rec.seconds) || rec.seconds < EXPECTED_MIN_S || rec.seconds > EXPECTED_MAX_S) {
      return "Expected flight time: " + EXPECTED_MIN_S / 60 + " to " + EXPECTED_MAX_S / 60 + " minutes, in whole seconds.";
    }
    if (!Number.isInteger(rec.boostS) || rec.boostS < BOOST_MIN_S || rec.boostS > rec.seconds) {
      return "Boost time: whole seconds, from " + BOOST_MIN_S + " up to the expected flight time.";
    }
    if (nameBytes(rec.name).length > NAME_BYTES) return "Name or note: at most " + NAME_BYTES + " bytes.";
    if (!(rec.guide in guides(M))) return "Pick a Guide choice.";
    if (!Number.isInteger(rec.preset) || rec.preset < 0 || rec.preset > 0xff) return "Pick a retrieval preset.";
    const list = rec.presets || [];
    if (!list.length || list.length > PRESETS_MAX) return "Read the Tracker's retrieval presets first.";
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const n = "Preset " + (i + 1) + ": ";
      if (nameBytes(p.label).length > PRESET_NAME_BYTES) return n + "the name is at most " + PRESET_NAME_BYTES + " bytes.";
      if (!fits(p.windowS, U16_MAX)) return n + "the landing window is a number of minutes.";
      if (!fits(p.firstS, U16_MAX)) return n + "the first wake is a number of minutes.";
      if (!fits(p.fastS, U32_MAX)) return n + "the fast phase is a number of hours.";
      if (!fits(p.growth, 0xff)) return n + "pick a growth.";
      if (!fits(p.capS, U16_MAX)) return n + "the longest wait is a number of minutes.";
    }
    return "";
  }

  function fits(v, max) {
    return Number.isInteger(v) && v >= 0 && v <= max;
  }

  function minutesText(seconds) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (!m) return s + " s";
    return m + " min" + (s ? " " + s + " s" : "");
  }

  function presetText(presets, n) {
    const p = presets.find(function (x) { return x.number === n; });
    return p ? p.label : "preset " + n;
  }

  // The Tracker's answer to a write, as the line the page shows. The result does not name a field (#1200).
  // When a read carries one (p.field), the line names it; the page does not invent a name.
  function answerText(p) {
    if (p.err) return "Profile not sent: " + p.err;
    const line = RESULT[p.result] || "The Tracker gave no answer to the profile write.";
    return p.field ? p.field + ": " + line : line;
  }

  /* The flight profile as the page shows it. The page's only state is the draft in the builder's controls
   * (dropped at each read from the Tracker) and the last answer's line; what is on the Tracker always
   * comes from its read. opts: msg (the codec), storage (where the last saved profile is kept; the browser's
   * localStorage by default, none when it can't be used). */
  function Card(opts) {
    this.M = codec(opts && opts.msg);
    this.store = opts && opts.storage !== undefined ? opts.storage : browserStorage();
    this.pending = null; // the last write sent, kept once the Tracker answers saved
    this.read = null; // parseProfile of the Tracker's read, {err}, or null before one
    this.draft = {}; // field -> what the control holds before Send
    this.note = ""; // why a send was not made (the values do not fit the record)
    this.answer = ""; // the Tracker's answer to the last send, shown on the On the Tracker card
    this.answerBad = false;
    this.writeId = (Date.now() >>> 0) || 1; // names each write; the read answers with it
  }
  // The Tracker link dropped: nothing is known about the Tracker's profile until the next read.
  Card.prototype.setLink = function (up) {
    if (up) return;
    this.read = null;
    this.note = "";
    this.answer = "";
    this.answerBad = false;
  };
  // The Tracker's read, raw: at connect (null on a build with no profile characteristic).
  Card.prototype.onBytes = function (bytes) {
    this.onRead(bytes ? parseProfile(bytes, this.M) : { err: "this Tracker build has no flight profile" });
  };
  Card.prototype.onRead = function (p) {
    this.read = p;
    if (p.err) return;
    this.draft = {};
    this.answer = p.judged ? answerText(p) : "";
    this.answerBad = !!(this.answer && p.result !== "saved");
  };
  // The retrieval presets by number and name: the Tracker's, else the last profile this phone saved on it, else
  // none. The Flight tab's preset buttons use them (the ground station link carries no names).
  Card.prototype.presetList = function () {
    if (this.read && !this.read.err && this.read.record.presets.length) return this.read.record.presets;
    const saved = this.saved();
    return saved ? saved.presets.map(function (p, i) { return Object.assign({ number: i }, p); }) : [];
  };
  // True when presetList came from this phone's copy, because the Tracker has not been read.
  Card.prototype.presetsFromPhone = function () {
    if (this.read && !this.read.err && this.read.record.presets.length) return false;
    return !!this.saved();
  };
  // The last profile the Tracker saved from this phone, as a write request without its id, or null.
  Card.prototype.saved = function () {
    if (!this.store) return null;
    try {
      const v = JSON.parse(this.store.getItem(SAVED_KEY) || "null");
      return v && Array.isArray(v.presets) && v.presets.length ? v : null;
    } catch (e) {
      return null;
    }
  };
  function browserStorage() {
    try {
      return typeof localStorage !== "undefined" ? localStorage : null;
    } catch (e) {
      return null;
    }
  }
  Card.prototype.edit = function (field, value) {
    const m = /^p\.(\d+)\.(label|window|first|fast|growth|cap)$/.exec(field);
    if (m) this.editPreset(Number(m[1]), m[2], value);
    else this.draft[field] = value;
  };
  // The preset editor's rows as the controls show them: the draft, else the Tracker's presets, in the units
  // the page asks for (minutes and hours).
  Card.prototype.shownPresets = function () {
    if (this.draft.presets) return this.draft.presets;
    const have = this.read && !this.read.err ? this.read.record.presets : [];
    return have.map(function (p) {
      return { label: p.label, window: String(p.windowS / 60), first: String(p.firstS / 60), fast: String(p.fastS / 3600),
        growth: String(p.growth), cap: String(p.capS / 60) };
    });
  };
  // A preset control edited (field "p.<i>.<knob>"), or one added or removed: held in the draft until Send.
  Card.prototype.editPreset = function (i, knob, value) {
    this.draft.presets = this.shownPresets().map(function (p) { return Object.assign({}, p); });
    if (this.draft.presets[i]) this.draft.presets[i][knob] = value;
  };
  Card.prototype.addPreset = function () {
    const list = this.shownPresets().map(function (p) { return Object.assign({}, p); });
    if (list.length >= PRESETS_MAX) return;
    list.push({ label: "Preset " + (list.length + 1), window: "1", first: "1", fast: "0", growth: "2", cap: "15" });
    this.draft.presets = list;
  };
  Card.prototype.removePreset = function (i) {
    const list = this.shownPresets().map(function (p) { return Object.assign({}, p); });
    if (list.length <= 1 || i < 0 || i >= list.length) return;
    list.splice(i, 1);
    this.draft.presets = list;
    const start = Number(this.shown().preset);
    if (start >= list.length) this.draft.preset = String(list.length - 1);
    else if (start > i) this.draft.preset = String(start - 1);
  };
  // The editor's rows as the write carries them; a value that is not a number reads as NaN, which checkRecord
  // refuses.
  Card.prototype.draftPresets = function () {
    const num = function (t, scale) {
      const v = String(t).trim() === "" ? NaN : Number(t);
      return Math.round(v * scale);
    };
    return this.shownPresets().map(function (p) {
      return { label: p.label, windowS: num(p.window, 60), firstS: num(p.first, 60), fastS: num(p.fast, 3600),
        growth: num(p.growth, 1), capS: num(p.cap, 60) };
    });
  };
  // What the builder's controls show: the draft over the record on the Tracker.
  Card.prototype.shown = function () {
    const have = this.read && !this.read.err ? this.read.record : { guide: "none", preset: 0, seconds: 600, boostS: DEFAULT_BOOST_S, rawAccel: false, name: "" };
    const d = this.draft;
    return {
      name: d.name !== undefined ? d.name : have.name,
      minutes: d.minutes !== undefined ? d.minutes : String(have.seconds / 60),
      boost: d.boost !== undefined ? d.boost : String(have.boostS),
      guide: d.guide !== undefined ? d.guide : have.guide,
      preset: d.preset !== undefined ? d.preset : String(have.preset),
      raw: d.raw !== undefined ? d.raw : (have.rawAccel ? "on" : "off"),
    };
  };
  Card.prototype.request = function (rec) {
    const why = checkRecord(rec, this.M);
    if (why) {
      this.note = why;
      return null;
    }
    this.writeId = (this.writeId + 1) >>> 0 || 1;
    this.note = "";
    this.pending = { writeId: this.writeId, guide: rec.guide, preset: rec.preset, seconds: rec.seconds, boostS: rec.boostS, rawAccel: !!rec.rawAccel, name: rec.name, presets: rec.presets };
    return this.pending;
  };
  // Send from the builder: the write to send, or null (and a note) when the controls don't fit the record.
  Card.prototype.send = function () {
    const v = this.shown();
    const minutes = String(v.minutes).trim() === "" ? NaN : Number(v.minutes);
    const boost = String(v.boost).trim() === "" ? NaN : Number(v.boost);
    return this.request({ name: v.name, seconds: Math.round(minutes * 60), boostS: boost, guide: v.guide, preset: Number(v.preset), rawAccel: v.raw === "on", presets: this.draftPresets() });
  };
  // Send again the last profile the Tracker saved from this phone (after a new image left the default in use).
  Card.prototype.resend = function () {
    const s = this.saved();
    if (!s) return null;
    return this.request({ name: s.name, seconds: s.seconds, boostS: s.boostS, guide: s.guide, preset: s.preset, rawAccel: s.rawAccel, presets: s.presets });
  };
  // Send a standard profile as it is.
  Card.prototype.sendStandard = function (key) {
    const s = STANDARD.find(function (x) { return x.key === key; });
    if (!s) return null;
    return this.request({ name: s.name, seconds: s.seconds, boostS: s.boostS, guide: s.guide, preset: s.preset, rawAccel: s.rawAccel, presets: this.heldPresets() });
  };
  // The presets a write carries: the ones on the Tracker, sent back as they are.
  Card.prototype.heldPresets = function () {
    return this.read && !this.read.err ? this.read.record.presets : [];
  };
  // The Tracker's answer to a Send: its line on the On the Tracker card, and the profile it now holds.
  // A refusal keeps the draft, so what was sent stays in the builder (#1200). A save clears it.
  Card.prototype.answered = function (p) {
    this.answer = answerText(p);
    this.answerBad = p.result !== "saved";
    this.note = "";
    if (p.err) return;
    this.read = p;
    if (p.result !== "saved") return;
    this.draft = {};
    // Kept on this phone once the Tracker says it saved this very write.
    const w = this.pending;
    if (w && p.result === "saved" && p.writeId === w.writeId && this.store) {
      const keep = Object.assign({}, w);
      delete keep.writeId;
      try {
        this.store.setItem(SAVED_KEY, JSON.stringify(keep));
      } catch (e) { /* a convenience only */ }
    }
  };
  Card.prototype.encode = function (req) {
    return encodeProfileWrite(req, this.M);
  };
  Card.prototype.parse = function (bytes) {
    return parseProfile(bytes, this.M);
  };
  // The Pad tab's lines (WEB.md, Pad tab before arming): the saved name or note and whether this flight uses
  // a Guide, from the Tracker's read. null while the Tracker is not connected.
  Card.prototype.summary = function (up) {
    if (!up) return null;
    const p = this.read;
    if (!p) return { profile: "reading from the Tracker", guide: "" };
    if (p.err) return { profile: "not read: " + p.err, guide: "" };
    const r = p.record;
    return {
      profile: (r.name || "no name") + (p.defaultInUse ? " (default, none saved)" : ""),
      guide: GUIDE[r.guide] || "Guide " + r.guide,
    };
  };
  function rowOf(k, v, bad) {
    return '<div class="row"><span class="k">' + esc(k) + '</span><span class="v' + (bad ? " v-stop" : "") + '">' + esc(v) + "</span></div>";
  }
  // This phone's copy of the last profile the Tracker saved, kept apart from the Tracker's read (WEB.md, Bench tab).
  // The resend is offered only while the Tracker reads the default and reports Safe.
  Card.prototype.phoneCard = function (link) {
    const saved = this.saved();
    if (!saved) return "";
    const up = !!(link && link.up);
    const offer = up && link.safe && this.read && !this.read.err && this.read.defaultInUse;
    const where = up ? "Saved on this phone, separate from the Tracker read." : "Saved on this phone. The Tracker is not connected, so this is not its profile.";
    return "<h2>On this phone</h2>" + '<div class="card">' +
      rowOf("Last saved", (saved.name || "no name") + ", " + saved.presets.length + " presets") +
      '<p class="note">' + esc(where) + "</p>" +
      (offer ? '<p class="note">The Tracker holds the default, as after a new image. Send the profile this phone last saved on it.</p>' +
        '<div class="btns"><button type="button" data-fp="resend">Send saved profile again</button></div>' : "") +
      "</div>";
  };
  // The Bench tab's flight-profile card. link = {up, safe}: the Tracker link, and whether its status reports
  // Safe. Send buttons show only while both hold (WEB.md, Bench tab); the Tracker judges the write.
  Card.prototype.html = function (link) {
    if (!link || !link.up) return this.phoneCard(link);
    let out = "<h2>Flight profile</h2>";
    const p = this.read;
    if (!p) return out + '<p class="note">Reading the flight profile.</p>' + this.phoneCard(link);
    if (p.err) return out + '<p class="note bad">' + esc(p.err) + "</p>" + this.phoneCard(link);
    const self = this;
    const row = function (k, v) { return rowOf(k, v, false); };
    const r = p.record;
    out += '<div class="card">' +
      row("On the Tracker", p.defaultInUse ? "the default, none saved" : r.name || "saved, no name") +
      row("Expected flight", minutesText(r.seconds)) + row("Boost time", r.boostS + " s") + row("Guide", GUIDE[r.guide] || r.guide) +
      row("Retrieval preset", presetText(this.presetList(), r.preset)) + row("Raw accelerometer log", RAW[r.rawAccel ? "on" : "off"]) +
      (this.answer ? rowOf("Answer", this.answer, this.answerBad) : "") + "</div>";
    const v = this.shown();
    const opts = function (list, now) {
      return list.map(function (x) {
        return '<option value="' + esc(x[0]) + '"' + (String(now) === String(x[0]) ? " selected" : "") + ">" + esc(x[1]) + "</option>";
      }).join("");
    };
    const gv = guides(this.M);
    const guideOpts = opts(Object.keys(gv).sort(function (a, b) { return gv[a] - gv[b]; }).map(function (g) { return [g, GUIDE[g] || g]; }), v.guide);
    const rows = this.shownPresets();
    const presetOpts = opts(rows.map(function (x, i) { return [i, x.label || "preset " + (i + 1)]; }), v.preset);
    const num = function (i, knob, label, val) {
      return '<label>' + label + ' <input type="number" min="0" step="any" inputmode="decimal" data-fp="p.' + i + "." + knob + '" value="' + esc(val) + '"></label>';
    };
    const presetRows = rows.map(function (x, i) {
      return '<div class="fppreset"><label>Preset ' + (i + 1) + ' name <input type="text" data-fp="p.' + i + '.label" value="' + esc(x.label) + '"></label>' +
        num(i, "window", "Landing window, minutes", x.window) + num(i, "first", "First wake after, minutes", x.first) +
        num(i, "fast", "Keep the first wake for, hours", x.fast) +
        '<label>Then each wait grows <select data-fp="p.' + i + '.growth">' + opts([["1", "×1"], ["2", "×2"], ["3", "×3"], ["4", "×4"]], x.growth) + "</select></label>" +
        num(i, "cap", "Longest wait, minutes", x.cap) +
        (rows.length > 1 && link.safe ? '<div class="btns"><button type="button" data-fp="del-preset" data-key="' + i + '">Remove preset ' + (i + 1) + "</button></div>" : "") + "</div>";
    }).join("");
    out += "<h2>Build a profile</h2>" + '<div class="card fp">' +
      '<label>Name or note <input type="text" maxlength="' + NAME_BYTES + '" data-fp="name" value="' + esc(v.name) + '"></label>' +
      '<label>Expected flight, minutes <input type="number" min="' + EXPECTED_MIN_S / 60 + '" max="' + EXPECTED_MAX_S / 60 +
      '" step="any" inputmode="decimal" data-fp="minutes" value="' + esc(v.minutes) + '"></label>' +
      '<label>Boost time, seconds <input type="number" min="' + BOOST_MIN_S + '" step="1" inputmode="numeric" data-fp="boost" value="' + esc(v.boost) + '"></label>' +
      '<label>Guide <select data-fp="guide">' + guideOpts + "</select></label>" +
      '<label>Starting retrieval preset <select data-fp="preset">' + presetOpts + "</select></label>" +
      "<h3>Retrieval presets</h3>" + '<p class="note">Each preset is a wake schedule after landing. In flight, pick one on the Flight tab.</p>' + presetRows +
      (rows.length < PRESETS_MAX && link.safe ? '<div class="btns"><button type="button" data-fp="add-preset">Add a preset</button></div>' : "") +
      '<label>Raw accelerometer log <select data-fp="raw">' + opts([["off", RAW.off], ["on", RAW.on]], v.raw) + "</select></label>" +
      (link.safe ? '<div class="btns"><button type="button" data-fp="send">Send to Tracker</button></div>' : "") + "</div>";
    out += this.phoneCard(link);
    out += "<h2>Standard profiles</h2>" + '<div class="card">' + STANDARD.map(function (s) {
      return '<div class="fpstd">' + row(s.label, minutesText(s.seconds) + ", Boost " + s.boostS + " s, " + GUIDE[s.guide] + ", " + presetText(self.presetList(), s.preset)) +
        (link.safe ? '<div class="btns"><button type="button" data-fp="std" data-key="' + esc(s.key) + '">Send ' + esc(s.label) + "</button></div>" : "") + "</div>";
    }).join("") + "</div>";
    if (!link.safe) out += '<p class="note">Send is offered only while the Tracker reports Safe.</p>';
    return out + (this.note ? '<p class="note">' + esc(this.note) + "</p>" : "");
  };

  // The page's wiring: the card in region el, beside log_download.js's Tracker card trk ({session, tracker}).
  // onSummary(lines) gets the Pad tab's lines whenever they change, and onPresets(list, fromPhone) the retrieval
  // presets by number and name (Card.presetList). fromPhone is true when those names are this phone's copy.
  // Feed the Tracker's read in with onBytes.
  function bind(el, trk, onSummary, onPresets) {
    const card = new Card({});
    const M = card.M;
    const stateField = M.fieldOf("trk_ble_status", "state");
    let shownHtml = "";
    let shownSummary = "";
    let shownPresets = "";
    const link = function () {
      const s = trk.session;
      const up = !!s.up && trk.tracker.connected();
      return { up: up, safe: up && !!s.status && M.enumName(stateField, s.status.state) === "safe" };
    };
    const draw = function () {
      const l = link();
      card.setLink(l.up);
      const h = card.html(l);
      if (h !== shownHtml) PagePatch.patch(el, shownHtml = h); // in place: a field keeps its focus and text (#1198)
      const sum = card.summary(l.up);
      const key = JSON.stringify(sum);
      if (key !== shownSummary) {
        shownSummary = key;
        if (onSummary) onSummary(sum);
      }
      const list = card.presetList().map(function (x) { return { number: x.number, label: x.label }; });
      const fromPhone = card.presetsFromPhone();
      const pkey = JSON.stringify(list) + (fromPhone ? ":phone" : "");
      if (pkey !== shownPresets) {
        shownPresets = pkey;
        if (onPresets) onPresets(list, fromPhone);
      }
    };
    const run = function (req) {
      draw();
      if (!req) return;
      trk.tracker.judged("profile", card.encode(req), function (b) { return card.parse(b); }, req.writeId)
        .then(function (p) { card.answered(p); draw(); });
    };
    // A control edited: held as the draft. A redraw patches the card and leaves the focused field alone.
    const edited = function (ev) {
      const c = ev.target.closest && ev.target.closest("[data-fp]");
      if (!c || c.tagName === "BUTTON") return;
      card.edit(c.dataset.fp, c.value);
    };
    el.addEventListener("input", edited);
    el.addEventListener("change", edited);
    el.addEventListener("click", function (ev) {
      const b = ev.target.closest("button[data-fp]");
      if (!b) return;
      const what = b.dataset.fp;
      if (what === "add-preset") card.addPreset();
      if (what === "del-preset") card.removePreset(Number(b.dataset.key));
      if (what === "add-preset" || what === "del-preset") return run(null);
      run(what === "std" ? card.sendStandard(b.dataset.key) : what === "resend" ? card.resend() : card.send());
    });
    draw();
    return { card: card, draw: draw, onBytes: function (bytes) { card.onBytes(bytes); draw(); } };
  }

  const FlightProfile = {
    STANDARD: STANDARD,
    NAME_BYTES: NAME_BYTES,
    DEFAULT_BOOST_S: DEFAULT_BOOST_S,
    SAVED_KEY: SAVED_KEY,
    parseProfile: parseProfile,
    encodeProfileWrite: encodeProfileWrite,
    checkRecord: checkRecord,
    answerText: answerText,
    Card: Card,
    bind: bind,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = FlightProfile;
  if (typeof globalThis !== "undefined") globalThis.FlightProfile = FlightProfile;
})();
