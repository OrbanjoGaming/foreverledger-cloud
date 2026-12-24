// ForeverLedger snapshot core: TypeScript port of the updater's FLCore.cs.
// Turns Blizzard auction snapshots into market stats, keeping the same per-house
// text state format (house_<id>.txt) so history carries over unchanged.

export type Listing = { item: number; qty: number; unit: number; tl: number };
export type Stat = {
  m14: number; w14: number; m60: number; w60: number; s: number; e: number; p: number;
  min: number; num: number; mkt: number;
};
export type House = {
  id: number; name: string; time: number; h14: number; mode: number; auctions: number; salesV: number;
  prev: Lst; stats: Map<number, Stat>;
};
// Per-house output piece, so building Data.lua never has to re-read full house state.
export type Frag = {
  id: number; hasStats: boolean; salesOk: boolean; section: string;
  rows: [number, number, number, number | null, number, number, number][]; // id, mkt, hist, spd, S, E, P
};

const SALES_VERSION = 3;
const PRICE_SLACK = 1.3;
const CHEAP_SLACK = 1.02;
const MIN_SALES_HOURS = 72;
// Absurd listings (a 25c item posted for thousands of gold): anything over ABSURD x the
// item's reference price is left out of the averages. If nothing else is up, the snapshot
// counts as CLAMP x the reference, so a price that really did jump can still climb.
const ABSURD = 10;
const CLAMP = 3;
const HEAL_WEIGHT = 24;   // a ruined average restarts from today's price with at most this many hours behind it
export type Refs = Map<number, [number, number]>;   // item -> [market, historical] reference

const D = (s: string | undefined) => { const v = Number(s); return Number.isFinite(v) ? v : 0; };
const trunc = (v: number) => Math.trunc(v);
const newStat = (): Stat => ({ m14: 0, w14: 0, m60: 0, w60: 0, s: 0, e: 0, p: 0, min: 0, num: 0, mkt: 0 });

// C# custom format "0.##"-style: round to d decimals, drop trailing zeros
export function F(v: number, d: number): string {
  let s = v.toFixed(d);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}
// Math.Round (banker's rounding)
function bround(v: number): number {
  const f = Math.floor(v), d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}
const Num = (v: number) => (v > 0 ? String(bround(v)) : "");

// ---------------------------------------------------------------- state
export function load(text: string | null, id: number): House {
  const h: House = { id, name: "", time: 0, h14: 0, mode: 0, auctions: 0, salesV: 0, prev: emptyLst(), stats: new Map() };
  if (text == null) { h.salesV = SALES_VERSION; return h; }
  const prev = new Map<number, Listing>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const c = line.charCodeAt(0);
    const p = line.replace(/\r$/, "").split("|");
    if (c === 72 && p[0] === "H" && p.length >= 6) {
      h.time = trunc(D(p[1])); h.h14 = D(p[2]); h.mode = trunc(D(p[3])); h.auctions = trunc(D(p[4])); h.name = p[5];
      if (p.length >= 7) h.salesV = trunc(D(p[6]));
    } else if (c === 83 && p[0] === "S" && p.length >= 11) {
      const s = newStat();
      s.m14 = D(p[2]); s.w14 = D(p[3]); s.m60 = D(p[4]); s.w60 = D(p[5]);
      s.s = D(p[6]); s.e = D(p[7]); s.p = D(p[8]); s.min = D(p[9]); s.num = trunc(D(p[10]));
      if (p.length >= 12) s.mkt = D(p[11]);
      h.stats.set(trunc(D(p[1])), s);
    } else if (c === 76 && p[0] === "L" && p.length >= 6) {
      prev.set(trunc(D(p[1])), { item: trunc(D(p[2])), qty: trunc(D(p[3])), unit: D(p[4]), tl: trunc(D(p[5])) });
    }
  }
  h.prev = lstFromMap(prev);
  if (h.salesV < SALES_VERSION) {
    for (const s of h.stats.values()) { s.s = 0; s.e = 0; s.p = 0; }
    h.h14 = 0; h.salesV = SALES_VERSION;
  }
  return h;
}

