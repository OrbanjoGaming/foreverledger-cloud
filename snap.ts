// ForeverLedger auction snapshots, run by GitHub Actions (.github/workflows/snapshots.yml).
// Checks every WoW: Forever auction house on Blizzard's API, updates each house's price history
// when there is a new snapshot, and publishes the files every ForeverLedger updater downloads.
//
// Everything is kept in this repo's releases (GitHub doesn't meter their downloads):
//   release "history": state-<time>.tar.gz  price history (the newest one counts, a few older ones are backups)
//   release "live":    Data.lua.gz + ah.json, TSM.lua.gz + tsm.json, Community.lua.gz + community.json, addon / updater / installer files
// THIS REPO IS PUBLIC: never write a token or secret to a file that gets uploaded, or to the log.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { buildLua, type Frag, fragOf, type House, houseFromJson, load, lstFromBin, lstToBin, processSnap, type Refs, refsOf, statsJson } from "./core.ts";
import { tsmLua } from "./tsm.ts";

const REPO = process.env.GITHUB_REPOSITORY ?? "OrbanjoGaming/foreverledger-cloud";
const SUPA = "https://pkafhevjzphuglmxuxad.supabase.co";
const API = `${SUPA}/functions/v1/fl`;
const ORIGIN = `${SUPA}/storage/v1/object/public/fl`;   // where the publisher PC uploads new addon versions
const RULESET = 1;
const KEEP = 4;
const W = "work", S = `${W}/state`, OUT = `${W}/out`;

type Meta = {
  v: 1;
  region: string;
  houses: { id: number; name: string }[];
  housesAt: number;
  published: number;        // time of the last Data.lua
  dirty: boolean;           // history changed but Data.lua isn't out yet
  handedOff: boolean;       // Supabase's own snapshot job has been told to stop
  tsm: Record<string, any>;
  mirror: Record<string, string>;
  community?: { etag: string; sha256: string };
};

const nowS = () => Math.floor(Date.now() / 1000);
const log = (m: string) => console.log(m);
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const err = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);
const gh = (...a: string[]) => execFileSync("gh", a, { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "pipe"] });
const arrBuf = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const get = (url: string, headers: Record<string, string> = {}) => fetch(url, { headers, signal: AbortSignal.timeout(180_000) });

