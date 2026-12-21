import { readFileSync } from "node:fs";
import { parseWorkbook } from "../src/modules/imports/xlsx/workbook-reader.js";
import { SHEET_PLANS, planForSheet } from "../src/modules/imports/sheet-plan.js";
const wb = parseWorkbook(readFileSync(process.argv[2]!));
for (const plan of SHEET_PLANS) {
  if (plan.target === "derived") continue;
  const sheet = wb.sheets.find((s) => planForSheet(s.name)?.key === plan.key);
  if (!sheet) continue;
  const rows = sheet.rows;
  let firstBlank = -1;
  for (let i = plan.headerRow; i < rows.length; i++) {
    const cells = rows[i] ?? [];
    if (cells.every((c) => c === null || String(c).trim() === "")) { firstBlank = i; break; }
  }
  const trailing: string[] = [];
  if (firstBlank >= 0) {
    for (let i = firstBlank; i < rows.length; i++) {
      const cells = rows[i] ?? [];
      const vals = cells.filter((c) => c !== null && String(c).trim() !== "").map((c) => String(c).slice(0, 30));
      if (vals.length) trailing.push(`r${i + 1}[${vals.length}]: ${vals.slice(0, 4).join(" | ")}`);
    }
  }
  console.log(`${sheet.name}: header r${plan.headerRow}, firstBlank r${firstBlank + 1}, totalRows ${rows.length}, trailing populated ${trailing.length}`);
  for (const t of trailing.slice(0, 6)) console.log("   ", t);
}
