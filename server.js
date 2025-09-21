// server.js — Express app that serves /feed.tsv using Shopify Admin GraphQL
import express from "express";
import fetch from "node-fetch";
import crypto from "crypto";

const app = express();
const PORT = process.env.PORT || 3000;

/* ====== ENV (set these in Render → Environment) ====== */
const SHOPIFY_SHOP         = process.env.SHOPIFY_SHOP;              // e.g. murphyclothingco3.myshopify.com
const SHOPIFY_ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;      // Admin API access token (custom app)
const SITE_DOMAIN          = process.env.SITE_DOMAIN || "murphyclothingco.com";
const FEED_CURRENCY        = process.env.FEED_CURRENCY || "USD";
const DEFAULT_BRAND        = process.env.DEFAULT_BRAND || "Murphy Clothing Co";
const DEFAULT_GPC          = process.env.DEFAULT_GPC || "Apparel & Accessories > Clothing > Shirts & Tops > T-Shirts";
const DEFAULT_GENDER       = process.env.DEFAULT_GENDER || "unisex";
const DEFAULT_AGE_GROUP    = process.env.DEFAULT_AGE_GROUP || "adult";
const DEFAULT_CONDITION    = process.env.DEFAULT_CONDITION || "new";
const IDENTIFIER_EXISTS    = process.env.IDENTIFIER_EXISTS || "no"; // POD: 'no'
const MPN_PREFIX           = process.env.MPN_PREFIX || "SKU-";

// Optional: {"halloween":"halloween","christmas":"christmas","pizza":"pizza"}
let CUSTOM_LABEL_RULES = {};
try { CUSTOM_LABEL_RULES = JSON.parse(process.env.CUSTOM_LABEL_RULES || "{}"); } catch { CUSTOM_LABEL_RULES = {}; }

/* ====== helpers ====== */
const ALLOWED_SIZES = ["XS","S","M","L","XL","2XL","3XL","4XL","5XL"];
const money     = (p, cur=FEED_CURRENCY) => `${Number(p || 0).toFixed(2)} ${cur}`;
const stripHtml = (html="") => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const slug      = (s="") => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const hash8     = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0,8).toUpperCase();

function parseColorSize(variant, productTitle) {
  let color = "", size = "";
  (variant.selectedOptions || []).forEach(o => {
    const n = (o.name || "").toLowerCase();
    if (n.includes("color")) color = o.value || color;
    if (n.includes("size"))  size  = (o.value || "").toUpperCase();
  });
  if (!ALLOWED_SIZES.includes(size)) {
    const t  = ((variant.title || productTitle || "") + "").replace(/\s+/g," ").trim();
    const m  = t.match(/\b(XS|S|M|L|XL|2XL|3XL|4XL|5XL)\b\s*$/i);
    const sz = m ? m[1].toUpperCase() : "";
    if (ALLOWED_SIZES.includes(sz)) size = size || sz;
    if (!color && size) {
      const parts = t.split(/\s*[•/\-|]\s*/);
      if (parts.length >= 2) color = parts[parts.length-2].trim();
    }
  }
  return { color, size };
}

function productTagsToCustomLabel(tags=[]) {
  const lower = tags.map(t => (t||"").toLowerCase());
  for (const t of lower) if (CUSTOM_LABEL_RULES[t]) return CUSTOM_LABEL_RULES[t];
  return "";
}

/* ====== Shopify GraphQL ====== */
const PRODUCTS_QUERY = `
  query Products($cursor: String) {
    products(first: 100, after: $cursor, sortKey: ID) {
      edges {
        cursor
        node {
          id
          handle
          title
          descriptionHtml
          vendor
          tags
          images(first: 1) { edges { node { url } } }
          variants(first: 100) {
            edges {
              node {
                id
                title
                sku
                price
                compareAtPrice
                barcode
                availableForSale
                image { url }
                selectedOptions { name value }
              }
            }
          }
        }
      }
      pageInfo { hasNextPage }
    }
  }
`;