export function save(h: House): string {
  const out: string[] = [];
  out.push(`H|${h.time}|${F(h.h14, 3)}|${h.mode}|${h.auctions}|${h.name.replaceAll("|", "")}|${h.salesV}\n`);
  for (const [k, s] of h.stats) {
    out.push(`S|${k}|${F(s.m14, 2)}|${F(s.w14, 4)}|${F(s.m60, 2)}|${F(s.w60, 4)}|${F(s.s, 4)}|${F(s.e, 4)}|${F(s.p, 2)}|${F(s.min, 0)}|${s.num}|${F(s.mkt, 0)}\n`);
  }
  const P = h.prev;
  for (let i = 0; i < P.n; i++) out.push(`L|${P.id[i]}|${P.item[i]}|${P.qty[i]}|${F(P.unit[i], 2)}|${P.tl[i]}\n`);
  return out.join("");
}

// Listings as parallel typed arrays (struct-of-arrays): no per-listing objects, so a
// 300k-listing house loads, diffs and saves in a fraction of the CPU.
export type Lst = { n: number; id: Float64Array; item: Int32Array; qty: Int32Array; unit: Float64Array; tl: Uint8Array };
export function lstFromMap(m: Map<number, Listing>): Lst {
  const n = m.size;
  const o: Lst = { n, id: new Float64Array(n), item: new Int32Array(n), qty: new Int32Array(n), unit: new Float64Array(n), tl: new Uint8Array(n) };
  let i = 0;
  for (const [k, l] of m) { o.id[i] = k; o.item[i] = l.item; o.qty[i] = l.qty; o.unit[i] = l.unit; o.tl[i] = l.tl; i++; }
  return o;
}
export const emptyLst = (): Lst => ({ n: 0, id: new Float64Array(0), item: new Int32Array(0), qty: new Int32Array(0), unit: new Float64Array(0), tl: new Uint8Array(0) });

// binary: [n u32][pad u32][id f64*n][unit f64*n][item i32*n][qty i32*n][tl u8*n]
export function lstToBin(l: Lst): Uint8Array {
  const n = l.n;
  const buf = new ArrayBuffer(8 + n * 25);
  new Uint32Array(buf, 0, 1)[0] = n;
  new Float64Array(buf, 8, n).set(l.id.subarray(0, n));
  const u = new Float64Array(buf, 8 + n * 8, n);
  for (let i = 0; i < n; i++) u[i] = Math.round(l.unit[i] * 100) / 100;
  new Int32Array(buf, 8 + n * 16, n).set(l.item.subarray(0, n));
  new Int32Array(buf, 8 + n * 20, n).set(l.qty.subarray(0, n));
  new Uint8Array(buf, 8 + n * 24, n).set(l.tl.subarray(0, n));
  return new Uint8Array(buf);
}
export function lstFromBin(b: ArrayBuffer): Lst {
  const n = new Uint32Array(b, 0, 1)[0];
  return {
    n, id: new Float64Array(b, 8, n), unit: new Float64Array(b, 8 + n * 8, n),
    item: new Int32Array(b, 8 + n * 16, n), qty: new Int32Array(b, 8 + n * 20, n), tl: new Uint8Array(b, 8 + n * 24, n),
  };
}

const L = (o: unknown) => { const v = Number(o); return Number.isFinite(v) ? trunc(v) : 0; };
const TL: Record<string, number> = { SHORT: 1, MEDIUM: 2, LONG: 3, VERY_LONG: 4 };

// order of indices sorted by id (identity when already ascending)
function idOrder(id: Float64Array, n: number): Uint32Array {
  const o = new Uint32Array(n);
  let sorted = true;
  for (let i = 0; i < n; i++) { o[i] = i; if (i > 0 && id[i] < id[i - 1]) sorted = false; }
  if (!sorted) o.sort((a, b) => id[a] - id[b]);
  return o;
}

// TSM-style market value over a contiguous run of (unit, qty) pairs already sorted by unit
function marketOfSorted(u: Float64Array, q: Float64Array, a: number, b: number): number {
  let total = 0;
  for (let i = a; i < b; i++) total += q[i];
  const lim15 = Math.max(1, total * 0.15), lim30 = Math.max(1, total * 0.30);
  let cum = 0, sum = 0;
  for (let i = a; i < b; i++) {
    const x0 = u[i], x1 = q[i];
    if (cum >= lim15) {
      if (cum >= lim30) break;
      if (x0 > 1.2 * (sum / cum)) break;
    }
    const cap = (cum < lim15 ? lim15 : lim30) - cum;
    const take = Math.min(x1, Math.max(1, cap));
    sum += take * x0; cum += take;
  }
  return cum > 0 ? sum / cum : 0;
}

