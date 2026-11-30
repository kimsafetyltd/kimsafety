/**
 * Bulk product import from public/KIMSAFETY_products.xlsx (379 rows).
 *
 * For each spreadsheet row:
 *  - If a seed product with the same normalized name exists → writes a
 *    `static:true` override row (price, category, description). Everything
 *    else (images, specs, stock, features) is preserved from the seed.
 *  - Otherwise → inserts a full custom product row (no image fields at all,
 *    per instructions). Stock defaults to 50 so items stay purchasable;
 *    "Request for price" rows get price 0 AND stock 0 (visible, not buyable).
 *
 * Pricing rule: Excel prices are used verbatim (lower bound when the cell
 * holds a range like "KSh 4,500 – 7,500"). Existing `oldPrice` values are
 * cleared on overrides so no stale discount badge survives a price change.
 *
 * Idempotent: re-running updates rows in place (matched by sku / by custom
 * product name). Existing admin edits to OTHER skus are never touched.
 *
 * Usage:
 *   npx tsx scripts/import-excel-products.ts          # dry run (no writes)
 *   npx tsx scripts/import-excel-products.ts --apply  # write to Neon
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";
import * as XLSX from "xlsx";
import { products } from "../src/lib/data/products";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function loadEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  const abs = path.join(root, file);
  if (!fs.existsSync(abs)) return out;
  for (const line of fs.readFileSync(abs, "utf8").split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const env = { ...process.env, ...loadEnv(".env"), ...loadEnv(".env.local") };
const rawUrl = env.DIRECT_URL ?? env.DATABASE_URL;
if (!rawUrl) {
  console.error("import-excel-products: DATABASE_URL is required");
  process.exit(1);
}
const url: string = rawUrl;

const APPLY = process.argv.includes("--apply");

// ---- Category mapping: spreadsheet slug -> site category ----
const CATEGORY_NAMES: Record<string, string> = {
  "medical-safety": "Medical Safety",
  "industrial-safety": "Industrial Safety",
  ppe: "PPE",
  "fire-safety": "Fire Safety",
  "road-safety": "Road Safety",
  "construction-safety": "Construction Safety",
  "electrical-safety": "Electrical Safety",
  "laboratory-equipment": "Laboratory Equipment",
  "cleaning-hygiene": "Cleaning & Hygiene",
  "emergency-response": "Emergency Response",
  "marine-safety": "Marine Safety",
  "security-equipment": "Security Equipment",
  "food-safety": "Food Safety",
  "signs-labels": "Signs & Labels",
  tools: "Tools",
};

const CATEGORY_MAP: Record<string, string> = {
  aprons: "food-safety",
  "breathalyzer-alcoblow": "security-equipment",
  "bump-caps": "industrial-safety",
  "combat-boots": "industrial-safety",
  "dust-coats": "industrial-safety",
  "ear-ppe": "ppe",
  "eye-protection": "industrial-safety",
  "fall-protection": "construction-safety",
  "fire-extinguishers": "fire-safety",
  "first-aid-kits": "emergency-response",
  gumboots: "industrial-safety",
  helmets: "industrial-safety",
  ladders: "tools",
  "medical-ppes": "medical-safety",
  "motorcycle-rider-safety": "road-safety",
  overalls: "industrial-safety",
  "rain-coats-suits": "industrial-safety",
  reflectors: "road-safety",
  respirators_masks: "ppe",
  "road-safety": "road-safety",
  "safety-crocs": "industrial-safety",
  "safety-gloves": "ppe",
  "safety-jackets": "industrial-safety",
  "safety-shoes": "industrial-safety",
  "safety-signs": "signs-labels",
  "safety-suits": "industrial-safety",
  "tool-belts": "tools",
};

/** Fine-grained overrides for heterogeneous source categories. */
function mapCategory(source: string, name: string): string {
  const s = source.trim();
  if (s === "more") {
    if (/mirror|light|beacon|warning/i.test(name)) return "road-safety";
    if (/wader/i.test(name)) return "marine-safety";
    return "industrial-safety";
  }
  if (s === "safety-gloves" && /insulat|electrical|voltage|kv/i.test(name)) return "electrical-safety";
  if (s === "safety-jackets" && /reflect/i.test(name)) return "road-safety";
  return CATEGORY_MAP[s] ?? "industrial-safety";
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "");
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Excel prices verbatim; lower bound for ranges; 0 for "Request for price". */
function parsePrice(raw: unknown): { price: number; priceOnRequest: boolean } {
  const s = String(raw ?? "").trim();
  if (/request for price/i.test(s)) return { price: 0, priceOnRequest: true };
  const nums = [...s.matchAll(/[\d,]+/g)]
    .map((m) => Number(m[0].replace(/,/g, "")))
    .filter((n) => Number.isFinite(n) && n >= 0);
  if (nums.length === 0) return { price: 0, priceOnRequest: true };
  return { price: Math.min(...nums), priceOnRequest: false };
}

