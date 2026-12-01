import { DurableObject } from "cloudflare:workers";
import { LOGO_B64, FAVICON_B64, HERO_B64, HERO_SM_B64, HERO_WEBP_B64, HERO_SM_WEBP_B64, OG_B64 } from "./assets.js";
import PAGE from "./page.html";
import XLSX_JS from "./vendor/xlsx.txt";

const MAX_PEOPLE = 300;
const MAX_NAME = 40;
const MAX_TITLE = 80;
const MIN_TEAMS = 2;
const MAX_TEAMS = 30;
const DEFAULT_COUNTDOWN = 60; // seconds of "lottery spin" before the result is revealed
const MIN_COUNTDOWN = 3; // real spin length; 0 = show the result immediately
const MAX_COUNTDOWN = 300; // 5 minutes
const DEFAULT_PREPARE = 15; // seconds of "get ready" (names wait in the pool) before the spin starts
const MAX_PREPARE = 120; // 2 minutes; 0 = no prepare phase (manual start only)
const MAX_SCHED_LEAD_MS = 24 * 60 * 60 * 1000; // scheduled prep may begin up to 24 hours before start
const MAX_NOTICE = 200; // owner announcement shown to everyone on the room page
// Fast spin: constant per-name reveal. Normal settle uses half the countdown (and the UI eases out).
// Normal mode's fastest hop interval is ~140ms (see page.html); fast flicker must be <= 70ms and constant.
const SPIN_FAST_REVEAL_MS = 70;
const LATE_SPIN_MS = 5000; // short spin shown to everyone for late arrivals
const ROOM_RE = /^[a-z2-9]{8}$/;

/* ---------- helpers ---------- */
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const fail = (status, error) => ({ status, body: { error } });

function cleanName(s, max = MAX_NAME) {
  if (typeof s !== "string") return "";
  return s.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, max + 1);
}
function cleanNotice(s) {
  if (typeof s !== "string") return "";
  return s.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
}
const keyOf = (s) => s.toLocaleLowerCase("vi");

function randInt(n) {
  // unbiased integer in [0, n)
  const lim = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= lim);
  return buf[0] % n;
}
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function randomString(len, alphabet) {
  let s = "";
  for (let i = 0; i < len; i++) s += alphabet[randInt(alphabet.length)];
  return s;
}
async function sha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
/* ---------- offices / relatives ---------- */
const MAX_OFFICES = 40, MAX_ABBR = 8;
const DEFAULT_OFFICES = [["TD01", "TD01"], ["TD02", "TD02"], ["VP Hà Nội", "HN"], ["VP Hải Phòng", "HP"], ["VP Hòa Bình", "HB"], ["VP Quảng Ninh", "QN"]]
  .map(([name, abbr]) => ({ name, abbr }));
const DEFAULT_EVENT = { title: "Chinh phục Yên Tử", date: "2026-12-05", tagline: "Tâm Đức - Phụng sự cùng phát triển", room: "" };
const FIXED_HN = ["Phạm Văn Tuân", "Hà Sĩ Cường", "Trần Công Hoàng"]; // always VP Hà Nội, listed first
const PINNED = ["Phạm Văn Tuân"]; // always first in every people list
const fold = (s) => String(s == null ? "" : s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[đĐ]/g, "d").toLowerCase().replace(/\s+/g, " ").trim();
// Office match key: no case/diacritics/spaces, leading "vp"/"van phong" ignored ("VP Hà Nội" = "ha noi" = "hanoi").
const offKey = (s) => fold(s).replace(/^(vp|van phong)\.?\s+/, "").replace(/[\s.]/g, "");
const fixedIdx = (name) => FIXED_HN.findIndex((n) => fold(n) === fold(name));
const pinnedIdx = (name) => PINNED.findIndex((n) => fold(n) === fold(name));
const isHN = (o) => offKey(o.name) === "hanoi" || offKey(o.abbr) === "hn";
function autoAbbr(name, taken) {
  const w = fold(name).replace(/^(vp|van phong)\.?\s+/, "").split(" ").filter(Boolean);
  let a = (w.length > 1 ? w.map((x) => x[0]).join("") : w[0] || "VP").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) || "VP";
  for (let i = 2, b = a; taken.has(offKey(a)); i++) a = b + i;
  return a;
}
// Existing office whose name or abbreviation matches name/abbr (normalized), or null.
function findOffice(list, name, abbr) {
  const ks = [name, abbr].map(offKey).filter(Boolean);
  return list.find((o) => ks.includes(offKey(o.name)) || ks.includes(offKey(o.abbr))) || null;
}
// New office for list (or {dup: existing}). abbr optional -> auto initials.
function makeOffice(list, name, abbr) {
  name = cleanName(name); abbr = cleanName(abbr);
  if (!name) return { error: "Vui lòng nhập tên văn phòng." };
  if (name.length > MAX_NAME || abbr.length > MAX_ABBR) return { error: `Tên văn phòng tối đa ${MAX_NAME} ký tự, viết tắt tối đa ${MAX_ABBR} ký tự.` };
  const dup = findOffice(list, name, abbr);
  if (dup) return { dup, error: `Văn phòng "${name}${abbr ? " / " + abbr : ""}" trùng với "${dup.name} (${dup.abbr})" đã có. Hãy chọn văn phòng đó.` };
  if (list.length >= MAX_OFFICES) return { error: `Tối đa ${MAX_OFFICES} văn phòng.` };
  const taken = new Set(list.flatMap((o) => [offKey(o.name), offKey(o.abbr)]));
  return { office: { name, abbr: abbr || autoAbbr(name, taken) } };
}
// Validate a whole office list (admin edits). Keeps ids of known offices. Returns {offices} or {error}.
function validOffices(raw, keepIds) {
  if (!Array.isArray(raw)) return { error: "Danh sách văn phòng không hợp lệ." };
  const out = [];
  for (const o of raw) {
    if (!o || !cleanName(o.name)) continue;
    const m = makeOffice(out, o.name, o.abbr);
    if (m.error) return { error: m.error };
    if (keepIds && typeof o.id === "string" && /^o\d{1,4}$/.test(o.id)) m.office.id = o.id;
    out.push(m.office);
  }
  return { offices: out };
}
const isRel = (v) => v === true || /nguoi than|ban be|than nhan|relative|family|friend/.test(fold(v));

// Team colors: key -> [label, background, text]
const PALETTE = {
  do: ["Đỏ", "#E5312C", "#fff"],
  xanhduong: ["Xanh dương", "#2563EB", "#fff"],
  vang: ["Vàng", "#FACC15", "#1F2328"],
  xanhla: ["Xanh lá", "#16A34A", "#fff"],
  cam: ["Cam", "#EA580C", "#fff"],
  tim: ["Tím", "#7C3AED", "#fff"],
  xanhngoc: ["Xanh ngọc", "#0D9488", "#fff"],
  hong: ["Hồng", "#DB2777", "#fff"],
  navy: ["Xanh navy", "#1E3A8A", "#fff"],
  nau: ["Nâu", "#92400E", "#fff"],
  xam: ["Xám", "#9CA3AF", "#1F2328"],
  den: ["Đen", "#111827", "#fff"],
};
const COLOR_KEYS = Object.keys(PALETTE);
const defaultColor = (i) => COLOR_KEYS[i % COLOR_KEYS.length];

// Accepts new objects {name, captain, color} or legacy plain strings. Returns {teams} or {error}.
function validTeams(teams) {
  if (!Array.isArray(teams) || teams.length < MIN_TEAMS || teams.length > MAX_TEAMS)
    return { error: `Số đội từ ${MIN_TEAMS} đến ${MAX_TEAMS}.` };
  const out = [];
  const caps = new Set();
  for (let i = 0; i < teams.length; i++) {
    const t = typeof teams[i] === "string" ? { name: teams[i] } : teams[i] || {};
    const color = t.color == null || t.color === "" ? defaultColor(i) : t.color;
    if (!PALETTE[color]) return { error: `Màu của đội ${i + 1} không hợp lệ.` };
    const name = cleanName(t.name) || `Đội ${PALETTE[color][0]}`;
    const captain = cleanName(t.captain);
    if (name.length > MAX_NAME || captain.length > MAX_NAME) return { error: `Tên đội / đội trưởng tối đa ${MAX_NAME} ký tự.` };
    if (captain) {
      if (caps.has(keyOf(captain))) return { error: `Đội trưởng "${captain}" bị trùng ở hai đội.` };
      caps.add(keyOf(captain));
    }
    out.push({ name, captain, color });
  }
  return { teams: out };
}
// Old rooms stored teams as strings.
const normTeams = (teams) =>
  (teams || []).map((t, i) => (typeof t === "string" ? { name: t, captain: "", color: defaultColor(i) } : t));