// ---------------------------------------------------------------- snapshot
export function processSnap(h: House, auctions: unknown, commodities: unknown, snapTime: number, name: string, refs: Refs | null = null): string {
  if (name) h.name = name;
  const A = Array.isArray(auctions) ? auctions : [], C = Array.isArray(commodities) ? commodities : [];
  const cap = A.length + C.length;
  const id = new Float64Array(cap), item = new Int32Array(cap), qty = new Int32Array(cap);
  const price = new Float64Array(cap), tl = new Uint8Array(cap), comm = new Uint8Array(cap);
  let n = 0;
  for (let pass = 0; pass < 2; pass++) {
    const list = pass === 0 ? A : C;
    for (let i = 0; i < list.length; i++) {
      const a = list[i] as any;
      if (!a || typeof a !== "object") continue;
      const it = L(a.item?.id);
      if (it <= 0) continue;
      let q = L(a.quantity); if (q < 1) q = 1;
      id[n] = L(a.id); item[n] = it; qty[n] = q;
      price[n] = pass === 1 ? L(a.unit_price) : L(a.buyout);
      tl[n] = TL[a.time_left] ?? 0; comm[n] = pass;
      n++;
    }
  }

  // group listings by item, in first-appearance order (counting sort, stable)
  const gOf = new Map<number, number>();
  const gid = new Int32Array(n);
  const gItem: number[] = [];
  for (let i = 0; i < n; i++) {
    let g = gOf.get(item[i]);
    if (g === undefined) { g = gItem.length; gOf.set(item[i], g); gItem.push(item[i]); }
    gid[i] = g;
  }
  const G = gItem.length;
  const gStart = new Int32Array(G + 1);
  for (let i = 0; i < n; i++) gStart[gid[i] + 1]++;
  for (let g = 0; g < G; g++) gStart[g + 1] += gStart[g];
  const fill = gStart.slice(0, G);
  const ord = new Int32Array(n);
  for (let i = 0; i < n; i++) ord[fill[gid[i]]++] = i;

  // stack-price mode (whole stack vs per item), from items listed both singly and in stacks
  {
    const ratios: number[] = [];
    const singles: number[] = [];
    for (let g = 0; g < G; g++) {
      singles.length = 0;
      for (let k = gStart[g]; k < gStart[g + 1]; k++) {
        const i = ord[k];
        if (!comm[i] && qty[i] === 1 && price[i] > 0) singles.push(price[i]);
      }
      if (!singles.length) continue;
      singles.sort((a, b) => a - b);
      const m = singles[Math.floor(singles.length / 2)];
      if (!(m > 0)) continue;
      for (let k = gStart[g]; k < gStart[g + 1]; k++) {
        const i = ord[k];
        if (comm[i] || qty[i] < 2 || price[i] <= 0) continue;
        ratios.push(Math.log(price[i] / m) / Math.log(qty[i]));
      }
    }
    if (ratios.length >= 20) {
      ratios.sort((a, b) => a - b);
      h.mode = ratios[Math.floor(ratios.length / 2)] > 0.5 ? 1 : 2;
    }
  }
  const useMode = h.mode === 0 ? 1 : h.mode;
  const unit = new Float64Array(n);
  for (let i = 0; i < n; i++) unit[i] = price[i] <= 0 ? 0 : (comm[i] || useMode === 2 ? price[i] : price[i] / qty[i]);

  const first = h.time === 0 || h.prev.n === 0;
  let hrs = first ? 1 : (snapTime - h.time) / 3600.0;
  if (hrs <= 0) hrs = 1;
  const diffOk = !first && hrs <= 3.0;
  const w = Math.min(hrs, 6);
  const d14 = Math.exp(-hrs / 336.0), d60 = Math.exp(-hrs / 1440.0);

  for (const s of h.stats.values()) {
    s.m14 *= d14; s.w14 *= d14; s.m60 *= d60; s.w60 *= d60;
    s.s *= d14; s.e *= d14; s.p *= d14;
    s.min = 0; s.num = 0; s.mkt = 0;
  }
  h.h14 *= d14;
  if (diffOk) h.h14 += hrs;

  // reference price per item: all houses together (refsOf), else this house's own history
  const refOf = new Map<number, number>();
  const refFor = (it: number, s: Stat | undefined): number => {
    let r = refOf.get(it);
    if (r === undefined) {
      const g = refs?.get(it);
      r = g ? Math.max(g[0], g[1]) : (s && s.w14 >= 12 ? s.m14 / s.w14 : 0);
      refOf.set(it, r);
    }
    return r;
  };
  let absurd = 0, healed = 0;

  // current snapshot, per item
  const curMin = new Map<number, number>();
  const su = new Float64Array(n), sq = new Float64Array(n), tmp: number[] = [];
  for (let g = 0; g < G; g++) {
    const it = gItem[g];
    let s = h.stats.get(it); if (!s) { s = newStat(); h.stats.set(it, s); }
    s.num = gStart[g + 1] - gStart[g];
    tmp.length = 0;
    for (let k = gStart[g]; k < gStart[g + 1]; k++) { const i = ord[k]; if (unit[i] > 0) tmp.push(i); }
    if (!tmp.length) continue;
    tmp.sort((a, b) => unit[a] - unit[b]);
    const a0 = gStart[g];
    for (let k = 0; k < tmp.length; k++) { su[a0 + k] = unit[tmp[k]]; sq[a0 + k] = qty[tmp[k]]; }
    const mn = su[a0];
    s.min = mn;
    curMin.set(it, mn);
    const ref = refFor(it, s);
    let end = a0 + tmp.length;
    if (ref > 0) while (end > a0 && su[end - 1] > ref * ABSURD) { end--; absurd++; }
    const m = end > a0 ? marketOfSorted(su, sq, a0, end) : ref * CLAMP;
    s.mkt = m;
    s.m14 += m * w; s.w14 += w; s.m60 += m * w; s.w60 += w;
  }

  // reset averages that absurd listings ruined before they were filtered
  for (const [it, s] of h.stats) {
    const ref = refFor(it, s);
    if (!(ref > 0)) continue;
    const v = s.mkt > 0 ? s.mkt : ref;
    let hit = false;
    if (s.w14 > 0 && s.m14 / s.w14 > ref * ABSURD) { s.w14 = Math.min(s.w14, HEAL_WEIGHT); s.m14 = v * s.w14; hit = true; }
    if (s.w60 > 0 && s.m60 / s.w60 > ref * ABSURD) { s.w60 = Math.min(s.w60, HEAL_WEIGHT); s.m60 = v * s.w60; hit = true; }
    if (s.s > 0 && s.p / s.s > ref * ABSURD) { s.p = s.s * ref; hit = true; }
    if (hit) healed++;
  }

  let sold = 0, soldListings = 0;
  if (diffOk) {
    const P = h.prev, pn = P.n;
    // match listings by auction id: merge-join over id-sorted orders
    const po = idOrder(P.id, pn), co = idOrder(id, n);
    const curOfPrev = new Int32Array(pn).fill(-1);
    const inPrev = new Uint8Array(n);
    for (let x = 0, y = 0; x < pn && y < n;) {
      const a = P.id[po[x]], b = id[co[y]];
      if (a === b) { curOfPrev[po[x]] = co[y]; inPrev[co[y]] = 1; x++; y++; }
      else if (a < b) x++; else y++;
    }
    const prevMin = new Map<number, number>();
    for (let i = 0; i < pn; i++) {
      const u = P.unit[i]; if (u <= 0) continue;
      const m = prevMin.get(P.item[i]); if (m === undefined || u < m) prevMin.set(P.item[i], u);
    }
    const fresh = new Map<number, number>();   // item*1e6+qty -> new listings of that item and stack size
    for (let j = 0; j < n; j++) {
      if (inPrev[j]) continue;
      const key = item[j] * 1e6 + qty[j];
      fresh.set(key, (fresh.get(key) ?? 0) + 1);
    }
    for (let i = 0; i < pn; i++) {
      const pItem = P.item[i], pQty = P.qty[i], pUnit = P.unit[i], pTl = P.tl[i];
      let soldQty = 0, expQty = 0;
      const j = curOfPrev[i];
      if (j >= 0) {
        if (qty[j] < pQty) soldQty = pQty - qty[j];
      } else if (pTl === 1) expQty = pQty;
      else if (pTl >= 3 || (pTl === 2 && hrs <= 0.75)) {
        const key = pItem * 1e6 + pQty;
        const c = fresh.get(key);
        if (c !== undefined && c > 0) { fresh.set(key, c - 1); continue; }
        if (pUnit <= 0) continue;
        const ref = refFor(pItem, h.stats.get(pItem));
        if (ref > 0 && pUnit > ref * ABSURD) continue;   // an absurd listing going away isn't a sale
        const cm = curMin.get(pItem);
        if (cm !== undefined) {
          if (pUnit > cm * CHEAP_SLACK) continue;
        } else {
          const pm = prevMin.get(pItem);
          if (pm !== undefined && pm > 0 && pUnit > pm * PRICE_SLACK) continue;
        }
        soldQty = pQty;
        soldListings++;
      }
      if (soldQty === 0 && expQty === 0) continue;
      let s = h.stats.get(pItem); if (!s) { s = newStat(); h.stats.set(pItem, s); }
      s.s += soldQty; s.e += expQty;
      if (pUnit > 0) s.p += soldQty * pUnit;
      sold += soldQty;
    }
  }

  for (const [k, s] of h.stats) {
    if (s.num === 0 && s.w60 < 0.05 && s.s < 0.01 && s.e < 0.01) h.stats.delete(k);
  }

  h.prev = { n, id: id.subarray(0, n), item: item.subarray(0, n), qty: qty.subarray(0, n), unit: unit.subarray(0, n), tl: tl.subarray(0, n) };
  h.time = snapTime;
  h.auctions = n;
  return `${n} auctions, ${G} items, ${sold} est. sold (${soldListings} listings), ${absurd} absurd listings ignored, ${healed} averages reset` +
    (first ? " (first snapshot)" : "") + (!first && !diffOk ? " (gap too long, sales not counted)" : "");
}

