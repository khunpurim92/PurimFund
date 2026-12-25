// ดึง NAV ล่าสุดของทุกชนิดหน่วยจาก SEC Open Data (ก.ล.ต.) → data/nav.json
// แอปใช้ไฟล์นี้อัปเดตมูลค่าพอร์ตอัตโนมัติ (ไม่เสียค่า AI)
// ใช้: SEC_API_KEY=xxxx node scripts/fetch-nav.mjs  · ต้องมี data/funds.json ก่อน
import fs from "node:fs/promises";
import path from "node:path";

const KEY = process.env.SEC_API_KEY;
const BASE = process.env.SEC_API_BASE || "https://api.sec.or.th";
const OUT_DIR = process.env.OUT_DIR || "data";
const DAYS = Number(process.env.NAV_DAYS || 10);   // ย้อนหลังกี่วัน (ครอบวันหยุดยาว)
const MIN_GAP_MS = 70;                              // ก.ล.ต. จำกัด ~5,000 ครั้ง / 5 นาที
const GH = !!process.env.GITHUB_ACTIONS;
if (!KEY) { console.error("❌ ไม่พบ SEC_API_KEY"); process.exit(1); }

const t0 = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = () => Math.round((Date.now() - t0) / 1000);
const note = (title, msg) => { console.log(`[${title}] ${msg}`); if (GH) console.log(`::notice title=${title}::${String(msg).replace(/\r?\n/g, " ").slice(0, 900)}`); };
const fail = (msg) => { console.error("❌ " + msg); if (GH) console.log(`::error title=NAV::${String(msg).slice(0, 900)}`); process.exit(1); };
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } })); }

let calls = 0, nextSlot = 0;
async function slot() { const now = Date.now(), at = Math.max(now, nextSlot); nextSlot = at + MIN_GAP_MS; if (at > now) await sleep(at - now); }
async function get(p, params = {}) {
  const u = new URL(BASE + p);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, v);
  for (let attempt = 0; attempt < 7; attempt++) {
    await slot(); calls++;
    let res;
    try { res = await fetch(u, { headers: { "Ocp-Apim-Subscription-Key": KEY, Accept: "application/json" } }); }
    catch (e) { console.warn(`  ⚠️ network error (${e.message})`); await sleep(2000 * (attempt + 1)); continue; }
    if (res.status === 204 || res.status === 404) return { items: [], next_cursor: null };
    if ([421, 429, 500, 502, 503, 504].includes(res.status)) { const ra = Number(res.headers.get("retry-after")) || 5 * (attempt + 1); await sleep(ra * 1000); continue; }
    if (!res.ok) throw new Error(`${res.status} ${p}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }
  throw new Error(`retry เกินกำหนด: ${p}`);
}
async function all(p, params, maxPages) {
  const out = []; let cursor = "", page = 0;
  do {
    const j = await get(p, { ...params, page_size: 100, next_cursor: cursor });
    out.push(...(Array.isArray(j) ? j : j.items || []));
    cursor = Array.isArray(j) ? null : j.next_cursor; page++;
  } while (cursor && page < maxPages);
  return out;
}

const bkk = (d) => new Date(d.getTime() + 7 * 3600e3).toISOString().slice(0, 10);
const end = bkk(new Date()), start = bkk(new Date(Date.now() - DAYS * 864e5));
const funds = JSON.parse(await fs.readFile(path.join(OUT_DIR, "funds.json"), "utf8")).funds;
const byId = new Map(funds.map((f) => [f.id, f]));
const EP = "/v2/fund/daily-info/nav";
const range = { start_nav_date: start, end_nav_date: end };

/* วิธี 1: ขอทุกกองในช่วงวันที่ทีเดียว · วิธี 2 (สำรอง): ขอทีละกอง */
let rows = [], mode = "all";
try { rows = await all(EP, range, 600); } catch (e) { console.warn("วิธี 1 ใช้ไม่ได้: " + e.message); rows = []; }
if (rows.length < 100) {
  mode = "per-fund"; rows = [];
  const errs = [];
  await pool(funds.map((f) => f.id), 6, async (id, i) => {
    try { rows.push(...(await all(EP, { proj_id: id, ...range }, 5))); }
    catch (e) { if (errs.length < 5) errs.push(e.message); }
    if (i % 400 === 0) console.log(`  … ${i}/${funds.length} กอง ${rows.length} แถว ${secs()}s`);
  });
  if (errs.length) note("ตัวอย่าง error", errs.join(" | "));
}
if (rows[0]) note("ตัวอย่างแถว", JSON.stringify(rows[0]).slice(0, 400));

const latest = new Map();
for (const r of rows) {
  const nav = Number(r.last_val ?? r.nav ?? r.nav_value), d = String(r.nav_date || "").slice(0, 10);
  if (!(nav > 0) || !d) continue;
  const f = byId.get(r.proj_id);
  const cls = String(r.fund_class_name || "").trim().toUpperCase();
  const key = cls && cls !== "-" ? cls : f ? f.c.toUpperCase() : null;
  if (!key) continue;
  const k = (r.proj_id || "") + "|" + key, o = latest.get(k);
  if (!o || d > o.d) latest.set(k, { key, proj: r.proj_id, nav, d });
}
const n = {}, perProj = new Map(), owner = new Map(), clash = new Set();
for (const v of latest.values()) {
  if (owner.has(v.key) && owner.get(v.key) !== v.proj) clash.add(v.key);   // ชื่อชนิดหน่วยซ้ำข้ามกอง เช่น "MAIN" → ใช้ไม่ได้
  owner.set(v.key, v.proj);
  n[v.key] = [Math.round(v.nav * 10000) / 10000, v.d];
  perProj.set(v.proj, (perProj.get(v.proj) || []).concat(v));
}
for (const k of clash) delete n[k];
if (clash.size) note("ชื่อซ้ำข้ามกอง", `${clash.size} ชื่อ เช่น ${[...clash].slice(0, 5).join(", ")}`);
// กองที่มีชนิดหน่วยเดียว: ใช้รหัสกองหลักได้ด้วย
for (const [proj, L] of perProj) { const f = byId.get(proj); if (f && L.length === 1 && !n[f.c.toUpperCase()]) n[f.c.toUpperCase()] = [Math.round(L[0].nav * 10000) / 10000, L[0].d]; }

const count = Object.keys(n).length;
if (count < 50) fail(`ได้ NAV แค่ ${count} รายการ (แถวดิบ ${rows.length}, โหมด ${mode}, ${calls} calls) ไม่บันทึกทับไฟล์เดิม`);
const asOf = Object.values(n).reduce((m, x) => (x[1] > m ? x[1] : m), "");
await fs.writeFile(path.join(OUT_DIR, "nav.json"), JSON.stringify({ updated: new Date().toISOString(), asOf, source: "SEC Open Data " + EP, n }));
note("NAV", `${count} รายการ ณ ${asOf} · โหมด ${mode} · ${rows.length} แถว · ${calls} calls · ${secs()}s`);