// If two teams share a color, give later teams an unused palette color (wraps if more teams than colors).
function ensureDistinctColors(teams) {
  const used = new Set();
  return teams.map((t, i) => {
    let c = t.color && PALETTE[t.color] && !used.has(t.color) ? t.color : "";
    if (!c) c = COLOR_KEYS.find((k) => !used.has(k)) || defaultColor(i);
    used.add(c);
    return { ...t, color: c };
  });
}
// Pre-assigned team.captain stay put; remaining people marked cap are spread at random, at most one per team.
function assignCaptains(s, teams, pool) {
  const poolKeys = new Set(pool.map((n) => keyOf(n)));
  const listed = new Set((s.people || []).map((p) => keyOf(p.name)));
  const pre = teams.map((t) => {
    const c = cleanName(t.captain);
    if (!c) return "";
    if (listed.has(keyOf(c)) && !poolKeys.has(keyOf(c))) return ""; // listed but not in this split (vắng / người thân)
    return c;
  });
  const preKeys = new Set(pre.filter(Boolean).map((n) => keyOf(n)));
  const marked = shuffle((s.people || []).filter((p) => p.cap && poolKeys.has(keyOf(p.name)) && !preKeys.has(keyOf(p.name))).map((p) => p.name));
  const empty = pre.filter((c) => !c).length;
  if (marked.length > empty) {
    const n = preKeys.size + marked.length;
    return { error: `Có ${n} đội trưởng nhưng chỉ ${teams.length} đội. Mỗi đội chỉ có tối đa một đội trưởng. Hãy bỏ bớt đội trưởng hoặc tăng số đội.` };
  }
  let k = 0;
  const out = teams.map((t, i) => ({ ...t, captain: pre[i] || marked[k++] || "" }));
  return { teams: out };
}
function markListedCaptains(s) {
  const capKeys = new Set(normTeams(s.teams).filter((t) => t.captain).map((t) => keyOf(t.captain)));
  (s.people || []).forEach((p) => { if (capKeys.has(keyOf(p.name))) p.cap = true; });
}
function retargetCaptain(s, oldName, newName) {
  const oldK = keyOf(oldName);
  if (!oldK) return;
  s.teams = normTeams(s.teams).map((t) => (keyOf(t.captain) === oldK ? { ...t, captain: newName || "" } : t));
}
function personIsCap(s, p) {
  if (p && p.cap) return true;
  return normTeams(s.teams).some((t) => t.captain && keyOf(t.captain) === keyOf(p.name));
}
// Captains are pre-placed; others fill so team sizes (incl. captain) differ by at most 1.
function splitTeams(teams, people) {
  const capKeys = new Set(teams.filter((t) => t.captain).map((t) => keyOf(t.captain)));
  const pool = shuffle(people.filter((n) => !capKeys.has(keyOf(n))));
  const k = teams.length;
  const total = pool.length + capKeys.size;
  const base = Math.floor(total / k);
  let extra = total % k;
  // Which teams get the +1: random, but when base is 0 captained teams must get it.
  const order = shuffle(teams.map((_, i) => i));
  if (base === 0) order.sort((a, b) => (teams[b].captain ? 1 : 0) - (teams[a].captain ? 1 : 0));
  const size = teams.map(() => base);
  for (const i of order) if (extra-- > 0) size[i]++;
  const result = teams.map((t) => ({ team: t.name, captain: t.captain, color: t.color, members: [] }));
  let p = 0;
  teams.forEach((t, i) => {
    const need = size[i] - (t.captain ? 1 : 0);
    for (let j = 0; j < need; j++) result[i].members.push(pool[p++]);
  });
  return result;
}

/* Room-level office helpers (s = room state). Old rooms have no offices / office / rel fields. */
const roomOffices = (s) => (s.offices || (s.offices = []));
function addRoomOffice(s, o) {
  o.id = "o" + (s.nextOff = (s.nextOff || 0) + 1);
  roomOffices(s).push(o);
  return o;
}
// Resolve a free-text office (Excel / import) to an office id: existing match, else auto-added. "" if empty.
function officeFromText(s, txt) {
  const t = cleanName(txt);
  if (!t) return "";
  const hit = findOffice(roomOffices(s), t, t);
  if (hit) return hit.id;
  const m = makeOffice(roomOffices(s), t, "");
  return m.office ? addRoomOffice(s, m.office).id : "";
}