// ---------------------------------------------------------------- output
export function fragOf(h: House): Frag {
  const salesOk = h.h14 >= MIN_SALES_HOURS;
  const frag: Frag = { id: h.id, hasStats: h.stats.size > 0, salesOk, section: "", rows: [] };
  if (!frag.hasStats) return frag;
  let histHours = 0;
  for (const st of h.stats.values()) if (st.w60 > histHours) histHours = st.w60;
  const sb: string[] = [];
  sb.push(`    [${h.id}] = { name = "${h.name.replaceAll('"', "")}", time = ${h.time}, auctions = ${h.auctions}, items = ${h.stats.size}, hours = ${F(h.h14, 1)}, histHours = ${F(histHours, 1)},\n      data = [[`);
  for (const [k, s] of h.stats) {
    const mkt = s.w14 > 0 ? s.m14 / s.w14 : 0;
    const hist = s.w60 > 0 ? s.m60 / s.w60 : 0;
    const spdV = salesOk ? s.s / h.h14 * 24 : null;
    const spd = spdV !== null ? F(spdV, 3) : "";
    const rate = (s.s + s.e) >= 1 ? F(s.s / (s.s + s.e), 3) : "";
    const avg = s.s >= 0.5 ? Num(s.p / s.s) : "";
    sb.push(`${k},${Num(s.min)},${s.num},${Num(mkt)},${Num(hist)},${spd},${rate},${avg};`);
    frag.rows.push([k, mkt, hist, spdV, s.s, s.e, s.p]);
  }
  sb.push("]] },\n");
  frag.section = sb.join("");
  return frag;
}

