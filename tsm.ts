// TSM's public WoW: Forever region CSV -> the TSM.lua the addon reads.
function csvSplit(line: string): string[] {
  const out: string[] = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; } else cur += c;
  }
  out.push(cur);
  return out;
}
export function tsmLua(text: string): { lua: string; time: number; items: number } {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  const head = csvSplit(lines[0] ?? "").map((h) => h.trim());
  const cols = ["itemId", "marketValue", "historical", "avgSalePrice", "saleRate", "soldPerDay"].map((n) => head.indexOf(n));
  if (cols[0] < 0 || cols[5] < 0) throw new Error("TSM file format changed: " + head.join(","));
  const iU = head.indexOf("updatedAt"), parts: string[] = [];
  let upd = "";
  for (const l of lines.slice(1)) {
    const r = csvSplit(l), c = cols.map((i) => (i >= 0 ? (r[i] ?? "").trim() : ""));
    if (!/^\d+$/.test(c[0])) continue;
    if (!upd && iU >= 0) upd = (r[iU] ?? "").trim();
    parts.push(c.join(",") + ";");
  }
  if (parts.length < 100) throw new Error("TSM file is nearly empty");
  const time = Math.floor((upd ? new Date(upd).getTime() : Date.now()) / 1000);
  return {
    time, items: parts.length,
    lua: "-- Pricing data from TradeSkillMaster (tradeskillmaster.com), WoW: Forever US region. Written by the ForeverLedger updater; don't edit.\n" +
      `-- rows: itemId,marketValue,historical,avgSalePrice,saleRate,soldPerDay;\nFOREVERLEDGER_TSM = {\n  time = ${time},\n  items = ${parts.length},\n  data = [[` +
      parts.join("") + "]],\n}\n",
  };
}