// Person record: the 3 fixed names are always VP Hà Nội staff.
function mkPerson(s, name, office, rel, present) {
  const p = { id: s.nextId++, name, present: !!present };
  const valid = roomOffices(s).some((o) => o.id === office);
  if (valid) p.office = office;
  if (rel) p.rel = true;
  if (fixedIdx(name) >= 0) {
    const hn = roomOffices(s).find(isHN);
    if (hn) p.office = hn.id;
    delete p.rel;
  }
  return p;
}
// Sort key: pinned first, then other fixed HN names, then each office (VP Hà Nội first, then list order): staff, then relatives. No office last. Stable.
function rankFn(s) {
  const offs = roomOffices(s), hn = offs.find(isHN);
  const ord = {}; offs.forEach((o, i) => (ord[o.id] = o === hn ? 0 : i + 1));
  return (p) => {
    if (!p) return 1e6;
    const pin = pinnedIdx(p.name);
    if (pin >= 0) return pin - 100;
    const f = fixedIdx(p.name);
    if (f >= 0) return f - 10;
    const off = p.office in ord ? ord[p.office] * 2 : 2e5;
    return off + (p.rel ? 1 : 0);
  };
}
function sortPeople(s, list, get = (x) => x) {
  const rk = rankFn(s);
  return list.map((x, i) => [rk(get(x)), i, x]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
}
// Relatives join the split only when the owner turns on splitRel (default off).
function inSplitPool(p, s) {
  if (s.mode !== "A" && !p.present) return false;
  if (p.rel && !s.splitRel) return false;
  return true;
}
// Typed list line: "Họ tên - Phòng - nv|nt". Plain name => staff, no office (or the caller's default).
function parseListLine(raw) {
  const line = String(raw == null ? "" : raw).normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  if (!line) return null;
  const parts = line.split(/\s*[-–—]\s*/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const last = fold(parts[parts.length - 1]);
  let relSpecified = false, rel = false, bits = parts;
  if (last === "nv" || last === "nt") {
    relSpecified = true;
    rel = last === "nt";
    bits = parts.slice(0, -1);
  }
  if (!bits.length) return null;
  return { name: bits[0], office: bits.slice(1).join(" - "), rel, relSpecified, plain: bits.length === 1 && !relSpecified };
}
// Entries from create / addpeople / late: strings (possibly "Name - Office - nv") or {name, office, rel}.
function readEntries(raw, defOffice, defRel) {
  const list = [];
  for (const r of raw) {
    if (r && typeof r === "object") {
      const n = cleanName(String(r.name == null ? "" : r.name));
      if (!n) continue;
      if (n.length > MAX_NAME) return { error: `Tên "${n.slice(0, 20)}…" dài quá ${MAX_NAME} ký tự.` };
      list.push({ name: n, office: r.office != null ? String(r.office) : defOffice || "", rel: r.rel != null ? isRel(r.rel) : !!defRel });
      continue;
    }
    const p = parseListLine(r);
    if (!p) continue;
    const n = cleanName(p.name);
    if (!n) continue;
    if (n.length > MAX_NAME) return { error: `Tên "${n.slice(0, 20)}…" dài quá ${MAX_NAME} ký tự.` };
    const office = p.plain ? (defOffice || "") : (p.office || "");
    const rel = p.plain ? !!defRel : (p.relSpecified ? p.rel : !!defRel);
    list.push({ name: n, office, rel });
  }
  return { list };
}

/* ---------- Durable Object: one instance per room ---------- */
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.s = (await ctx.storage.get("room")) || null;
    });
  }

  clampCountdown(v) {
    if (v == null || v === "" || !Number.isFinite(Number(v))) return DEFAULT_COUNTDOWN;
    const sec = Math.round(Number(v));
    if (sec <= 0) return 0;
    return Math.min(Math.max(sec, MIN_COUNTDOWN), MAX_COUNTDOWN);
  }
  clampPrepare(v) {
    if (v == null || v === "" || !Number.isFinite(Number(v))) return DEFAULT_PREPARE;
    const sec = Math.round(Number(v));
    if (sec <= 0) return 0;
    return Math.min(sec, MAX_PREPARE);
  }

  // Countdown chosen by the owner when splitting (0 = instant, else 3..MAX_COUNTDOWN seconds).
  // env REVEAL_MS (ms) overrides it in tests.
  revealMs(data) {
    const e = this.env && this.env.REVEAL_MS;
    if (e != null && e !== "" && Number.isFinite(Number(e))) return Math.max(0, Number(e));
    const raw = data && data.countdown != null ? data.countdown : this.s.countdown;
    return this.clampCountdown(raw) * 1000;
  }

  // Prepare phase before the spin (0..MAX_PREPARE seconds, default 15). 0 = no prepare (also when the result is shown at once).
  prepareMs(data, spinMs) {
    if (!spinMs) return 0;
    const raw = data && data.prepare != null ? data.prepare : this.s.prepare;
    return this.clampPrepare(raw) * 1000;
  }

  clampLeadMs(v) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(n, MAX_SCHED_LEAD_MS);
  }

  parseStartAt(data) {
    if (data && data.startAt != null && Number.isFinite(Number(data.startAt))) return Math.round(Number(data.startAt));
    if (data && data.date && data.time) {
      const t = Date.parse(String(data.date) + "T" + String(data.time) + ":00+07:00");
      if (Number.isFinite(t)) return t;
    }
    return NaN;
  }

  splitPrecheck() {
    const s = this.s;
    const pool = s.people.filter((p) => inSplitPool(p, s)).map((p) => p.name);
    if (pool.length < 1) {
      if (s.splitRel) return s.mode === "A" ? "Chưa có ai đăng ký." : "Chưa có ai xác nhận có mặt.";
      return s.mode === "A" ? "Chưa có nhân viên nào đăng ký." : "Chưa có nhân viên nào xác nhận có mặt.";
    }
    const teams = ensureDistinctColors(normTeams(s.teams));
    const placed = assignCaptains(s, teams, pool);
    if (placed.error) return placed.error;
    return { pool, teams: placed.teams };
  }

  // prepareMs is not clamped to the manual 2-minute cap — caller decides (manual vs scheduled lead).
  runSplit({ countdown, prepareMs, spinFast, now, splitRel }) {
    const s = this.s;
    if (splitRel != null) s.splitRel = !!splitRel;
    const check = this.splitPrecheck();
    if (typeof check === "string") return check;
    s.result = splitTeams(check.teams, check.pool);
    s.status = "done";
    const t = now || Date.now();
    s.splitAt = t;
    if (spinFast != null) s.spinFast = !!spinFast;
    if (countdown != null) s.countdown = this.clampCountdown(countdown);
    const D = this.revealMs({ countdown: s.countdown != null ? s.countdown : countdown });
    let prep = prepareMs == null ? 0 : prepareMs;
    if (!(D > 0) || !(prep > 0)) prep = 0;
    s.spinAt = s.splitAt + prep;
    s.revealAt = s.spinAt + D;
    s.revealOrder = shuffle(s.result.flatMap((team, i) => team.members.map((name) => ({ name, team: i }))));
    if (s.spinFast && D > 0 && s.revealOrder.length) s.settleMs = Math.min(D, SPIN_FAST_REVEAL_MS * s.revealOrder.length);
    else s.settleMs = D > 0 ? Math.round(D / 2) : 0;
    s.late = null;
    s.schedule = null;
    return null;
  }

  async clearScheduleAlarm() {
    try { await this.ctx.storage.deleteAlarm(); } catch (_) {}
  }

  beginScheduled(now) {
    const s = this.s;
    const sch = s.schedule;
    if (!sch) return "Không có lịch quay.";
    if (s.status === "done") return null;
    const D = this.clampCountdown(sch.countdown) * 1000;
    const prepareMs = D > 0 ? Math.max(0, sch.startAt - now) : 0;
    return this.runSplit({ countdown: sch.countdown, prepareMs, spinFast: sch.spinFast, now });
  }

  // Pending official spin: schedule exists, not yet started, no result. Times stay in schedView (owner only).
  hasPendingSchedule() {
    const s = this.s;
    const sch = s.schedule;
    if (!sch || sch.fired) return false;
    if (s.status === "done" || s.result) return false;
    return true;
  }

  schedView(isOwner) {
    const sch = this.s.schedule;
    if (!isOwner || !sch || sch.fired) return null;
    return {
      startAt: sch.startAt,
      leadMs: sch.leadMs,
      prepAt: sch.startAt - sch.leadMs,
      countdown: sch.countdown,
      spinFast: !!sch.spinFast,
      ...(isOwner && sch.error ? { error: sch.error } : {}),
    };
  }

  // Office given as an id (UI) or free text (Excel): resolved against the room's list.
  officeId(v, st = this.s) {
    if (!v) return "";
    return roomOffices(st).some((o) => o.id === v) ? v : officeFromText(st, v);
  }

  async save() {
    this.s.version++;
    await this.ctx.storage.put("room", this.s);
  }

  partial(now) {
    const s = this.s;
    if (!s.revealOrder || !s.settleMs || now < s.revealAt - s.settleMs) return [];
    const n = s.revealOrder.length;
    const k = Math.min(n - 1, Math.floor((n * (now - (s.revealAt - s.settleMs))) / s.settleMs));
    return s.revealOrder.slice(0, Math.max(0, k));
  }

  sortNames(names) {
    const by = new Map(this.s.people.map((p) => [keyOf(p.name), p]));
    return sortPeople(this.s, names, (n) => by.get(keyOf(n)));
  }

  view(isOwner) {
    const s = this.s;
    const now = Date.now();
    // During the spin countdown nobody (owner included) gets the result, so it cannot leak early.
    const hidden = s.status === "done" && s.revealAt && now < s.revealAt;
    return {
      id: s.id,
      title: s.title,
      mode: s.mode,
      attendOpen: s.attendOpen !== false,
      teams: normTeams(s.teams),
      status: s.status,
      offices: roomOffices(s).map((o) => ({ id: o.id, name: o.name, abbr: o.abbr })),
      allowAdd: s.allowAdd !== false,
      creator: isOwner ? s.creator || "admin" : undefined,
      people: sortPeople(s, s.people).map((p) => ({ id: p.id, name: p.name, present: p.present, office: p.office || "", rel: !!p.rel, ...(isOwner ? { cap: personIsCap(s, p) } : {}) })),
      result: !hidden && s.result && s.result.map((r, i) => ({
        team: r.team, captain: r.captain || "", color: r.color || defaultColor(i), members: this.sortNames(r.members),
      })),
      splitAt: s.splitAt,
      // Settle phase (last part of the countdown): a growing, never complete, prefix of the real placements.
      partial: hidden ? this.partial(now) : null,
      settleAt: s.revealAt && s.settleMs ? s.revealAt - s.settleMs : null,
      spinAt: s.revealAt ? s.spinAt || s.splitAt : null, // end of the prepare phase / start of the spin
      late: !hidden && s.late ? { names: s.late.names, all: s.late.all, until: s.late.until } : null,
      revealAt: s.revealAt || null,
      spinFast: !!s.spinFast,
      countdown: s.countdown != null ? s.countdown : null,
      prepare: s.prepare != null ? s.prepare : null,
      notice: s.notice || "",
      scheduled: this.hasPendingSchedule(),
      schedule: this.schedView(isOwner),
      locked: !!s.locked,
      lockedAt: s.locked ? s.lockedAt || null : null,
      now,
      version: s.version,
      isOwner,
      ...(isOwner ? { splitRel: !!s.splitRel } : {}),
    };
  }

  // Single RPC entry point. ownerHash = sha256(owner token) computed by the Worker.
  // pwOk = the Worker already verified the admin password sent with this request.
  // acct = {user, role} of the logged-in account (or null). Admin owns every room; a room creator only their own.
  async op(name, data = {}, ownerHash = "", acct = null, pwOk = false) {
    if (name === "init") return this.init(data);
    if (name === "destroy") { // internal only (called by the Index DO after password check)
      await this.ctx.storage.deleteAll();
      this.s = null;
      return { status: 200, body: { ok: true } };
    }
    if (!this.s) return fail(404, "Không tìm thấy phòng.");
    const s = this.s;
    if (name === "chown") { // internal only (Index DO, account deleted): room becomes admin-owned
      s.creator = "admin";
      await this.save();
      return { status: 200, body: { ok: true } };
    }
    const isOwner = !!acct && (acct.role === "admin" || acct.user === (s.creator || "admin")) || safeEq(ownerHash, s.ownerHash);

    if (name === "get") return { status: 200, body: this.view(isOwner) };

    if (name === "join") {
      if (s.mode !== "A") return fail(400, "Phòng này điểm danh theo danh sách, không tự thêm tên được.");
      if (s.status !== "open") return fail(409, "Đã chia đội. Chờ chủ phòng mở lại đăng ký.");
      const n = cleanName(data.name);
      if (!n) return fail(400, "Vui lòng nhập tên.");
      if (n.length > MAX_NAME) return fail(400, `Tên tối đa ${MAX_NAME} ký tự.`);
      if (s.people.length >= MAX_PEOPLE) return fail(400, `Phòng đã đủ ${MAX_PEOPLE} người.`);
      if (s.people.some((p) => keyOf(p.name) === keyOf(n))) return fail(409, `Tên "${n}" đã có trong danh sách.`);
      let office = typeof data.office === "string" ? data.office : "";
      const nw = data.newOffice;
      if (nw && typeof nw === "object" && cleanName(nw.name)) {
        const m = makeOffice(roomOffices(s), nw.name, nw.abbr);
        if (m.dup) return { status: 409, body: { error: m.error, office: m.dup } };
        else if (m.error) return { status: 400, body: { error: m.error } };
        else {
          if (s.allowAdd === false) return fail(403, "Phòng này không cho tự thêm văn phòng. Hãy chọn văn phòng trong danh sách.");
          office = addRoomOffice(s, m.office).id;
        }
      } else if (office && !roomOffices(s).some((o) => o.id === office)) {
        if (/^o\d{1,4}$/.test(office)) return fail(400, "Văn phòng không hợp lệ. Tải lại trang rồi chọn lại.");
        const hit = findOffice(roomOffices(s), office, office);
        if (hit) office = hit.id;
        else if (s.allowAdd === false) return fail(403, "Phòng này không cho tự thêm văn phòng. Hãy chọn văn phòng trong danh sách.");
        else {
          office = officeFromText(s, office);
          if (!office) return fail(400, "Văn phòng không hợp lệ. Tải lại trang rồi chọn lại.");
        }
      }
      const p = mkPerson(s, n, office, isRel(data.rel), true);
      s.people.push(p);
      await this.save();
      return { status: 200, body: { ok: true, name: n, view: this.view(isOwner) } };
    }

    if (name === "confirm") {
      if (s.mode !== "B") return fail(400, "Phòng này không dùng xác nhận có mặt.");
      if (s.status !== "open") return fail(409, "Đã chia đội. Chờ chủ phòng mở lại.");
      if (s.attendOpen === false) return fail(403, "Chưa mở điểm danh.");
      const p = s.people.find((x) => x.id === data.id);
      if (!p) return fail(404, "Tên không có trong danh sách. Liên hệ chủ phòng.");
      if (!p.present) {
        p.present = true;
        await this.save();
      }
      return { status: 200, body: { ok: true, name: p.name, view: this.view(isOwner) } };
    }

    /* ----- owner-only below ----- */
    if (!isOwner) return fail(403, "Chỉ chủ phòng mới làm được thao tác này.");
    // Manual lock after the split: a locked room cannot be changed at all; only admin (+ password) unlocks.
    if (name === "unlock") {
      if (!acct || acct.role !== "admin") return fail(403, "Chỉ quản trị viên (admin) mới mở khóa được.");
      if (!pwOk) return { status: 403, body: { error: "Cần nhập mật khẩu admin để mở khóa.", needPassword: true } };
      if (!s.locked) return fail(409, "Phòng chưa khóa.");
      s.locked = false;
      await this.save();
      return { status: 200, body: this.view(true) };
    }
    if (s.locked) return fail(423, "Danh sách đã khóa. Chỉ admin mở khóa được.");

    if ((name === "remove" || name === "presence" || name === "person" || name === "attendall" || name === "captain") && s.status !== "open") // after the split: use the edit mode
      return fail(409, "Đã chia đội. Mở lại trước khi sửa danh sách.");
    if (name === "remove") {
      const i = s.people.findIndex((x) => x.id === data.id);
      if (i < 0) return fail(404, "Không tìm thấy người này.");
      retargetCaptain(s, s.people[i].name, "");
      s.people.splice(i, 1);
    } else if (name === "person") {
      // Pre-split edit of one person (name, loại, văn phòng). Owner / admin only.
      const p = s.people.find((x) => x.id === data.id);
      if (!p) return fail(404, "Không tìm thấy người này.");
      const n = data.name == null ? p.name : cleanName(data.name);
      if (!n) return fail(400, "Vui lòng nhập tên.");
      if (n.length > MAX_NAME) return fail(400, `Tên tối đa ${MAX_NAME} ký tự.`);
      if (s.people.some((x) => x.id !== p.id && keyOf(x.name) === keyOf(n)))
        return fail(409, `Tên "${n}" đã có trong danh sách.`);
      let office = data.office == null ? p.office || "" : typeof data.office === "string" ? data.office : "";
      const nw = data.newOffice;
      if (nw && typeof nw === "object" && cleanName(nw.name)) {
        const m = makeOffice(roomOffices(s), nw.name, nw.abbr);
        if (m.dup) return { status: 409, body: { error: m.error, office: m.dup } };
        else if (m.error) return { status: 400, body: { error: m.error } };
        else office = addRoomOffice(s, m.office).id;
      } else if (office && !roomOffices(s).some((o) => o.id === office)) {
        if (/^o\d{1,4}$/.test(office)) return fail(400, "Văn phòng không hợp lệ. Tải lại trang rồi chọn lại.");
        office = officeFromText(s, office);
        if (!office) return fail(400, "Văn phòng không hợp lệ. Tải lại trang rồi chọn lại.");
      }
      const rel = data.rel == null ? !!p.rel : isRel(data.rel);
      if (n !== p.name) retargetCaptain(s, p.name, n);
      p.name = n;
      if (office) p.office = office;
      else delete p.office;
      if (rel) p.rel = true;
      else delete p.rel;
      if (fixedIdx(p.name) >= 0) {
        const hn = roomOffices(s).find(isHN);
        if (hn) p.office = hn.id;
        delete p.rel;
      }
    } else if (name === "captain") {
      const p = s.people.find((x) => x.id === data.id);
      if (!p) return fail(404, "Không tìm thấy người này.");
      const on = !!data.cap;
      if (on) p.cap = true;
      else {
        delete p.cap;
        s.teams = normTeams(s.teams).map((t) => (keyOf(t.captain) === keyOf(p.name) ? { ...t, captain: "" } : t));
      }
    } else if (name === "presence") {
      const p = s.people.find((x) => x.id === data.id);
      if (!p) return fail(404, "Không tìm thấy người này.");
      if (s.mode !== "B") return fail(400, "Chỉ dùng cho chế độ điểm danh theo danh sách.");
      p.present = !!data.present;
    } else if (name === "attendall") {
      // Owner/admin only (enforced above). Works whether or not attendance is open.
      if (s.mode !== "B") return fail(400, "Chỉ dùng cho chế độ điểm danh theo danh sách.");
      const on = !!data.present;
      s.people.forEach((p) => { p.present = on; });
    } else if (name === "attendance") {
      if (s.status !== "open") return fail(409, "Đã chia đội. Mở lại trước khi điểm danh.");
      const open = !!data.open;
      if (open && s.mode === "A") {
        s.mode = "B";
        s.people.forEach((p) => { p.present = false; });
      }
      if (open && s.mode !== "B") return fail(400, "Chỉ mở điểm danh được khi phòng đang đăng ký hoặc điểm danh.");
      s.attendOpen = open;
    } else if (name === "info") {
      // Edit room info. Before the split: title + all team fields (count, names, captains, colours).
      // After the split (or while spinning): only title, team names and colours (cosmetic, no password).
      const title = data.title == null ? s.title : cleanName(data.title, MAX_TITLE) || "Chia đội";
      if (title.length > MAX_TITLE) return fail(400, `Tên phòng tối đa ${MAX_TITLE} ký tự.`);
      let teams = normTeams(s.teams);
      if (data.teams != null) {
        const v = validTeams(data.teams);
        if (v.error) return fail(400, v.error);
        if (s.status === "done") {
          const LOCKED = "Đã chia đội: chỉ sửa được tên phòng, tên đội và màu. Muốn đổi đội trưởng hoặc số đội, hãy bấm \"Quay lại\" (cần mật khẩu).";
          if (v.teams.length !== teams.length) return fail(409, LOCKED);
          if (v.teams.some((t, i) => keyOf(t.captain) !== keyOf(teams[i].captain || ""))) return fail(409, LOCKED);
          teams = teams.map((t, i) => ({ ...t, name: v.teams[i].name, color: v.teams[i].color }));
          if (s.result) s.result.forEach((r, i) => { r.team = teams[i].name; r.color = teams[i].color; });
        } else teams = v.teams;
      }
      if (data.offices != null) {
        const v = validOffices(data.offices, true);
        if (v.error) return fail(400, v.error);
        const known = new Set(roomOffices(s).map((o) => o.id));
        const keep = new Set(v.offices.filter((o) => known.has(o.id)).map((o) => o.id));
        const gone = roomOffices(s).filter((o) => !keep.has(o.id));
        const used = gone.find((o) => s.people.some((p) => p.office === o.id));
        if (used) return fail(409, `Văn phòng "${used.name}" đang có người, không xoá được.`);
        s.offices = [];
        v.offices.forEach((o) => { if (keep.has(o.id)) s.offices.push(o); else addRoomOffice(s, o); });
      }
      if (data.allowAdd != null) s.allowAdd = !!data.allowAdd;
      if (data.splitRel != null) s.splitRel = !!data.splitRel;
      if (data.spinFast != null) s.spinFast = !!data.spinFast;
      if (data.countdown != null && Number.isFinite(Number(data.countdown))) s.countdown = this.clampCountdown(data.countdown);
      if (data.prepare != null && Number.isFinite(Number(data.prepare))) s.prepare = this.clampPrepare(data.prepare);
      if (data.notice != null) {
        const n = cleanNotice(data.notice);
        if (n.length > MAX_NOTICE) return fail(400, `Thông báo tối đa ${MAX_NOTICE} ký tự.`);
        s.notice = n;
      }
      s.title = title;
      s.teams = teams;
      if (s.status === "open") {
        const capKeys = new Set(teams.filter((t) => t.captain).map((t) => keyOf(t.captain)));
        s.people.forEach((p) => { if (capKeys.has(keyOf(p.name))) p.cap = true; });
      }
      await this.env.INDEX.get(this.env.INDEX.idFromName("main")).op("updateRoom", { id: s.id, title, teams: teams.length });
    } else if (name === "addpeople") {
      // Attendance list: owner adds more people before the split (after it, use late arrivals).
      if (s.mode !== "B") return fail(400, "Chỉ dùng cho phòng điểm danh theo danh sách.");
      if (s.status !== "open") return fail(409, "Đã chia đội. Dùng \"Thêm người đến muộn\".");
      const raw = Array.isArray(data.names) ? data.names : String(data.names || "").split(/\r?\n/);
      const rd = readEntries(raw, data.office, data.rel);
      if (rd.error) return fail(400, rd.error);
      const taken = new Set(s.people.map((p) => keyOf(p.name)));
      const add = [], existing = [], seen = new Set();
      for (const e of rd.list) {
        if (seen.has(keyOf(e.name))) continue;
        seen.add(keyOf(e.name));
        (taken.has(keyOf(e.name)) ? existing : add).push(e);
      }
      if (!add.length) return fail(existing.length ? 409 : 400, existing.length ? `Có sẵn: ${existing.map((e) => e.name).join(", ")}.` : "Vui lòng nhập tên.");
      if (s.people.length + add.length > MAX_PEOPLE) return fail(400, `Tối đa ${MAX_PEOPLE} người.`);
      for (const e of add) s.people.push(mkPerson(s, e.name, this.officeId(e.office), e.rel, false));
      await this.save();
      return { status: 200, body: { added: add.map((e) => e.name), existing: existing.map((e) => e.name), view: this.view(true) } };
    } else if (name === "lock") {
      if (s.status !== "done" || !s.result) return fail(409, "Chỉ khóa được sau khi đã chia đội.");
      if (s.revealAt && Date.now() < s.revealAt) return fail(409, "Đang quay số, đợi có kết quả rồi khóa.");
      s.locked = true;
      s.lockedAt = Date.now();
    } else if (name === "edit") {
      // Draft from the edit mode, applied at once: remove people, add people, set each team's members.
      if (s.status !== "done" || !s.result) return fail(409, "Chỉ sửa đội sau khi đã chia đội.");
      if (s.revealAt && Date.now() < s.revealAt) return fail(409, "Đang quay số, đợi có kết quả rồi sửa.");
      const rm = new Set(Array.isArray(data.remove) ? data.remove : []);
      const capKeys = new Set(s.result.filter((t) => t.captain).map((t) => keyOf(t.captain)));
      const people = s.people.filter((p) => !rm.has(p.id));
      const rd = readEntries(Array.isArray(data.add) ? data.add : [], "", false);
      if (rd.error) return fail(400, rd.error);
      const keys = new Set(people.map((p) => keyOf(p.name)));
      const added = [];
      for (const e of rd.list) {
        if (keys.has(keyOf(e.name)) || capKeys.has(keyOf(e.name))) return fail(409, `Tên "${e.name}" đã có trong phòng.`);
        keys.add(keyOf(e.name));
        added.push(e);
      }
      if (people.length + added.length > MAX_PEOPLE) return fail(400, `Phòng tối đa ${MAX_PEOPLE} người.`);
      const mem = Array.isArray(data.members) ? data.members : null;
      if (!mem || mem.length !== s.result.length || !mem.every(Array.isArray)) return fail(400, "Dữ liệu đội không hợp lệ.");
      const s2 = { ...s, people, offices: roomOffices(s).slice() }; // draft copy: nothing changes on error
      for (const e of added) people.push(mkPerson(s2, e.name, this.officeId(e.office, s2), e.rel, true));
      const by = new Map(people.map((p) => [keyOf(p.name), p]));
      const used = new Set();
      const teams = [];
      for (const list of mem) {
        const out = [];
        for (const raw of list) {
          const p = by.get(keyOf(cleanName(String(raw))));
          if (!p) return fail(400, `Không có "${cleanName(String(raw))}" trong danh sách.`);
          if (p.rel && !s.splitRel) return fail(400, `"${p.name}" là người thân / bạn bè, không xếp vào đội.`);
          if (used.has(p.id)) return fail(400, `"${p.name}" bị xếp vào hai đội.`);
          used.add(p.id);
          out.push(p.name);
        }
        teams.push(out);
      }
      s.people = people;
      s.nextId = s2.nextId;
      s.offices = s2.offices;
      s.nextOff = s2.nextOff;
      people.forEach((p) => { if (used.has(p.id)) p.present = true; });
      s.result.forEach((t, i) => { t.members = teams[i]; });
      if (s.late) s.late = { names: [], all: s.late.all.filter((n) => keys.has(keyOf(n))), at: s.late.at, until: 0 };
    } else if (name === "teams") {
      const v = validTeams(data.teams);
      if (v.error) return fail(400, v.error);
      s.teams = v.teams;
      s.result = null;
      s.status = "open";
      s.revealAt = null;
    } else if (name === "split") {
      // Relatives stay out of the pool unless the owner set splitRel.
      if (data.prepare != null && Number.isFinite(Number(data.prepare))) s.prepare = this.clampPrepare(data.prepare);
      if (data.countdown != null && Number.isFinite(Number(data.countdown))) s.countdown = this.clampCountdown(data.countdown);
      const D = this.revealMs(data);
      const err = this.runSplit({
        countdown: data.countdown,
        prepareMs: this.prepareMs(data, D),
        spinFast: data.spinFast,
        now: Date.now(),
        splitRel: data.splitRel,
      });
      if (err) return fail(400, err);
      await this.clearScheduleAlarm();
    } else if (name === "schedule") {
      if (s.status === "done") return fail(409, "Đã chia đội. Hãy mở lại trước khi lên lịch mới.");
      if (data.cancel) {
        s.schedule = null;
        await this.clearScheduleAlarm();
      } else {
        const startAt = this.parseStartAt(data);
        if (!Number.isFinite(startAt)) return fail(400, "Chọn ngày và giờ quay số (giờ Hà Nội).");
        if (startAt <= Date.now()) return fail(400, "Thời điểm quay phải ở tương lai.");
        let leadMs = 0;
        if (data.leadMs != null && Number.isFinite(Number(data.leadMs))) leadMs = this.clampLeadMs(data.leadMs);
        else {
          const h = Number(data.leadHours) || 0;
          const m = Number(data.leadMinutes) || 0;
          leadMs = this.clampLeadMs((h * 60 + m) * 60 * 1000);
        }
        const countdown = data.countdown != null ? this.clampCountdown(data.countdown) : this.clampCountdown(s.countdown);
        const spinFast = data.spinFast != null ? !!data.spinFast : !!s.spinFast;
        s.schedule = { startAt, leadMs, countdown, spinFast, error: null };
        if (data.countdown != null) s.countdown = countdown;
        if (data.spinFast != null) s.spinFast = spinFast;
        const prepAt = startAt - leadMs;
        if (prepAt <= Date.now() + 80) {
          const err = this.beginScheduled(Date.now());
          if (err) {
            s.schedule = { startAt, leadMs, countdown, spinFast, error: err };
            await this.clearScheduleAlarm();
          } else {
            await this.clearScheduleAlarm();
          }
        } else {
          await this.ctx.storage.setAlarm(prepAt);
        }
      }
    } else if (name === "reopen") {
      s.result = null;
      s.status = "open";
      s.revealAt = null;
      s.spinAt = null;
      s.late = null;
      s.schedule = null;
      await this.clearScheduleAlarm();
    } else if (name === "late") {
      // Late arrivals after the split: each goes to a random team among the currently smallest. Existing places untouched.
      if (s.status !== "done" || !s.result) return fail(409, "Chỉ thêm người đến muộn sau khi đã chia đội.");
      if (s.revealAt && Date.now() < s.revealAt) return fail(409, "Đang quay số, đợi có kết quả rồi thêm.");
      const raw = Array.isArray(data.names) ? data.names : String(data.names || "").split(/\r?\n/);
      const rd = readEntries(raw, data.office, data.rel);
      if (rd.error) return fail(400, `Tên tối đa ${MAX_NAME} ký tự.`);
      const taken = new Set(s.people.map((p) => keyOf(p.name)));
      s.result.forEach((t) => { if (t.captain) taken.add(keyOf(t.captain)); t.members.forEach((m) => taken.add(keyOf(m))); });
      const ents = [], seen = new Set(), dup = [];
      for (const e of rd.list) {
        if (seen.has(keyOf(e.name))) continue;
        seen.add(keyOf(e.name));
        if (taken.has(keyOf(e.name))) dup.push(e.name); else ents.push(e);
      }
      if (dup.length) return fail(409, `Đã có trong phòng: ${dup.join(", ")}.`);
      if (!ents.length) return fail(400, "Vui lòng nhập tên người đến muộn.");
      if (s.people.length + ents.length > MAX_PEOPLE) return fail(400, `Phòng tối đa ${MAX_PEOPLE} người.`);
      const at = Date.now(), placed = [], rels = [];
      for (const e of ents) {
        const p = mkPerson(s, e.name, this.officeId(e.office), e.rel, true);
        s.people.push(p);
        if (p.rel && !s.splitRel) { rels.push(p.name); continue; } // relatives: listed only, unless splitRel
        const n = p.name;
        const size = s.result.map((t) => t.members.length + (t.captain ? 1 : 0));
        const min = Math.min(...size);
        const cand = size.map((v, i) => (v === min ? i : -1)).filter((i) => i >= 0);
        const ti = cand[randInt(cand.length)];
        s.result[ti].members.push(n);
        placed.push({ name: n, team: ti });
      }
      if (placed.length) s.late = { names: placed.map((x) => x.name), all: ((s.late && s.late.all) || []).concat(placed.map((x) => x.name)), at, until: at + LATE_SPIN_MS };
    } else {
      return fail(400, "Thao tác không hợp lệ.");
    }
    await this.save();
    return { status: 200, body: this.view(true) };
  }

  async alarm() {
    const fresh = await this.ctx.storage.get("room");
    if (fresh) this.s = fresh;
    if (!this.s || !this.s.schedule || this.s.status === "done") return;
    const err = this.beginScheduled(Date.now());
    if (err) this.s.schedule = { ...this.s.schedule, error: err };
    await this.clearScheduleAlarm();
    await this.save();
  }

  async init(d) {
    if (this.s) return fail(409, "Phòng đã tồn tại.");
    this.s = {
      id: d.id,
      title: d.title,
      mode: d.mode,
      teams: d.teams,
      people: [],
      nextId: 1,
      offices: [],
      allowAdd: d.allowAdd !== false,
      creator: d.creator || "admin",
      status: "open",
      attendOpen: false,
      splitRel: !!d.splitRel,
      result: null,
      splitAt: null,
      ownerHash: d.ownerHash,
      createdAt: Date.now(),
      version: 0,
    };
    const s = this.s;
    (d.offices || []).forEach((o) => addRoomOffice(s, { name: o.name, abbr: o.abbr }));
    for (const e of d.people) s.people.push(mkPerson(s, e.name, officeFromText(s, e.office), e.rel, false));
    markListedCaptains(s);
    await this.save();
    return { status: 200, body: { id: d.id } };
  }
}