function median(l: number[]) {
  l.sort((a, b) => a - b);
  const n = l.length;
  return n === 0 ? 0 : (n % 2 === 1 ? l[(n - 1) / 2] : (l[n / 2 - 1] + l[n / 2]) / 2);
}

export function buildLua(frags: Frag[], region: string, now: number): string {
  const sb: string[] = [];
  sb.push("-- Written by the ForeverLedger updater from Blizzard's auction data. Don't edit.\n");
  sb.push(`FOREVERLEDGER_MARKET = {\n  v = 1,\n  time = ${now},\n  region = "${region}",\n  houses = {\n`);
  const rM = new Map<number, number[]>(), rH = new Map<number, number[]>(), rSpd = new Map<number, number[]>();
  const rSum = new Map<number, [number, number, number]>();
  let salesHouses = 0;
  for (const f of frags) if (f.hasStats && f.salesOk) salesHouses++;
  for (const f of frags) {
    if (!f.hasStats) continue;
    sb.push(f.section);
    for (const [id, mkt, hist, spd, S, E, P] of f.rows) {
      if (mkt > 0) { let l = rM.get(id); if (!l) { l = []; rM.set(id, l); } l.push(mkt); }
      if (hist > 0) { let l = rH.get(id); if (!l) { l = []; rH.set(id, l); } l.push(hist); }
      if (spd !== null) { let l = rSpd.get(id); if (!l) { l = []; rSpd.set(id, l); } l.push(spd); }
      let t = rSum.get(id); if (!t) { t = [0, 0, 0]; rSum.set(id, t); }
      t[0] += S; t[1] += E; t[2] += P;
    }
  }
  sb.push("  },\n  regionData = [[");
  const ids = new Set<number>([...rM.keys(), ...rSum.keys()]);
  for (const id of ids) {
    const lm = rM.get(id), lh = rH.get(id), ls = rSpd.get(id), t = rSum.get(id);
    const mkt = lm ? median(lm) : 0;
    const hist = lh ? median(lh) : 0;
    let spd = "";
    if (ls && salesHouses > 0) { let tot = 0; for (const v of ls) tot += v; spd = F(tot / salesHouses, 3); }
    const rate = t && t[0] + t[1] >= 1 ? F(t[0] / (t[0] + t[1]), 3) : "";
    const avg = t && t[0] >= 0.5 ? Num(t[2] / t[0]) : "";
    sb.push(`${id},${Num(mkt)},${Num(hist)},${spd},${rate},${avg};`);
  }
  sb.push("]],\n}\n");
  return sb.join("");
}