async function main() {
  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    XLSX.readFile(path.join(root, "public", "KIMSAFETY_products.xlsx")).Sheets["Products"],
    { defval: "" }
  );
  const rows = rawRows.filter((r) => String(r["Product Name"] ?? "").trim().length > 0);
  console.log(`spreadsheet rows: ${rows.length}`);

  const seedByName = new Map<string, (typeof products)[number]>();
  for (const p of products) {
    const key = normalizeName(p.name);
    if (!seedByName.has(key)) seedByName.set(key, p);
  }

  const host = new URL(url).hostname;
  const ssl = !["localhost", "127.0.0.1", "::1"].includes(host) ? { rejectUnauthorized: false } : false;
  const client = new pg.Client({ connectionString: url, ssl });
  await client.connect();
  const existing = (await client.query("SELECT sku, data FROM admin_products")).rows as {
    sku: string;
    data: string;
  }[];
  const existingSkus = new Set(existing.map((r) => r.sku));
  const customByName = new Map<string, string>();
  for (const r of existing) {
    try {
      const d = JSON.parse(r.data) as { name?: string; static?: boolean };
      if (!d.static && d.name) customByName.set(normalizeName(d.name), r.sku);
    } catch {}
  }

  let skuSeq = 1;
  const nextSku = () => {
    while (existingSkus.has(`KS-EX-${String(skuSeq).padStart(4, "0")}`)) skuSeq += 1;
    const sku = `KS-EX-${String(skuSeq).padStart(4, "0")}`;
    skuSeq += 1;
    existingSkus.add(sku);
    return sku;
  };

  let updates = 0;
  let inserts = 0;
  let skipped = 0;
  const unmappedCats = new Set<string>();
  const pending: { sku: string; data: Record<string, unknown> }[] = [];
  const seenThisRun = new Map<string, string>();
  const matchedNames: string[] = [];

  for (const r of rows) {
    const name = String(r["Product Name"]).trim();
    const normKey = normalizeName(name);
    // Duplicate name inside the spreadsheet itself → reuse the first row's sku.
    const dupSku = seenThisRun.get(normKey);
    if (dupSku) {
      const prev = pending.find((p) => p.sku === dupSku);
      if (prev) {
        const { price, priceOnRequest } = parsePrice(r["Price"]);
        const description = String(r["Description"] ?? "").trim();
        if (price > 0 && (prev.data.price as number) === 0) {
          prev.data.price = price;
          prev.data.stock = 50;
        }
        if (description && String(prev.data.description ?? "").length < description.length) {
          prev.data.description = description;
        }
      }
      skipped += 1;
      continue;
    }
    const sourceCat = String(r["Category"] ?? "").trim();
    if (!(sourceCat in CATEGORY_MAP) && sourceCat !== "more") unmappedCats.add(sourceCat);
    const category = mapCategory(sourceCat, name);
    const { price, priceOnRequest } = parsePrice(r["Price"]);
    const description = String(r["Description"] ?? "").trim();

    const seed = seedByName.get(normalizeName(name));
    if (seed) {
      pending.push({
        sku: seed.sku,
        data: {
          sku: seed.sku,
          static: true,
          price,
          oldPrice: null,
          category,
          categoryName: CATEGORY_NAMES[category],
          description: description || seed.description,
        },
      });
      seenThisRun.set(normKey, seed.sku);
      matchedNames.push(`${name} -> ${seed.sku} (KSh ${price.toLocaleString()})`);
      updates += 1;
      continue;
    }
    const reuseSku = customByName.get(normalizeName(name));
    const sku = reuseSku ?? nextSku();
    pending.push({
      sku,
      data: {
        sku,
        slug: slugify(name),
        name,
        brand: "KimSafety",
        category,
        categoryName: CATEGORY_NAMES[category],
        price,
        oldPrice: null,
        stock: priceOnRequest ? 0 : 50,
        lowStockAt: 10,
        rating: 4.5,
        reviews: 0,
        sold: 0,
        tags: [category.replace(/-/g, "")],
        description,
        features: [],
        specs: [],
        bulk: [],
        downloads: [],
      },
    });
    if (reuseSku) {
      updates += 1;
    } else {
      inserts += 1;
    }
    seenThisRun.set(normKey, sku);
  }

  console.log(`matched existing products (override): ${updates}`);
  for (const m of matchedNames) console.log(`  match: ${m}`);
  console.log(`new products (insert): ${inserts}`);
  if (skipped > 0) console.log(`duplicate spreadsheet rows merged: ${skipped}`);
  console.log(`rows with price-on-request (price 0, stock 0): ${pending.filter((p) => (p.data.price as number) === 0).length}`);
  if (unmappedCats.size > 0) console.log(`UNMAPPED CATEGORIES (fell back to industrial-safety): ${[...unmappedCats].join(", ")}`);

  if (!APPLY) {
    console.log("dry run — no writes. Re-run with --apply to write to Neon.");
    await client.end();
    return;
  }
  const now = new Date().toISOString();
  for (const p of pending) {
    await client.query(
      "INSERT INTO admin_products (sku, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT (sku) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
      [p.sku, JSON.stringify(p.data), now]
    );
  }
  await client.end();
  console.log(`wrote ${pending.length} admin_products rows (${updates} overrides, ${inserts} new).`);
}

main().catch((err) => {
  console.error("import-excel-products failed:", (err as Error).message);
  process.exit(1);
});