// ---------------------------------------------------------------- releases
type Asset = { id: number; name: string; state: string };
function assets(tag: string): Asset[] {
  // only a real "no such release" may create one: any other error must stop the run
  let id: string;
  try { id = gh("api", `repos/${REPO}/releases/tags/${tag}`, "--jq", ".id").trim(); } catch (e: any) {
    if (!/HTTP 404/.test(String(e?.stderr ?? e))) throw e;
    gh("release", "create", tag, "-R", REPO, "--latest=false", "--title", tag, "--notes",
      tag === "live" ? "Files downloaded by every ForeverLedger updater. Replaced automatically." : "Auction price history. Replaced automatically.");
    return [];
  }
  return gh("api", "--paginate", `repos/${REPO}/releases/${id}/assets?per_page=100`, "--jq", ".[] | {id,name,state}")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
function put(tag: string, ...files: string[]) {
  for (let i = 1; ; i++) {
    try { gh("release", "upload", tag, "-R", REPO, "--clobber", ...files); return; } catch (e: any) {
      if (i >= 4) throw new Error(`upload to ${tag} failed: ${String(e?.stderr ?? e).slice(0, 300)}`);
      execFileSync("sleep", [String(i * 5)]);
    }
  }
}
function publishFile(name: string, bytes: Uint8Array | string) {
  writeFileSync(`${OUT}/${name}`, bytes);
  put("live", `${OUT}/${name}`);
}

// ---------------------------------------------------------------- history
function readState(): { meta: Meta; houses: Map<number, House> } | null {
  const names = assets("history").filter((a) => a.state === "uploaded" && /^state-\d+\.tar\.gz$/.test(a.name)).map((a) => a.name).sort().reverse();
  if (!names.length) return null;
  gh("release", "download", "history", "-R", REPO, "-p", names[0], "-D", W, "--clobber");
  execFileSync("tar", ["-xzf", `${W}/${names[0]}`, "-C", S]);
  const meta: Meta = JSON.parse(readFileSync(`${S}/meta.json`, "utf8"));
  const houses = new Map<number, House>();
  for (const { id } of meta.houses) {
    const f = `${S}/house_${id}.json`;
    if (existsSync(f)) houses.set(id, houseFromJson(JSON.parse(readFileSync(f, "utf8")), id, lstFromBin(arrBuf(readFileSync(`${S}/house_${id}.bin`)))));
  }
  log(`History ${names[0]}: ${houses.size} houses`);
  return { meta, houses };
}
function writeState(meta: Meta, houses: Map<number, House>, changed: Iterable<number>) {
  for (const id of changed) {
    const h = houses.get(id)!;
    writeFileSync(`${S}/house_${id}.json`, statsJson(h, `house_${id}.bin`));
    writeFileSync(`${S}/house_${id}.bin`, lstToBin(h.prev));
  }
  writeFileSync(`${S}/meta.json`, JSON.stringify(meta));
  const name = `state-${nowS()}.tar.gz`;
  execFileSync("tar", ["-czf", `${W}/${name}`, "-C", S, "."]);
  put("history", `${W}/${name}`);
  // the new file is safely up: drop all but the newest few
  const old = assets("history").filter((a) => /^state-\d+\.tar\.gz$/.test(a.name)).sort((a, b) => (a.name < b.name ? 1 : -1)).slice(KEEP);
  for (const a of old) { try { gh("api", "-X", "DELETE", `repos/${REPO}/releases/assets/${a.id}`); } catch { /* next run */ } }
}

// ---------------------------------------------------------------- Supabase (small requests only)
let oidcAuth: Record<string, string> | null = null;
async function auth() {
  if (oidcAuth) return oidcAuth;
  const u = process.env.ACTIONS_ID_TOKEN_REQUEST_URL, t = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!u || !t) throw new Error("not running in GitHub Actions");
  const r = await get(`${u}&audience=foreverledger`, { authorization: `bearer ${t}` });
  if (!r.ok) throw new Error(`GitHub identity token HTTP ${r.status}`);
  oidcAuth = { authorization: `Bearer ${(await r.json()).value}` };
  return oidcAuth;
}
class Blocked extends Error {}
async function supa(path: string, method = "GET", body?: Uint8Array): Promise<Response> {
  const r = await fetch(API + path, { method, body: body as any, headers: await auth(), signal: AbortSignal.timeout(180_000) });
  if (r.status === 402) throw new Blocked("Supabase is still blocked (free egress limit)");
  if (!r.ok) throw new Error(`Supabase ${path} HTTP ${r.status}`);
  return r;
}

// first run only: copy the history over from Supabase. All houses or nothing.
async function importState(): Promise<{ meta: Meta; houses: Map<number, House> }> {
  const idx = await (await supa("/cloud/snap")).json();
  const file = async (p: string) => Buffer.from(await (await supa(`/cloud/snap?path=${encodeURIComponent(p)}`)).arrayBuffer());
  const houses = new Map<number, House>();
  for (const hh of idx.houses as { id: number; name: string }[]) {
    if (!idx.times?.[hh.id]) continue;
    const o = JSON.parse((await file(`snap/house_${hh.id}.json`)).toString("utf8"));
    if (!o.bin) throw new Error(`house ${hh.id} has no listings file`);
    houses.set(hh.id, houseFromJson(o, hh.id, lstFromBin(arrBuf(await file(o.bin)))));
  }
  if (!houses.size) throw new Error("nothing to import");
  log(`Imported ${houses.size} houses from Supabase`);
  return {
    houses,
    meta: { v: 1, region: idx.region ?? "us", houses: idx.houses, housesAt: 0, published: 0, dirty: true, handedOff: false, tsm: {}, mirror: {} },
  };
}