/* ---------- Durable Object: admin password, sessions, room index (single instance "main") ---------- */
const PBKDF2_ITER = 100000;
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_FAILS = 10;
const LOCK_MS = 10 * 60 * 1000;
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function pbkdf2(password, saltHex) {
  const salt = Uint8Array.from(saltHex.match(/../g), (h) => parseInt(h, 16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256));
}
const pwError = (p) =>
  typeof p !== "string" || p.length < 8 ? "Mật khẩu tối thiểu 8 ký tự." : p.length > 200 ? "Mật khẩu quá dài." : null;

const USER_RE = /^[a-z0-9._-]{3,32}$/;
const userError = (u) =>
  typeof u !== "string" || !USER_RE.test(u)
    ? "Tên đăng nhập 3–32 ký tự, chỉ gồm chữ không dấu, số, dấu chấm, gạch dưới, gạch ngang (không dấu cách)."
    : u === "admin" ? "Tên đăng nhập \"admin\" đã dùng cho quản trị viên." : null;
const normUser = (u) => (typeof u === "string" && u.trim() ? u.trim().toLowerCase() : "admin");

// Accounts: "pw" = the original admin password (username "admin"); "u:<name>" = room creator accounts.
// Sessions "s:<sha(token)>" = {u, exp} (legacy: a bare expiry number = admin). Lockout per account.
export class Index extends DurableObject {
  acctKey(u) { return u === "admin" ? "pw" : "u:" + u; }
  async hasPw() {
    return !!(await this.ctx.storage.get("pw"));
  }
  async setPw(u, password, extra = {}) {
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    await this.ctx.storage.put(this.acctKey(u), { ...extra, salt, hash: await pbkdf2(password, salt), iter: PBKDF2_ITER });
  }
  async newSession(u) {
    const token = randomString(40, "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789");
    const now = Date.now();
    const all = await this.ctx.storage.list({ prefix: "s:" });
    const dead = [...all].filter(([, v]) => (typeof v === "number" ? v : v.exp) < now).map(([k]) => k);
    if (dead.length) await this.ctx.storage.delete(dead);
    await this.ctx.storage.put("s:" + (await sha256(token)), { u, exp: now + SESSION_MS });
    return token;
  }
  // -> {user, role} or null
  async checkSession(token) {
    if (typeof token !== "string" || token.length !== 40) return null;
    const v = await this.ctx.storage.get("s:" + (await sha256(token)));
    if (!v) return null;
    const u = typeof v === "number" ? "admin" : v.u, exp = typeof v === "number" ? v : v.exp;
    if (exp <= Date.now()) return null;
    if (u !== "admin" && !(await this.ctx.storage.get("u:" + u))) return null;
    return { user: u, role: u === "admin" ? "admin" : "creator" };
  }
  async dropSessions(u) { // log out every session of one account
    const all = await this.ctx.storage.list({ prefix: "s:" });
    const ks = [...all].filter(([, v]) => (typeof v === "number" ? "admin" : v.u) === u).map(([k]) => k);
    if (ks.length) await this.ctx.storage.delete(ks);
  }
  // Verify an account password with per-account lockout. Returns null if ok, else {status, error}.
  async verify(u, password) {
    const pw = await this.ctx.storage.get(this.acctKey(u));
    if (!pw) return u === "admin" ? { status: 400, error: "Chưa đặt mật khẩu quản trị." } : { status: 401, error: "Sai tên đăng nhập hoặc mật khẩu." };
    const fk = u === "admin" ? "fails" : "f:" + u;
    const f = (await this.ctx.storage.get(fk)) || { n: 0, until: 0 };
    const now = Date.now();
    if (f.until > now) return { status: 429, error: `Sai quá nhiều lần. Thử lại sau ${Math.ceil((f.until - now) / 60000)} phút.` };
    if (typeof password === "string" && password.length <= 200 && safeEq(await pbkdf2(password, pw.salt), pw.hash)) {
      if (f.n) await this.ctx.storage.put(fk, { n: 0, until: 0 });
      return null;
    }
    f.n++;
    if (f.n >= MAX_FAILS) { f.n = 0; f.until = now + LOCK_MS; }
    await this.ctx.storage.put(fk, f);
    return f.until > now
      ? { status: 429, error: "Sai quá nhiều lần. Đã khoá 10 phút." }
      : { status: 401, error: `Sai mật khẩu (còn ${MAX_FAILS - f.n} lần thử).` };
  }
  async settings() {
    const v = (await this.ctx.storage.get("settings")) || {};
    return { offices: v.offices || DEFAULT_OFFICES, allowAdd: v.allowAdd !== false, event: { ...DEFAULT_EVENT, ...(v.event || {}) } };
  }
  async rooms() { return (await this.ctx.storage.get("rooms")) || []; }