async function shopifyGraphQL(query, variables={}) {
  const url = `https://${SHOPIFY_SHOP}/admin/api/2024-07/graphql.json`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "X-Shopify-Access-Token": SHOPIFY_ACCESS_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify GraphQL error: ${res.status} ${await res.text()}`);
  return res.json();
}

async function fetchAllProducts() {
  if (!SHOPIFY_SHOP || !SHOPIFY_ACCESS_TOKEN) {
    throw new Error("Missing SHOPIFY_SHOP or SHOPIFY_ACCESS_TOKEN");
  }
  const edges = [];
  let cursor;
  while (true) {
    const json = await shopifyGraphQL(PRODUCTS_QUERY, { cursor });
    const chunk = json?.data?.products?.edges || [];
    edges.push(...chunk);
    if (!json?.data?.products?.pageInfo?.hasNextPage) break;
    cursor = chunk[chunk.length - 1]?.cursor;
  }
  return edges;
}

/* ====== Feed builder (short item_group_id & id) ====== */
async function buildFeedRows(allEdges) {
  const rows = [];

  for (const pEdge of allEdges) {
    const p             = pEdge.node;
    const handle        = p.handle;
    const productId     = (p.id || "").split("/").pop();            // short numeric for item_group_id
    const title         = p.title || "";
    const desc          = stripHtml(p.descriptionHtml);
    const defaultImage  = p.images?.edges?.[0]?.node?.url || "";
    const tags          = p.tags || [];
    const brand         = p.vendor || DEFAULT_BRAND;
    const item_group_id = productId || handle || slug(title).slice(0,50);  // ✅ short & stable

    for (const vEdge of (p.variants?.edges || [])) {
      const v           = vEdge.node;
      const variantId   = (v.id || "").split("/").pop();            // numeric id for row.id
      const { color, size } = parseColorSize(v, title);

      const variantTitle  = (v.title || "").trim();
      const composedTitle =
        variantTitle && !/default/i.test(variantTitle)
          ? `${title} – ${variantTitle}`.slice(0,150)
          : title.slice(0,150);

      const image_link = v.image?.url || defaultImage || "";
      const link       = `https://${SITE_DOMAIN}/products/${handle}${variantId ? `?variant=${variantId}` : ""}`;

      // price/sale_price
      const pr = Number(v.price || 0);
      const cap = Number(v.compareAtPrice || 0);
      let price = money(pr);
      let sale_price = "";
      if (cap > pr) { sale_price = price; price = money(cap); }

      const availability = v.availableForSale ? "in stock" : "out of stock";

      // identifier + mpn (POD-friendly)
      let mpn = (v.sku || "").trim();
      if (!mpn) mpn = MPN_PREFIX + hash8(`${variantId}|${handle}`);

      const custom_label_0 = productTagsToCustomLabel(tags);

      rows.push({
        id: variantId || `${item_group_id}-${mpn}`,                 // ✅ clean numeric id if available
        item_group_id,                                              // ✅ short numeric product id
        title: composedTitle,
        description: desc,
        link,
        image_link,
        availability,
        price,
        sale_price,
        brand,
        condition: DEFAULT_CONDITION,
        google_product_category: DEFAULT_GPC,
        identifier_exists: IDENTIFIER_EXISTS,
        mpn,
        color,
        size,
        age_group: DEFAULT_AGE_GROUP,
        gender: DEFAULT_GENDER,
        custom_label_0
      });
    }
  }
  return rows;
}

function rowsToTSV(rows) {
  const cols = [
    "id","item_group_id","title","description","link","image_link","availability",
    "price","sale_price","brand","condition","google_product_category","identifier_exists",
    "mpn","color","size","age_group","gender","custom_label_0"
  ];
  return [
    cols.join("\t"),
    ...rows.map(r => cols.map(c => String(r[c] ?? "").replace(/\t/g," ").replace(/\r?\n/g," ")).join("\t"))
  ].join("\n");
}

/* ====== routes ====== */
app.get("/health", (_req, res) => res.type("text/plain").send("ok"));

app.get("/env-debug", (_req, res) => {
  const keys = ["SHOPIFY_SHOP","SHOPIFY_ACCESS_TOKEN","SITE_DOMAIN"];
  const missing = keys.filter(k => !process.env[k] || !String(process.env[k]).trim());
  res.status(missing.length ? 500 : 200).json({ ok: missing.length===0, missing, present: keys.filter(k => !missing.includes(k)) });
});

app.get("/feed.tsv", async (_req, res) => {
  try {
    const edges = await fetchAllProducts();
    const rows  = await buildFeedRows(edges);
    const body  = rowsToTSV(rows);
    res.setHeader("Content-Type", "text/tab-separated-values; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="merchant-feed.tsv"`);
    res.status(200).send(body);
  } catch (err) {
    console.error(err);
    res.status(500).type("text/plain").send(`Error: ${err.message || err}`);
  }
});

app.get("/", (_req, res) =>
  res.type("text/plain").send("Murphy Clothing Co — Google Merchant Feed\nUse /feed.tsv")
);

app.listen(PORT, () => console.log(`Listening on :${PORT}`));
