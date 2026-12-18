const crypto = require("crypto");
const db = require("./db");
const { cleanText } = require("./pii");

const HYGIENE_CATS = { supply: true, pant: true };

function parseImages(row, catalog) {
  const out = [];
  function push(url) {
    const value = String(url || "").trim();
    if (value && out.indexOf(value) < 0) out.push(value);
  }
  const raw = row && row.images;
  if (Array.isArray(raw)) raw.forEach(push);
  else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) parsed.forEach(push);
      else push(raw);
    } catch (_e) {
      String(raw).split(/[\n,]/).forEach(push);
    }
  }
  push(row && (row.image_url || row.thumbnail_url));
  push(catalog && (catalog.thumbnail || catalog.image_url));
  return out;
}

function parseImageInput(body) {
  if (!body) return [];
  if (Array.isArray(body.images)) return body.images.map((v) => String(v || "").trim()).filter(Boolean);
  if (typeof body.images === "string" && body.images.trim()) {
    try {
      const parsed = JSON.parse(body.images);
      if (Array.isArray(parsed)) return parsed.map((v) => String(v || "").trim()).filter(Boolean);
    } catch (_e) {}
    return body.images.split(/[\n,]/).map((v) => v.trim()).filter(Boolean);
  }
  return [];
}

function overlay(catalog, row) {
  if (!row) {
    const images = parseImages(null, catalog);
    return Object.assign({}, catalog, { images, thumbnail: (images[0] || catalog.thumbnail || "") });
  }
  const images = parseImages(row, catalog);
  return Object.assign({}, catalog, {
    name: row.name || catalog.name,
    price: Number(row.price) || catalog.price,
    salePrice: row.sale_price == null ? catalog.salePrice : Number(row.sale_price),
    stock: Number(row.stock),
    thumbnail: images[0] || row.thumbnail_url || row.image_url || catalog.thumbnail || "",
    image_url: images[0] || row.image_url || row.thumbnail_url || "",
    images,
    desc: row.description || catalog.desc,
    isHygiene: Number(row.is_hygiene_product) === 1 || Boolean(HYGIENE_CATS[catalog.category]),
    isActive: Number(row.is_active) !== 0
  });
}

// 관리자가 새로 등록해 data.js 목록에 없는 상품의 기본 모양 (분류에서 그룹·구매/대여 방식을 가져온다)
function baseFromRow(catalog, row) {
  const meta = (catalog.CATEGORIES || []).find((c) => c.id === row.category) || {};
  const mode = meta.mode === "rent" ? "rent" : "buy";
  return {
    id: row.id,
    name: row.name,
    category: row.category || "",
    group: meta.group || "uninsured",
    mode,
    period: mode === "rent" ? "월" : undefined,
    price: Number(row.price) || 0,
    desc: row.description || "",
    badges: [],
    specs: {},
    custom: true
  };
}

// 판매 중인 상품: data.js 상품에 관리자 값을 덮고, 관리자가 새로 등록한 상품도 함께
async function all(catalog) {
  return (await allForAdmin(catalog)).filter((p) => p.isActive !== false);
}

// 관리자 목록: 판매중지 상품까지, 카탈로그에 없는 직접 등록 상품도 함께
async function allForAdmin(catalog) {
  const rows = await db.listProducts();
  const byId = {};
  rows.forEach((row) => { byId[row.id] = row; });
  const list = (catalog.PRODUCTS || []).map((p) => overlay(p, byId[p.id]));
  const known = {};
  list.forEach((p) => { known[p.id] = true; });
  rows.slice().reverse().forEach((row) => {
    if (known[row.id]) return;
    list.push(overlay(baseFromRow(catalog, row), row));
  });
  return list;
}

async function one(catalog, id) {
  const base = catalog.productById(id);
  const row = await db.findProduct(id);
  if (!base) return row ? overlay(baseFromRow(catalog, row), row) : null;
  return overlay(base, row);
}

async function seed(catalog) {
  const existing = await db.listProducts();
  if (existing.length) return;
  for (const p of catalog.PRODUCTS || []) {
    await db.upsertProduct({
      id: p.id,
      name: p.name,
      price: p.price,
      salePrice: null,
      stock: 30,
      category: p.category,
      thumbnail: "",
      description: p.desc || "",
      isHygiene: Boolean(HYGIENE_CATS[p.category]),
      isActive: true
    });
  }
}

async function save(body) {
  const id = String(body.id || "p_" + crypto.randomUUID());
  const name = cleanText(body.name || "", 120);
  if (!name) {
    const err = new Error("상품명을 입력해 주세요.");
    err.status = 400;
    throw err;
  }
  const price = Math.round(Number(body.price));
  if (!Number.isFinite(price) || price <= 0) {
    const err = new Error("가격은 1원 이상의 숫자여야 합니다.");
    err.status = 400;
    throw err;
  }
  const rawSale = body.sale_price == null || body.sale_price === "" ? null : Math.round(Number(body.sale_price));
  if (rawSale !== null && (!Number.isFinite(rawSale) || rawSale <= 0 || rawSale > price)) {
    const err = new Error("할인가는 1원 이상이며 정가 이하여야 합니다.");
    err.status = 400;
    throw err;
  }
  const stock = Math.max(0, Math.round(Number(body.stock) || 0));
  const images = parseImageInput(body);
  const thumbnail = String(body.thumbnail_url || body.image_url || images[0] || "").trim();
  if (thumbnail && images.indexOf(thumbnail) < 0) images.unshift(thumbnail);
  return db.upsertProduct({
    id,
    name,
    price,
    salePrice: rawSale,
    stock,
    category: cleanText(body.category || "", 60),
    thumbnail,
    images,
    description: cleanText(body.description || "", 4000),
    isHygiene: Boolean(body.is_hygiene_product),
    isActive: body.is_active !== false && body.is_active !== 0 && body.is_active !== "0"
  });
}

function compactText(value) {
  return String(value || "").replace(/\s+/g, "").toLowerCase();
}

async function search(catalog, q) {
  const cleanKeyword = String(q || "").replace(/\s+/g, "");
  if (!cleanKeyword) return all(catalog);
  const needle = cleanKeyword.toLowerCase();
  const dbHits = await db.searchProducts(cleanKeyword);
  const hitIds = {};
  dbHits.forEach((row) => { hitIds[row.id] = row; });
  const catName = {};
  (catalog.CATEGORIES || []).forEach((c) => { catName[c.id] = c.name; });
  const list = await all(catalog);
  const matched = list.filter((p) => {
    if (hitIds[p.id]) return true;
    const hay = compactText([p.name, p.desc, p.description, p.category, catName[p.category] || ""].join(""));
    return hay.indexOf(needle) >= 0;
  });
  return matched;
}

module.exports = { all, one, seed, save, overlay, search, parseImages, allForAdmin };