  async op(name, data = {}, session = "") {
    const ok = (body) => ({ status: 200, body });
    const st = this.ctx.storage;
    if (name === "status") {
      const a = await this.checkSession(session);
      return ok({ hasPassword: await this.hasPw(), loggedIn: !!a, user: a ? a.user : null, role: a ? a.role : null });
    }
    if (name === "check") { const a = await this.checkSession(session); return ok({ admin: !!a, acct: a }); }
    if (name === "updateRoom") { // internal only (from Room DO): keep the admin list title / team count current
      const rooms = await this.rooms();
      const r = rooms.find((x) => x.id === data.id);
      if (r) { r.title = data.title; r.teams = data.teams; await st.put("rooms", rooms); }
      return ok({ ok: true });
    }
    if (name === "addRoom") { // internal only: the Worker never routes this from HTTP
      const rooms = await this.rooms();
      rooms.push(data.room);
      await st.put("rooms", rooms.slice(-500));
      return ok({ ok: true });
    }
    if (name === "verify") { // internal only (not routed from HTTP): password check with the same lockout as login
      const e = await this.verify(data.user || "admin", data.password);
      return e ? fail(e.status, e.error) : ok({ ok: true });
    }
    if (name === "defaults") return ok(await this.settings()); // internal only
    if (name === "saveDefaults") { // internal only (offices already validated); keeps the home-page event settings
      const cur = (await st.get("settings")) || {};
      await st.put("settings", { ...cur, offices: data.offices.map((o) => ({ name: o.name, abbr: o.abbr })), allowAdd: !!data.allowAdd });
      return ok({ ok: true });
    }
    if (name === "setup") {
      if (await this.hasPw()) return fail(409, "Mật khẩu quản trị đã được đặt.");
      const e = pwError(data.password);
      if (e) return fail(400, e);
      await this.setPw("admin", data.password);
      return ok({ session: await this.newSession("admin") });
    }
    if (name === "login") { // username optional: empty = "admin" (old login form / API)
      const u = normUser(data.username);
      if (u !== "admin" && !USER_RE.test(u)) return fail(401, "Sai tên đăng nhập hoặc mật khẩu.");
      const e = await this.verify(u, data.password);
      if (e) return fail(e.status, e.error);
      return ok({ session: await this.newSession(u), user: u, role: u === "admin" ? "admin" : "creator" });
    }
    const me = await this.checkSession(session);
    if (!me) return fail(401, "Phiên đăng nhập hết hạn. Vui lòng đăng nhập lại.");
    const isAdmin = me.role === "admin";
    if (name === "logout") {
      await st.delete("s:" + (await sha256(session)));
      return ok({ ok: true });
    }
    if (name === "password") { // own password; logs this account out everywhere, returns a fresh session
      const e = await this.verify(me.user, data.current);
      if (e) return fail(e.status === 401 ? 400 : e.status, e.status === 401 ? "Mật khẩu hiện tại không đúng." : e.error);
      const pe = pwError(data.password);
      if (pe) return fail(400, pe);
      const old = await st.get(this.acctKey(me.user));
      await this.setPw(me.user, data.password, isAdmin ? {} : { createdAt: old.createdAt });
      if (isAdmin) await st.delete([...(await st.list({ prefix: "s:" })).keys()]); // admin: log out everywhere (as before)
      else await this.dropSessions(me.user);
      return ok({ session: await this.newSession(me.user) });
    }
    if (name === "delete") { // admin: any room; creator: own rooms only. 2-step confirm is in the UI.
      if (typeof data.id !== "string" || !ROOM_RE.test(data.id)) return fail(400, "Mã phòng không hợp lệ.");
      const rooms = await this.rooms();
      const r = rooms.find((x) => x.id === data.id);
      if (!isAdmin && (!r || (r.creator || "admin") !== me.user)) return fail(403, "Bạn chỉ xoá được phòng do mình tạo.");
      await this.env.ROOMS.get(this.env.ROOMS.idFromName(data.id)).op("destroy");
      await st.put("rooms", rooms.filter((x) => x.id !== data.id));
      return ok({ ok: true });
    }
    if (name === "rooms") {
      const all = (await this.rooms()).map((r) => ({ ...r, creator: r.creator || "admin" }));
      return ok({ rooms: (isAdmin ? all : all.filter((r) => r.creator === me.user)).reverse() });
    }
    if (name === "settings") return ok(await this.settings()); // any account: prefill the create-room form
    if (!isAdmin) return fail(403, "Chỉ quản trị viên (admin) mới làm được thao tác này.");
    if (name === "savesettings") {
      const cur = await this.settings();
      const v = data.offices == null ? { offices: cur.offices } : validOffices(data.offices, false);
      if (v.error) return fail(400, v.error);
      const next = { offices: v.offices, allowAdd: data.allowAdd == null ? cur.allowAdd : !!data.allowAdd };
      await this.op("saveDefaults", next);
      if (data.event != null) {
        const e = data.event || {};
        const ev = {
          title: cleanName(e.title, MAX_TITLE) || DEFAULT_EVENT.title,
          date: typeof e.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && !isNaN(Date.parse(e.date)) ? e.date : null,
          tagline: cleanName(e.tagline, 120),
          room: typeof e.room === "string" && ROOM_RE.test(e.room) ? e.room : "",
        };
        if (!ev.date) return fail(400, "Ngày sự kiện không hợp lệ.");
        if (ev.title.length > MAX_TITLE || ev.tagline.length > 120) return fail(400, "Tên sự kiện tối đa 80 ký tự, khẩu hiệu tối đa 120 ký tự.");
        const all = (await st.get("settings")) || {};
        await st.put("settings", { ...all, event: ev });
      }
      return ok(await this.settings());
    }
    if (name === "users") {
      const all = await st.list({ prefix: "u:" });
      const rooms = await this.rooms();
      return ok({ users: [{ user: "admin", role: "admin", rooms: rooms.filter((r) => (r.creator || "admin") === "admin").length }].concat([...all].map(([k, v]) => ({
        user: k.slice(2), role: "creator", createdAt: v.createdAt, rooms: rooms.filter((r) => r.creator === k.slice(2)).length,
      }))) });
    }
    const u = typeof data.username === "string" ? data.username.trim().toLowerCase() : "";
    if (name === "adduser") {
      const ue = userError(u);
      if (ue) return fail(400, ue);
      if (await st.get("u:" + u)) return fail(409, `Tên đăng nhập "${u}" đã có.`);
      const pe = pwError(data.password);
      if (pe) return fail(400, pe);
      await this.setPw(u, data.password, { createdAt: Date.now() });
      return ok({ ok: true, user: u });
    }
    if (name === "deluser" || name === "resetpw") {
      if (u === "admin") return fail(400, "Không thao tác được trên tài khoản admin ở đây.");
      const acc = await st.get("u:" + u);
      if (!acc) return fail(404, "Không tìm thấy tài khoản.");
      if (name === "resetpw") {
        const pe = pwError(data.password);
        if (pe) return fail(400, pe);
        await this.setPw(u, data.password, { createdAt: acc.createdAt });
        await st.delete("f:" + u);
        await this.dropSessions(u);
        return ok({ ok: true });
      }
      await st.delete(["u:" + u, "f:" + u]);
      await this.dropSessions(u);
      const rooms = await this.rooms(), mine = rooms.filter((r) => r.creator === u);
      for (const r of mine) { r.creator = "admin"; await this.env.ROOMS.get(this.env.ROOMS.idFromName(r.id)).op("chown"); }
      if (mine.length) await st.put("rooms", rooms);
      return ok({ ok: true, rooms: mine.length });
    }
    return fail(400, "Thao tác không hợp lệ.");
  }
}