// Reference prices for spotting absurd listings: the median of all houses (3 or more),
// checked against TSM's public region data ("id,market,historical,...;" rows).
export function refsOf(frags: Frag[], tsmLua: string): [number, number, number][] {
  const mk = new Map<number, number[]>(), hs = new Map<number, number[]>();
  const push = (m: Map<number, number[]>, id: number, v: number) => {
    if (!(v > 0)) return;
    const l = m.get(id); if (l) l.push(v); else m.set(id, [v]);
  };
  for (const f of frags) for (const r of f.rows) { push(mk, r[0], r[1]); push(hs, r[0], r[2]); }
  const tsm = new Map<number, [number, number]>();
  for (const m of tsmLua.matchAll(/(\d+),(\d*),(\d*),[^,;]*,[^,;]*,[^,;]*;/g)) tsm.set(Number(m[1]), [Number(m[2]), Number(m[3])]);
  const pick = (l: number[] | undefined, t: number) => {
    const g = l && l.length >= 3 ? median(l) : 0;
    if (!g || !t) return g || t || 0;
    return g > t * ABSURD || t > g * ABSURD ? Math.min(g, t) : Math.max(g, t);
  };
  const out: [number, number, number][] = [];
  for (const id of new Set([...mk.keys(), ...hs.keys(), ...tsm.keys()])) {
    const t = tsm.get(id);
    const a = pick(mk.get(id), t?.[0] ?? 0), b = pick(hs.get(id), t?.[1] ?? 0);
    if (a > 0 || b > 0) out.push([id, Math.round(a), a > 0 && b > a * ABSURD ? 0 : Math.round(b)]);
  }
  return out;
}

// ---------------------------------------------------------------- compact state
// house_<id>.json = header + stats (small JSON); listings live in a separate binary file.
const R = (v: number, d: number) => { const x = Number(v.toFixed(d)); return x === 0 ? 0 : x; };
export function statsJson(h: House, bin: string): string {
  const s: number[] = [];
  for (const [k, t] of h.stats) {
    s.push(k, R(t.m14, 2), R(t.w14, 4), R(t.m60, 2), R(t.w60, 4), R(t.s, 4), R(t.e, 4), R(t.p, 2), R(t.min, 0), t.num, R(t.mkt, 0));
  }
  return JSON.stringify({ h: [h.time, R(h.h14, 3), h.mode, h.auctions, h.name.replaceAll("|", ""), h.salesV], s, bin });
}
// o.l (flat listing array) is the earlier all-JSON format, read for compatibility
export function houseFromJson(o: any, id: number, prev: Lst | null): House {
  const h: House = {
    id, time: o.h[0], h14: o.h[1], mode: o.h[2], auctions: o.h[3], name: o.h[4], salesV: o.h[5],
    prev: prev ?? emptyLst(), stats: new Map(),
  };
  const s: number[] = o.s;
  for (let i = 0; i < s.length; i += 11) {
    h.stats.set(s[i], { m14: s[i + 1], w14: s[i + 2], m60: s[i + 3], w60: s[i + 4], s: s[i + 5], e: s[i + 6], p: s[i + 7], min: s[i + 8], num: s[i + 9], mkt: s[i + 10] });
  }
  if (!prev && Array.isArray(o.l)) {
    const l: number[] = o.l, n = l.length / 5;
    const P: Lst = { n, id: new Float64Array(n), item: new Int32Array(n), qty: new Int32Array(n), unit: new Float64Array(n), tl: new Uint8Array(n) };
    for (let i = 0, k = 0; i < n; i++, k += 5) { P.id[i] = l[k]; P.item[i] = l[k + 1]; P.qty[i] = l[k + 2]; P.unit[i] = l[k + 3]; P.tl[i] = l[k + 4]; }
    h.prev = P;
  }
  return h;
}