async function blizzardToken(): Promise<string> {
  const id = process.env.BNET_CLIENT_ID, sec = process.env.BNET_SECRET;
  let tok: string;
  if (id && sec) {
    const r = await fetch("https://oauth.battle.net/token", {
      method: "POST", body: "grant_type=client_credentials",
      headers: { authorization: "Basic " + Buffer.from(`${id}:${sec}`).toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    });
    if (!r.ok) throw new Error(`Blizzard login HTTP ${r.status}`);
    tok = (await r.json()).access_token;
  } else tok = (await (await supa("/cloud/token")).json()).token;
  if (!tok) throw new Error("no Blizzard token");
  if (process.env.GITHUB_ACTIONS) console.log(`::add-mask::${tok}`);
  return tok;
}

// ---------------------------------------------------------------- steps
async function snapshots(meta: Meta, houses: Map<number, House>, refs: Refs | null): Promise<Set<number>> {
  const token = await blizzardToken();
  const api = async (path: string, since = 0) => {
    const h: Record<string, string> = { authorization: "Bearer " + token, "user-agent": "ForeverLedgerCloud/3.0" };
    if (since > 0) h["if-modified-since"] = new Date(since * 1000).toUTCString();
    const r = await get(`https://${meta.region}.api.blizzard.com${path}?namespace=dynamic-forever-${meta.region}&locale=en_US`, h);
    const lm = Math.floor(new Date(r.headers.get("last-modified") ?? 0).getTime() / 1000);
    if (r.status !== 200) { await r.body?.cancel(); return { code: r.status, body: null as any, lm }; }
    return { code: 200, body: await r.json() as any, lm };
  };
  if (nowS() - meta.housesAt > 86400) {
    let r = await api(`/data/wow/ruleset/${RULESET}/auctions/`);
    if (r.code !== 200) r = await api(`/data/wow/ruleset/${RULESET}/auctions`);
    if (r.code === 200 && r.body?.auctions?.length) {
      meta.houses = r.body.auctions.map((a: any) => ({ id: Number(a.id), name: String(a.name ?? "") }));
      meta.housesAt = nowS();
    } else log(`House list: HTTP ${r.code}`);
  }
  const changed = new Set<number>();
  for (const hh of meta.houses) {
    try {
      const since = houses.get(hh.id)?.time ?? 0;
      const r = await api(`/data/wow/ruleset/${RULESET}/auctions/${hh.id}`, since);
      if (r.code === 304) continue;
      if (r.code !== 200) { log(`House ${hh.id} (${hh.name}): HTTP ${r.code}`); continue; }
      const snap = r.lm || nowS();
      if (since > 0 && snap <= since) continue;
      let comm: unknown = null;
      if (r.body?.commodities != null) {
        const c = await api(`/data/wow/ruleset/${RULESET}/auctions/${hh.id}/commodities`);
        if (c.code === 200) comm = c.body?.commodities ?? c.body?.auctions ?? null;
      }
      const h = houses.get(hh.id) ?? load(null, hh.id);
      const msg = processSnap(h, r.body?.auctions, comm, snap, hh.name, refs);
      houses.set(hh.id, h);
      changed.add(hh.id);
      log(`House ${hh.id} (${hh.name}): ${msg}`);
    } catch (e) { log(`House ${hh.id} failed: ${err(e)}`); }
  }
  return changed;
}

// TSM's free public region file. Asked hourly; without conditional support, fetched every 20h at most.
async function tsmRefresh(meta: Meta): Promise<boolean> {
  const m = meta.tsm, now = Date.now();
  if (m.checkedAt && now - m.checkedAt < 50 * 60_000) return false;
  if (!(m.etag || m.lastModified) && m.fetchedAt && now - m.fetchedAt < 20 * 3600_000) return false;
  const h: Record<string, string> = { "user-agent": "ForeverLedger (WoW Forever addon)" };
  if (m.etag) h["if-none-match"] = m.etag;
  if (m.lastModified) h["if-modified-since"] = m.lastModified;
  const r = await get("https://public-data.tradeskillmaster.com/forever/us/region/items.csv", h);
  if (r.status === 304) { m.checkedAt = now; return true; }
  if (!r.ok) throw new Error(`TSM HTTP ${r.status}`);
  const t = tsmLua(await r.text());
  const gz = gzipSync(t.lua, { level: 9 });
  const pub = { t: t.time, items: t.items, size: gz.length, sha256: sha(gz) };
  if (pub.sha256 !== m.sha256) {
    publishFile("TSM.lua.gz", gz);
    publishFile("tsm.json", JSON.stringify(pub));
    log(`Published TSM region data (${t.items} items)`);
  }
  writeFileSync(`${S}/TSM.lua`, t.lua);
  meta.tsm = { ...pub, etag: r.headers.get("etag") ?? undefined, lastModified: r.headers.get("last-modified") ?? undefined, fetchedAt: now, checkedAt: now };
  return true;
}

// Everyone's anonymous loot and dungeon data. Supabase collects and combines it (rebuilt at most every
// 6 hours); it's fetched from there once per change, and every updater downloads this copy instead.
async function community(meta: Meta): Promise<boolean> {
  const have = meta.community?.etag;
  const r = await get(`${API}/community`, have ? { "if-none-match": have } : {});
  if (r.status === 402) throw new Blocked("Supabase is still blocked (free egress limit)");
  if (r.status === 304) return false;
  if (!r.ok) throw new Error(`community HTTP ${r.status}`);
  const lua = await r.text();
  if (!lua.includes("FOREVERLEDGER_COMMUNITY = {") || !lua.endsWith("}\n")) throw new Error("community data came out incomplete");
  const gz = gzipSync(lua, { level: 9 });
  const pub = { t: nowS(), size: gz.length, sha256: sha(gz) };
  publishFile("Community.lua.gz", gz);
  publishFile("community.json", JSON.stringify(pub));
  meta.community = { etag: r.headers.get("etag") ?? "", sha256: pub.sha256 };
  log(`Published community data (${Math.round(gz.length / 1024)} KB)`);
  return true;
}

// new addon / updater / installer versions: the publisher PC uploads them to Supabase, and this copies
// each one here once, so everyone's downloads come from GitHub
async function mirror(meta: Meta): Promise<boolean> {
  let any = false;
  for (const kind of ["addon", "updater"] as const) {
    const r = await get(`${ORIGIN}/${kind}.json`);
    if (r.status === 402) throw new Blocked("Supabase is still blocked (free egress limit)");
    if (!r.ok) { log(`${kind}.json HTTP ${r.status}`); continue; }
    const text = await r.text(), j = JSON.parse(text);
    if (meta.mirror[kind] === j.sha256) continue;
    const file = kind === "addon" ? String(j.file) : "updater.zip";
    if (!/^[\w.-]+\.zip$/.test(file)) throw new Error("bad file name");
    const z = await get(`${ORIGIN}/${file}`);
    if (!z.ok) throw new Error(`${file} HTTP ${z.status}`);
    const b = Buffer.from(await z.arrayBuffer());
    if (sha(b) !== j.sha256) throw new Error(`${file} checksum mismatch (mid-upload?) - will retry`);
    publishFile(file, b);
    publishFile(`${kind}.json`, text);
    meta.mirror[kind] = j.sha256;
    any = true;
    log(`Copied ${file}`);
  }
  // the friends' installer: rebuilt whenever it or the updater scripts change, so a new install always
  // starts with the current updater
  const same = meta.mirror.setupUpdater === meta.mirror.updater;
  const s = await get(`${ORIGIN}/ForeverLedger-Setup.zip`, meta.mirror.setup && same ? { "if-none-match": meta.mirror.setup } : {});
  if (s.status === 200) {
    const u = await get(`${ORIGIN}/updater.zip`);
    if (!u.ok) throw new Error(`updater.zip HTTP ${u.status}`);
    const ub = Buffer.from(await u.arrayBuffer());
    if (sha(ub) !== meta.mirror.updater) throw new Error("updater.zip changed while copying - will retry");
    writeFileSync(`${W}/setup.zip`, Buffer.from(await s.arrayBuffer()));
    writeFileSync(`${W}/updater.zip`, ub);
    log(execFileSync("python3", ["-I", "setupzip.py", `${W}/setup.zip`, `${W}/updater.zip`, `${OUT}/ForeverLedger-Setup.zip`], { encoding: "utf8" }).trim());
    put("live", `${OUT}/ForeverLedger-Setup.zip`);
    meta.mirror.setup = s.headers.get("etag") ?? "";
    meta.mirror.setupUpdater = meta.mirror.updater;
    any = true;
    log("Copied ForeverLedger-Setup.zip");
  } else await s.body?.cancel();
  return any;
}

async function main() {
  rmSync(W, { recursive: true, force: true });
  mkdirSync(S, { recursive: true }); mkdirSync(OUT, { recursive: true });
  let st = readState(), save = false;
  if (!st) {
    try { st = await importState(); } catch (e) {
      if (e instanceof Blocked) { log(`${e.message}: the price history can't be copied over yet. Trying again next run.`); return; }
      throw e;
    }
    writeState(st.meta, st.houses, st.houses.keys());   // untouched copy of what Supabase had
    const first = assets("history").find((a) => a.name.startsWith("state-"))!.name;
    execFileSync("cp", [`${W}/${first}`, `${W}/original-from-supabase.tar.gz`]);
    put("history", `${W}/original-from-supabase.tar.gz`);
  }
  assets("live");
  const { meta, houses } = st;

  let failed = false;
  const step = async (name: string, f: () => Promise<boolean>) => {
    try { if (await f()) save = true; } catch (e) {
      log(`${name}: ${err(e)}`);
      if (!(e instanceof Blocked)) failed = true;
    }
  };
  await step("TSM data", () => tsmRefresh(meta));

  const frags = (): Frag[] => meta.houses.flatMap((h) => (houses.has(h.id) ? [fragOf(houses.get(h.id)!)] : []));
  const tsm = existsSync(`${S}/TSM.lua`) ? readFileSync(`${S}/TSM.lua`, "utf8") : "";
  const refs: Refs = new Map(refsOf(frags(), tsm).map(([id, m, hi]) => [id, [m, hi]]));
  let changed = new Set<number>();
  await step("Snapshots", async () => {
    changed = await snapshots(meta, houses, refs);
    if (changed.size) meta.dirty = true;
    return changed.size > 0;
  });
  if (changed.size) { writeState(meta, houses, changed); save = false; }   // history first, then publish

  if (meta.dirty) {
    const gz = gzipSync(buildLua(frags(), meta.region, nowS()), { level: 9 });
    const ah = { t: nowS(), size: gz.length, sha256: sha(gz), src: "github" };
    if (gunzipSync(gz).length < 1000) throw new Error("Data.lua came out empty");
    publishFile("Data.lua.gz", gz);
    publishFile("ah.json", JSON.stringify(ah));
    meta.published = ah.t; meta.dirty = false; save = true;
    log(`Published Data.lua (${Math.round(gz.length / 1024)} KB)`);
  } else log("No new snapshots.");

  await step("Community data", () => community(meta));
  await step("Addon files", () => mirror(meta));
  // the first snapshots are out and friends' files are here: Supabase's own snapshot job can stop
  if (!meta.handedOff && changed.size && meta.mirror.updater) {
    await step("Hand-off", async () => { await supa("/cloud/handoff", "POST"); meta.handedOff = true; log("Supabase's snapshot job is switched off."); return true; });
  }
  if (save) writeState(meta, houses, []);
  if (failed) process.exitCode = 1;
}
await main();