/* ---------- Worker ---------- */
const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const LOGO = b64ToBytes(LOGO_B64);
const FAVICON = b64ToBytes(FAVICON_B64);
const HERO = HERO_B64 ? b64ToBytes(HERO_B64) : null;
const HERO_SM = HERO_SM_B64 ? b64ToBytes(HERO_SM_B64) : null;
const HERO_WEBP = HERO_WEBP_B64 ? b64ToBytes(HERO_WEBP_B64) : null;
const HERO_SM_WEBP = HERO_SM_WEBP_B64 ? b64ToBytes(HERO_SM_WEBP_B64) : null;
const OG = OG_B64 ? b64ToBytes(OG_B64) : null;
const indexStub = (env) => env.INDEX.get(env.INDEX.idFromName("main"));
const png = (bytes) =>
  new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
const img = (bytes, type) =>
  new Response(bytes, { headers: { "content-type": type, "cache-control": "public, max-age=86400" } });

// Background track for the team spin. Lives in the [assets] directory (not inlined) because the
// mp3 is ~2.3MB and would push the worker over the compressed-size limit.
async function audioTrack(req, env) {
  if (!env.ASSETS) return new Response("", { status: 404 });
  const res = await env.ASSETS.fetch(req);
  const headers = new Headers(res.headers);
  headers.set("content-type", "audio/mpeg");
  headers.set("cache-control", "public, max-age=86400");
  if (!headers.has("accept-ranges")) headers.set("accept-ranges", "bytes");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const OG_TITLE = "Chinh phục đỉnh Yên Tử năm 2026";
const OG_DESC = "TÂM ĐỨC ĐỒNG LÒNG – CHINH PHỤC ĐỈNH CAO · 05/12/2026";

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function publicOrigin(req) {
  const url = new URL(req.url);
  const xf = (req.headers.get("x-forwarded-host") || "").split(",")[0].trim().toLowerCase();
  const host = (xf || req.headers.get("host") || url.host).split(":")[0].toLowerCase();
  if (host.startsWith("127.0.0.1") || host === "localhost" || host.endsWith(".local")) return url.origin;
  // Netlify proxies the public domain to workers.dev, so Host is often the Worker URL.
  return "https://event.tamduchanoi.com";
}

function withOg(page, { origin, path, description }) {
  const canon = origin + (path === "/" ? "/" : path.replace(/\/$/, "") || "/");
  const image = origin + "/og-chuadong-2.jpg";
  const desc = description || OG_DESC;
  return page
    .replace(/property="og:url" content="[^"]*"/, `property="og:url" content="${escapeHtml(canon)}"`)
    .replace(/property="og:image" content="[^"]*"/, `property="og:image" content="${escapeHtml(image)}"`)
    .replace(/property="og:image:secure_url" content="[^"]*"/, `property="og:image:secure_url" content="${escapeHtml(image)}"`)
    .replace(/property="og:description" content="[^"]*"/, `property="og:description" content="${escapeHtml(desc)}"`)
    .replace(/name="twitter:image" content="[^"]*"/, `name="twitter:image" content="${escapeHtml(image)}"`)
    .replace(/name="twitter:description" content="[^"]*"/, `name="twitter:description" content="${escapeHtml(desc)}"`)
    .replace(/name="description" content="[^"]*"/, `name="description" content="${escapeHtml(desc)}"`);
}

async function pageResponse(req, env, path, status = 200) {
  const origin = publicOrigin(req);
  let description = OG_DESC;
  const rm = path.match(/^\/r\/([a-z2-9]{8})\/?$/);
  if (rm) {
    try {
      const r = await env.ROOMS.get(env.ROOMS.idFromName(rm[1])).op("get");
      if (r.status === 200 && r.body && r.body.title) description = r.body.title;
    } catch {
      /* keep default description */
    }
  }
  const html = withOg(PAGE, { origin, path, description });
  return new Response(html, { status, headers: HTML_HEADERS });
}

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

async function readJson(req) {
  const len = Number(req.headers.get("content-length") || 0);
  if (len > 64 * 1024) return null;
  const txt = await req.text();
  if (txt.length > 64 * 1024) return null;
  try {
    const v = JSON.parse(txt || "{}");
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

// Public home-page data: event settings + live status of the featured room (no names).
async function eventInfo(env) {
  const b = (await indexStub(env).op("defaults")).body;
  const ev = b && b.event ? b.event : DEFAULT_EVENT; // robust right after a deploy (index restarting)
  let room = null;
  if (ev.room) {
    const r = await env.ROOMS.get(env.ROOMS.idFromName(ev.room)).op("get");
    if (r.status === 200) {
      const v = r.body;
      room = {
        id: v.id, title: v.title, mode: v.mode, status: v.status, locked: v.locked, spinning: v.status === "done" && !v.result,
        attendOpen: !!v.attendOpen,
        scheduled: !!v.scheduled,
        count: v.people.filter((p) => v.mode === "A" || p.present).length, total: v.people.length, teams: v.teams.length,
      };
    }
  }
  return json({ title: ev.title, date: ev.date, tagline: ev.tagline, room, now: Date.now() });
}

async function createRoom(env, body, acct) {
  const title = cleanName(body.title, MAX_TITLE) || "Chia đội";
  if (title.length > MAX_TITLE) return json({ error: `Tên phòng tối đa ${MAX_TITLE} ký tự.` }, 400);
  const mode = body.mode === "B" ? "B" : body.mode === "A" ? "A" : null;
  if (!mode) return json({ error: "Chế độ không hợp lệ." }, 400);
  const tv = validTeams(body.teams);
  if (tv.error) return json({ error: tv.error }, 400);
  const teams = tv.teams;
  // Offices: given list (create form) or the saved defaults; "saveDefault" (admin only) stores them as defaults.
  const idx = indexStub(env);
  const defs = (await idx.op("defaults")).body;
  const ov = body.offices == null ? { offices: defs.offices } : validOffices(body.offices, false);
  if (ov.error) return json({ error: ov.error }, 400);
  const allowAdd = body.allowAdd == null ? defs.allowAdd : !!body.allowAdd;
  if (body.saveDefault) {
    if (acct.role !== "admin") return json({ error: "Chỉ admin mới lưu được văn phòng mặc định." }, 403);
    await idx.op("saveDefaults", { offices: ov.offices, allowAdd });
  }
  let people = [];
  if (mode === "B") {
    const raw = Array.isArray(body.people) ? body.people : String(body.people || "").split(/\r?\n/);
    const rd = readEntries(raw, "", false);
    if (rd.error) return json({ error: rd.error }, 400);
    const seen = new Set();
    for (const e of rd.list) {
      if (seen.has(keyOf(e.name))) return json({ error: `Tên "${e.name}" bị trùng trong danh sách.` }, 400);
      seen.add(keyOf(e.name));
      people.push(e);
    }
    if (!people.length) return json({ error: "Vui lòng nhập danh sách người (mỗi dòng một tên)." }, 400);
    if (people.length > MAX_PEOPLE) return json({ error: `Tối đa ${MAX_PEOPLE} người.` }, 400);
  }
  const token = randomString(32, "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789");
  const ownerHash = await sha256(token);
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = randomString(8, "abcdefghijkmnpqrstuvwxyz23456789");
    const stub = env.ROOMS.get(env.ROOMS.idFromName(id));
    const r = await stub.op("init", { id, title, mode, teams, people, ownerHash, offices: ov.offices, allowAdd, creator: acct.user });
    if (r.status === 200) {
      await idx.op("addRoom", { room: { id, title, mode, teams: teams.length, createdAt: Date.now(), creator: acct.user } });
      return json({ id });
    }
  }
  return json({ error: "Không tạo được phòng, thử lại." }, 500);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;

    if ((req.method === "GET" || req.method === "HEAD") && path === "/audio/melodica.mp3") return audioTrack(req, env);
    if (req.method === "GET") {
      if (path === "/" || path === "/login" || path === "/new" || /^\/r\/[a-z2-9]{8}\/?$/.test(path))
        return pageResponse(req, env, path);
      if (/^\/r\/[^/]*\/?$/.test(path)) // malformed room link: page shows "Không tìm thấy phòng"
        return pageResponse(req, env, path, 404);
      if (path === "/xlsx.full.min.js")
        return new Response(XLSX_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
      if (path === "/logo.png") return png(LOGO);
      if (path === "/hero.jpg") return HERO ? img(HERO, "image/jpeg") : new Response("", { status: 404 });
      if (path === "/hero-sm.jpg") return HERO_SM ? img(HERO_SM, "image/jpeg") : new Response("", { status: 404 });
      if (path === "/hero.webp") return HERO_WEBP ? img(HERO_WEBP, "image/webp") : new Response("", { status: 404 });
      if (path === "/hero-sm.webp") return HERO_SM_WEBP ? img(HERO_SM_WEBP, "image/webp") : new Response("", { status: 404 });
      if (path === "/og.jpg" || path === "/og-chuadong-2.jpg") return OG ? img(OG, "image/jpeg") : new Response("", { status: 404 });
      if (path === "/api/event") return eventInfo(env);
      if (path === "/favicon.png" || path === "/favicon.ico") return png(FAVICON);
    }

    const session = req.headers.get("x-admin-session") || "";

    const am = path.match(/^\/api\/admin\/([a-z]+)$/);
    if (am) {
      const action = am[1];
      const gets = ["status", "rooms", "settings", "users"];
      const posts = ["setup", "login", "logout", "password", "delete", "savesettings", "adduser", "deluser", "resetpw"];
      if (!(req.method === "GET" ? gets : posts).includes(action)) return json({ error: "Không tìm thấy." }, 404);
      const body = req.method === "GET" ? {} : await readJson(req);
      if (!body) return json({ error: "Dữ liệu không hợp lệ." }, 400);
      const r = await indexStub(env).op(action, body, session);
      return json(r.body, r.status);
    }

    if (path === "/api/rooms" && req.method === "POST") {
      const acct = session ? (await indexStub(env).op("check", {}, session)).body.acct : null;
      if (!acct) return json({ error: "Chỉ tài khoản quản trị / người tạo phòng mới tạo phòng được. Vui lòng đăng nhập." }, 401);
      const body = await readJson(req);
      if (!body) return json({ error: "Dữ liệu không hợp lệ." }, 400);
      return createRoom(env, body, acct);
    }

    const m = path.match(/^\/api\/rooms\/([^/]+)(?:\/([a-z]+))?$/);
    if (m) {
      const [, id, action = "get"] = m;
      if (!ROOM_RE.test(id)) return json({ error: "Không tìm thấy phòng." }, 404);
      const isGet = action === "get";
      if (isGet !== (req.method === "GET")) return json({ error: "Method not allowed" }, 405);
      const allowed = ["get", "join", "confirm", "remove", "presence", "person", "attendance", "attendall", "captain", "teams", "split", "reopen", "late", "info", "addpeople", "edit", "lock", "unlock", "schedule"];
      if (!allowed.includes(action)) return json({ error: "Không tìm thấy." }, 404);
      const body = isGet ? {} : await readJson(req);
      if (!body) return json({ error: "Dữ liệu không hợp lệ." }, 400);
      const key = req.headers.get("x-owner-key") || "";
      const ownerHash = key ? await sha256(key) : "";
      const stub = env.ROOMS.get(env.ROOMS.idFromName(id));
      const acct = session ? (await indexStub(env).op("check", {}, session)).body.acct : null;
      let pwOk = false;
      // Unlock is the only room action that needs a password: the logged-in admin's own (same lockout as login).
      if (action === "unlock" && acct && acct.role === "admin" && typeof body.password === "string" && body.password) {
        const v = await indexStub(env).op("verify", { user: acct.user, password: body.password });
        if (v.status !== 200) return json({ error: v.status === 401 ? v.body.error.replace("Sai mật khẩu", "Sai mật khẩu admin") : v.body.error }, v.status === 401 ? 403 : v.status);
        pwOk = true;
      }
      delete body.password;
      const r = await stub.op(action, body, ownerHash, acct, pwOk);
      return json(r.body, r.status);
    }

    return new Response("Không tìm thấy trang.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  },
};
