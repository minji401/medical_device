const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const vm = require("vm");
const express = require("express");

(function loadDotEnv() {
  if (process.env.NODE_ENV === "test") return;
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
})();

const db = require("./server/db");
const oauth = require("./server/oauth");
const security = require("./server/security");
const payments = require("./server/payments");
const guard = require("./server/guard");
const pii = require("./server/pii");
const { cleanText } = pii;
const passwords = require("./server/passwords");
const productStore = require("./server/products");
const orderUrls = require("./server/orders/urls");
const adminRoutes = require("./server/admin");
const { CARRIERS } = require("./server/shipping");

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const DEBUG = String(process.env.DEBUG || "False").toLowerCase() === "true" || process.env.DEBUG === "1";
const IS_PROD = process.env.NODE_ENV === "production";
const DEV_SESSION_SECRET = "hyundai-medical-dev-secret";

function validateRequiredSecrets(env) {
  const target = env || process.env;
  if (pii.isDevOrTest(target)) return;
  const sessionSecret = String(target.SESSION_SECRET || "").trim();
  if (!sessionSecret || sessionSecret === DEV_SESSION_SECRET) {
    throw new Error("운영 환경에는 SESSION_SECRET 환경변수가 필요합니다.");
  }
  const jwtSecret = String(target.JWT_SECRET || "").trim();
  if (!jwtSecret || jwtSecret === DEV_SESSION_SECRET) {
    throw new Error("운영 환경에는 JWT_SECRET 환경변수가 필요합니다.");
  }
  pii.key(target);
}

try {
  validateRequiredSecrets(process.env);
} catch (err) {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
}

const SECRET = process.env.SESSION_SECRET || (pii.isDevOrTest(process.env) ? DEV_SESSION_SECRET : "");
const JWT_SECRET = process.env.JWT_SECRET || SECRET;
const COOKIE = "hm_session";
const ADMIN_URL_PATH = String(process.env.ADMIN_URL_PATH || "hyundai-control-99").replace(/^\/+|\/+$/g, "") || "hyundai-control-99";
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const catalog = vm.runInNewContext(
  fs.readFileSync(path.join(ROOT, "js", "data.js"), "utf8") + "\n({ PRODUCTS, GROUPS, CATEGORIES, copay, productById, productGroup, isWelfare, basePrice, payPrice, productFrom })"
);
const SITE = (process.env.SITE_URL || "https://hyundaimedi.com").replace(/\/$/, "");


const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.get("/healthz", (_req, res) => res.status(200).send("ok"));
app.use(guard.hostAllow);
app.use((req, res, next) => {
  if (DEBUG || req.path === "/healthz") return next();
  const proto = String(req.get("x-forwarded-proto") || req.protocol || "").split(",")[0].trim();
  if (proto === "https") return next();
  const host = req.get("host") || "";
  if (host.startsWith("localhost") || host.startsWith("127.0.0.1")) return next();
  return res.redirect(301, "https://" + host + req.originalUrl);
});
app.use(guard.stagingAuth);
app.use(guard.helmetMw());
app.use(guard.corsMw);
app.use(guard.apiLimiter);
app.use(guard.securityHeaders);
app.use(express.json({ limit: "200kb" }));
app.use(guard.requireFetchHeader);

const pages = [
  "index", "shop", "product", "guide", "consult", "about",
  "login", "signup", "find-id", "find-password", "reset-password", "account", "mypage", "orders", "checkout", "payment-success", "payment-fail", "sitemap", "privacy", "terms", "returns"
];

const staticOpts = { dotfiles: "deny", index: false, fallthrough: true, maxAge: IS_PROD ? "7d" : 0 };
const uploadStaticOpts = { dotfiles: "deny", index: false, fallthrough: true, maxAge: IS_PROD ? "30d" : 0 };
app.use("/css", express.static(path.join(ROOT, "css"), staticOpts));
app.use("/js", express.static(path.join(ROOT, "js"), staticOpts));
// 상품 사진: 데이터베이스에 저장된 사진을 먼저 찾고, 없으면 예전처럼 서버 폴더에서 찾는다
app.get("/uploads/products/:name", asyncHandler(async (req, res, next) => {
  const name = String(req.params.name || "");
  if (!/^[\w-]+\.(jpg|png|webp)$/.test(name)) return next();
  const img = await db.findProductImage(name);
  if (!img) return next();
  res.set("Content-Type", img.mime);
  res.set("Cache-Control", IS_PROD ? "public, max-age=31536000, immutable" : "no-cache");
  res.send(img.buffer);
}));
app.use("/uploads", express.static(path.join(ROOT, "uploads"), uploadStaticOpts));

pages.forEach((name) => {
  const file = path.join(ROOT, name + ".html");
  const send = (_req, res) => res.sendFile(file);
  app.get("/" + name + ".html", send);
  app.get("/" + name, send);
});
app.get("/", (_req, res) => res.sendFile(path.join(ROOT, "index.html")));
app.get("/mypage/", (_req, res) => res.sendFile(path.join(ROOT, "mypage.html")));
app.get("/orders/", (_req, res) => res.sendFile(path.join(ROOT, "orders.html")));
app.get("/terms/", (_req, res) => res.sendFile(path.join(ROOT, "terms.html")));
app.get("/privacy/", (_req, res) => res.sendFile(path.join(ROOT, "privacy.html")));
app.get("/returns/", (_req, res) => res.sendFile(path.join(ROOT, "returns.html")));

function sendAdmin(req, res) {
  res.sendFile(path.join(ROOT, "admin.html"));
}
app.get("/" + ADMIN_URL_PATH, requireAdmin, sendAdmin);
app.get("/" + ADMIN_URL_PATH + ".html", requireAdmin, sendAdmin);
if (DEBUG) {
  app.get("/admin", requireAdmin, sendAdmin);
  app.get("/admin.html", requireAdmin, sendAdmin);
} else {
  app.get("/admin", (_req, res) => res.status(404).sendFile(path.join(ROOT, "404.html")));
  app.get("/admin.html", (_req, res) => res.status(404).sendFile(path.join(ROOT, "404.html")));
}

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function xmlUrl(loc, changefreq, priority) {
  return [
    "  <url>",
    "    <loc>" + xmlEscape(loc) + "</loc>",
    "    <changefreq>" + changefreq + "</changefreq>",
    "    <priority>" + priority + "</priority>",
    "  </url>"
  ].join("\n");
}

app.get("/robots.txt", (_req, res) => {
  res.type("text/plain").send(
    [
      "User-agent: *",
      "Allow: /",
      "Disallow: /admin/",
      "Disallow: /admin.html",
      "Disallow: /api/",
      "",
      "User-agent: Yeti",
      "Allow: /",
      "Disallow: /admin/",
      "Disallow: /admin.html",
      "Disallow: /api/",
      "",
      "Sitemap: https://hyundaimedi.com/sitemap.xml",
      "",
      // Daum 웹마스터도구 사이트 소유 확인 (지우면 Daum 등록이 풀릴 수 있음)
      "#DaumWebMasterTool:4d6305ef4f5d2395c6f05a36aa67ef4f911f717cb9ecf8efb1dfaf80e52840dc:51hRLgTJBLVdxbR1mhmmuw==",
      ""
    ].join("\n")
  );
});

app.get("/sitemap.xml", asyncHandler(async (_req, res) => {
  const urls = [
    xmlUrl(SITE + "/", "weekly", "1.0"),
    xmlUrl(SITE + "/shop.html", "weekly", "1.0"),
    xmlUrl(SITE + "/consult.html", "weekly", "1.0"),
    xmlUrl(SITE + "/about.html", "weekly", "1.0"),
    xmlUrl(SITE + "/guide.html", "weekly", "1.0"),
    xmlUrl(SITE + "/privacy.html", "weekly", "1.0"),
    xmlUrl(SITE + "/terms.html", "weekly", "1.0")
  ];
  (catalog.GROUPS || []).forEach((g) => {
    urls.push(xmlUrl(SITE + "/shop.html?group=" + encodeURIComponent(g.id), "weekly", "0.8"));
  });
  (catalog.CATEGORIES || []).forEach((c) => {
    urls.push(xmlUrl(
      SITE + "/shop.html?group=" + encodeURIComponent(c.group) + "&category=" + encodeURIComponent(c.id),
      "weekly",
      "0.6"
    ));
  });
  (await productStore.all(catalog)).forEach((p) => {
    urls.push(xmlUrl(SITE + "/product.html?id=" + encodeURIComponent(p.id), "monthly", "0.5"));
  });
  res.type("application/xml").send(
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.join("\n") +
    "\n</urlset>\n"
  );
}));

// 쇼핑몰 화면이 관리자에서 고친 상품 정보를 쓰도록, data.js 바로 다음에 읽는 스크립트.
// 새로 등록한 상품은 목록 맨 앞에 나온다.
// data.js 기본값과 다른 부분과 관리자가 새로 등록한 상품만 보낸다.
function sameList(a, b) {
  return JSON.stringify(a || []) === JSON.stringify(b || []);
}
app.get("/js/catalog-live.js", asyncHandler(async (_req, res) => {
  const list = await productStore.allForAdmin(catalog);
  const changes = [];
  list.forEach((p) => {
    const base = catalog.productById(p.id);
    if (!base) {
      changes.push({ id: p.id, add: {
        id: p.id, name: p.name, category: p.category, group: p.group, mode: p.mode, period: p.period,
        price: p.price, salePrice: p.salePrice || null, desc: p.desc || "", images: p.images || [],
        thumbnail: p.thumbnail || "", specs: {}, badges: [], custom: true
      }, off: p.isActive === false });
      return;
    }
    const set = {};
    if (p.name !== base.name) set.name = p.name;
    if (Number(p.price) !== Number(base.price)) set.price = Number(p.price);
    if (p.salePrice) set.salePrice = Number(p.salePrice);
    if ((p.desc || "") !== (base.desc || "")) set.desc = p.desc;
    if (p.category && p.category !== base.category) set.category = p.category;
    if ((p.images || []).length && !sameList(p.images, base.images)) set.images = p.images;
    if (p.thumbnail && p.thumbnail !== base.thumbnail) set.thumbnail = p.thumbnail;
    const off = p.isActive === false;
    if (Object.keys(set).length || off) changes.push({ id: p.id, set, off });
  });
  const json = JSON.stringify(changes).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  res.set("Cache-Control", "no-cache");
  res.type("application/javascript").send(
    "/* 관리자에서 고친 상품 정보 */\n(function (changes) {\n" +
    "  if (typeof PRODUCTS === \"undefined\") return;\n" +
    "  changes.forEach(function (c) {\n" +
    "    try {\n" +
    "      var p = productById(c.id);\n" +
    "      if (!p && c.add) { p = productFrom(c.add); PRODUCTS.unshift(p); }\n" +
    "      if (!p) return;\n" +
    "      if (c.set) Object.assign(p, c.set);\n" +
    "      if (c.off) PRODUCTS.splice(PRODUCTS.indexOf(p), 1);\n" +
    "    } catch (e) {}\n" +
    "  });\n" +
    "})(" + json + ");\n"
  );
}));

function normalizePhone(raw) {
  return String(raw || "").replace(/\D/g, "");
}

function validPhone(phone) {
  return /^01[016789]\d{7,8}$/.test(phone);
}

function validPersonName(raw) {
  return /^[가-힣A-Za-z]{2,40}$/.test(String(raw || "").replace(/\s+/g, ""));
}

function validMobile010(phone) {
  return /^010\d{8}$/.test(phone);
}

const SCRYPT = { N: 16384, r: 8, p: 1 };

function hashPassword(password) {
  return passwords.hashPassword(password);
}

function verifyPassword(password, stored) {
  return passwords.verifyPassword(password, stored);
}

function staffPlaceholderPhone(username) {
  const hex = crypto.createHash("sha256").update("hm-staff:" + String(username || "admin")).digest("hex");
  let digits = "";
  for (let i = 0; i < hex.length && digits.length < 8; i += 1) {
    digits += String(parseInt(hex.charAt(i), 16) % 10);
  }
  return "010" + digits.padEnd(8, "0");
}

function issueAccessToken(user) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const ver = Number(user && user.tokenVersion) > 0 ? Number(user.tokenVersion) : 1;
  const payload = Buffer.from(JSON.stringify({
    sub: user.id,
    role: db.isShopAdmin(user) ? "shop_admin" : "user",
    ver,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 14 * 24 * 60 * 60
  })).toString("base64url");
  const sig = crypto.createHmac("sha256", JWT_SECRET).update(header + "." + payload).digest("base64url");
  return header + "." + payload + "." + sig;
}

function readAccessToken(token) {
  if (!token || token.split(".").length !== 3) return null;
  const [header, payload, sig] = token.split(".");
  const expect = crypto.createHmac("sha256", JWT_SECRET).update(header + "." + payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch (_e) {
    return null;
  }
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  return body + "." + sig;
}

function unsign(token) {
  if (!token || token.indexOf(".") < 0) return null;
  const [body, sig] = token.split(".");
  const expect = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch (_e) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || "").split(";").forEach((part) => {
    const i = part.indexOf("=");
    if (i < 0) return;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

function setSession(res, userOrId, tokenVersion) {
  const uid = typeof userOrId === "object" && userOrId ? userOrId.id : userOrId;
  const rawVer = typeof userOrId === "object" && userOrId ? userOrId.tokenVersion : tokenVersion;
  const ver = Number(rawVer) > 0 ? Number(rawVer) : 1;
  const token = sign({ uid, ver, exp: Date.now() + 14 * 24 * 60 * 60 * 1000 });
  const bits = [
    COOKIE + "=" + token,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=" + 14 * 24 * 60 * 60
  ];
  if (IS_PROD || !DEBUG) bits.push("Secure");
  res.append("Set-Cookie", bits.join("; "));
}

function clearSession(res) {
  const bits = [COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"];
  if (IS_PROD || !DEBUG) bits.push("Secure");
  res.append("Set-Cookie", bits.join("; "));
}

function publicUser(user) {
  if (!user) return null;
  const phone = validPhone(normalizePhone(user.phone)) ? user.phone : "";
  const isAdmin = db.isShopAdmin(user);
  return {
    id: user.id,
    name: user.name,
    phone,
    username: user.username || "",
    email: user.email || "",
    address: user.address || "",
    zipcode: "",
    addressBasic: "",
    addressDetail: "",
    role: isAdmin ? "admin" : "user",
    careRole: user.careRole || "user",
    shopRole: user.shopRole || "user",
    isSuperAdmin: Boolean(user.isSuperAdmin),
    isAdmin,
    // 관리자에게만 관리자 화면 주소를 알려 준다 (상품 페이지의 '수정하기' 링크용)
    adminPath: isAdmin ? "/" + ADMIN_URL_PATH : undefined,
    marketingAgreed: Boolean(user.marketingAgreed)
  };
}

async function publicUserWithShop(user) {
  const base = publicUser(user);
  if (!base) return null;
  const shop = await db.getShopProfile(user.id);
  if (shop) {
    base.zipcode = shop.zipcode || "";
    base.addressBasic = shop.address_basic || "";
    base.addressDetail = shop.address_detail || "";
    if (!base.address) {
      base.address = [shop.zipcode, shop.address_basic, shop.address_detail].filter(Boolean).join(" ").trim();
    }
  }
  if (base.isAdmin) {
    base.adminPath = "/" + ADMIN_URL_PATH;
  }
  return base;
}

function validEmail(raw) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(raw || "").trim());
}

function joinedAddress(zipcode, basic, detail, fallback) {
  const text = [zipcode, basic, detail].map((v) => String(v || "").trim()).filter(Boolean).join(" ");
  return (text || String(fallback || "")).slice(0, 200);
}

function validUsername(raw) {
  return /^[a-zA-Z가-힣][a-zA-Z0-9가-힣_]{3,19}$/.test(String(raw || "").trim());
}

function safeNext(raw) {
  let value = String(raw || "").trim();
  if (value.startsWith("/")) value = value.slice(1);
  const pathOnly = value.split(/[#?]/)[0];
  if (pathOnly === ADMIN_URL_PATH || pathOnly === ADMIN_URL_PATH + ".html") return "/" + ADMIN_URL_PATH;
  if (DEBUG && /^(admin|admin\.html)$/i.test(pathOnly)) return "/admin.html";
  if (!/^[a-z0-9_-]+\.html(?:[#?].*)?$/i.test(value)) return "/mypage.html";
  if (/^(admin|account)\.html/i.test(value)) return "/mypage.html";
  return "/" + value;
}

function setOauth(res, payload) {
  const token = sign(Object.assign({ exp: Date.now() + 10 * 60 * 1000 }, payload));
  const bits = ["hm_oauth=" + token, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=600"];
  if (IS_PROD || !DEBUG) bits.push("Secure");
  res.append("Set-Cookie", bits.join("; "));
}

function clearOauth(res) {
  const bits = ["hm_oauth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"];
  if (IS_PROD || !DEBUG) bits.push("Secure");
  res.append("Set-Cookie", bits.join("; "));
}

function normalizeSocialPhone(raw) {
  let phone = String(raw || "").replace(/\D/g, "");
  if (phone.startsWith("82") && phone.length >= 11) phone = "0" + phone.slice(2);
  return validPhone(phone) ? phone : "";
}

function sameName(a, b) {
  return String(a || "").replace(/\s/g, "") === String(b || "").replace(/\s/g, "");
}

function isPrivilegedUser(user) {
  if (!user) return false;
  return db.isShopAdmin(user) || Boolean(user.isSuperAdmin) || user.careRole === "care_admin";
}

async function upsertSocialUser(provider, profile) {
  const existing = await db.findUserBySocial(provider, profile.id);
  if (existing) return existing;
  const phone = normalizeSocialPhone(profile.phone);
  if (phone) {
    const byPhone = await db.findUserByPhone(phone);
    if (byPhone && !isPrivilegedUser(byPhone)) {
      await db.linkSocial(byPhone.id, provider, profile.id);
      return byPhone;
    }
  }
  if (profile.email && profile.emailVerified) {
    const byEmail = await db.findUserByEmail(profile.email);
    if (byEmail && !isPrivilegedUser(byEmail)) {
      await db.linkSocial(byEmail.id, provider, profile.id);
      return byEmail;
    }
  }
  if (!guard.registrationOpen()) return null;
  let username = String((profile.email && profile.email.split("@")[0]) || provider + String(profile.id).slice(-6))
    .replace(/[^a-zA-Z0-9가-힣_]/g, "")
    .slice(0, 20);
  if (!validUsername(username) || await db.findUserByUsername(username)) {
    username = (provider.slice(0, 2) + String(profile.id).replace(/\W/g, "")).slice(0, 20);
  }
  if (!validUsername(username)) username = "s" + crypto.randomBytes(4).toString("hex");
  const user = {
    id: "u_" + crypto.randomUUID(),
    name: String(profile.name || "회원").slice(0, 40),
    username,
    email: profile.email || "",
    phone: phone || ("s" + provider.charAt(0) + String(profile.id).replace(/\D/g, "").slice(-10).padStart(10, "0")),
    passwordHash: hashPassword(crypto.randomBytes(24).toString("hex")),
    role: "user",
    heriumLinked: true,
    heriumRelation: "",
    heriumNote: "",
    kakaoId: provider === "kakao" ? String(profile.id) : "",
    naverId: provider === "naver" ? String(profile.id) : "",
    googleId: provider === "google" ? String(profile.id) : "",
    createdAt: new Date().toISOString()
  };
  await db.createUser(user);
  return user;
}

function withAdminFlag(user) {
  if (!user) return user;
  user.isAdmin = db.isShopAdmin(user);
  return user;
}

async function currentUser(req) {
  const header = String(req.headers.authorization || "");
  if (header.toLowerCase().startsWith("bearer ")) {
    const data = readAccessToken(header.slice(7).trim());
    if (!data || !data.sub) return null;
    const user = await db.findUserById(data.sub);
    if (!user || user.withdrawnAt) return null;
    const expectedVer = Number(user.tokenVersion) || 1;
    if (Number(data.ver) !== expectedVer) return null;
    return withAdminFlag(user);
  }
  const payload = unsign(parseCookies(req)[COOKIE]);
  if (!payload || !payload.uid) return null;
  const user = await db.findUserById(payload.uid);
  if (!user || user.withdrawnAt) return null;
  const expectedVer = Number(user.tokenVersion) || 1;
  if (Number(payload.ver) !== expectedVer) return null;
  return withAdminFlag(user);
}

async function requireUser(req, res, next) {
  try {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: "로그인이 필요합니다." });
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

app.get("/api/me", asyncHandler(async (req, res) => {
  res.json({ user: await publicUserWithShop(await currentUser(req)) });
}));

app.get("/api/cart", requireUser, asyncHandler(async (req, res) => {
  res.json({ items: await db.listCartItems(req.user.id) });
}));

app.put("/api/cart", requireUser, asyncHandler(async (req, res) => {
  const rawItems = req.body && req.body.items;
  if (!Array.isArray(rawItems)) {
    return res.status(400).json({ error: "장바구니 형식이 올바르지 않습니다." });
  }
  if (rawItems.length > 50) {
    return res.status(400).json({ error: "장바구니에는 최대 50개 상품까지 담을 수 있습니다." });
  }
  for (const item of rawItems) {
    const id = String((item && (item.id || item.product_id)) || "").trim();
    const rawQty = item && (item.qty !== undefined ? item.qty : item.quantity);
    const qty = Number(rawQty);
    if (!id || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      return res.status(400).json({ error: "장바구니 상품 또는 수량이 올바르지 않습니다." });
    }
    const product = await productStore.one(catalog, id);
    if (!product || product.isActive === false) {
      return res.status(400).json({ error: "존재하지 않거나 판매 중지된 상품입니다." });
    }
  }
  const items = await db.replaceCartItems(req.user.id, rawItems);
  res.json({ items });
}));

app.patch("/api/me", requireUser, asyncHandler(async (req, res) => {
  const name = String(req.body.name || "").trim();
  const phone = normalizePhone(req.body.phone);
  const zipcode = String(req.body.zipcode || "").trim().slice(0, 10);
  const addressBasic = String(req.body.address_basic || req.body.addressBasic || "").trim().slice(0, 120);
  const addressDetail = String(req.body.address_detail || req.body.addressDetail || "").trim().slice(0, 80);
  const address = joinedAddress(zipcode, addressBasic, addressDetail, req.body.address);
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const current = String(req.body.currentPassword || "");
  if (!validPersonName(name)) return res.status(400).json({ error: "이름은 한글 또는 영문 2자 이상으로 입력해 주세요." });
  if (!validPhone(phone)) return res.status(400).json({ error: "휴대폰 번호를 확인해 주세요." });
  const taken = await db.findUserByPhone(phone);
  if (taken && taken.id !== req.user.id) {
    return res.status(409).json({ error: "이미 사용 중인 휴대폰 번호입니다." });
  }
  if (email && !validEmail(email)) {
    return res.status(400).json({ error: "이메일 형식을 확인해 주세요." });
  }
  if (email) {
    const emailTaken = await db.findUserByEmail(email);
    if (emailTaken && emailTaken.id !== req.user.id) {
      return res.status(409).json({ error: "이미 사용 중인 이메일입니다." });
    }
  }
  if (password) {
    const policy = security.passwordError(password);
    if (policy) return res.status(400).json({ error: policy });
    if (!verifyPassword(current, req.user.passwordHash)) {
      return res.status(400).json({ error: "현재 비밀번호가 일치하지 않습니다." });
    }
    await db.updatePassword(req.user.id, hashPassword(password));
  }
  const profileUpdate = { name, phone, address, email };
  if (Object.prototype.hasOwnProperty.call(req.body || {}, "marketingAgreed") || Object.prototype.hasOwnProperty.call(req.body || {}, "marketing_agreed")) {
    profileUpdate.marketingAgreed = isChecked(req.body.marketingAgreed !== undefined ? req.body.marketingAgreed : req.body.marketing_agreed);
  }
  await db.updateBuyerProfile(req.user.id, profileUpdate);
  await db.upsertShopProfile(req.user.id, {
    recipient_name: name,
    recipient_phone: phone,
    zipcode,
    address_basic: addressBasic,
    address_detail: addressDetail
  });
  const fresh = withAdminFlag(await db.findUserById(req.user.id));
  if (password && fresh) {
    setSession(res, fresh);
  }
  res.json({ user: await publicUserWithShop(fresh) });
}));

function isChecked(v) {
  return v === true || v === "true" || v === "on" || v === 1 || v === "1";
}

app.post("/api/signup", guard.signupLimiter, asyncHandler(async (req, res) => {
  if (!guard.registrationOpen()) {
    return res.status(403).json({ error: "현재 정식 오픈 준비 중입니다." });
  }
  const name = String(req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const username = email;
  const phone = normalizePhone(req.body.phone);
  const password = String(req.body.password || "");
  const confirm = String(req.body.passwordConfirm || req.body.password_confirm || "");
  const zipcode = String(req.body.zipcode || "").trim().slice(0, 10);
  const addressBasic = String(req.body.address_basic || req.body.addressBasic || "").trim().slice(0, 120);
  const addressDetail = String(req.body.address_detail || req.body.addressDetail || "").trim().slice(0, 80);
  const address = joinedAddress(zipcode, addressBasic, addressDetail, req.body.address);
  const age14 = isChecked(req.body.age14);
  const termsAgree = isChecked(req.body.termsAgree) || isChecked(req.body.terms_agree);
  const privacyAgree = isChecked(req.body.privacyAgree) || isChecked(req.body.privacy_agree);
  const jointUseAgree = isChecked(req.body.jointUseAgree) || isChecked(req.body.joint_use_agree);
  const marketing = isChecked(req.body.marketing);
  if (!age14) return res.status(400).json({ error: "만 14세 이상만 가입할 수 있습니다." });
  if (!termsAgree) return res.status(400).json({ error: "이용약관에 동의해 주세요." });
  if (!privacyAgree) return res.status(400).json({ error: "개인정보 수집·이용에 동의해 주세요." });
  if (!jointUseAgree) return res.status(400).json({ error: "통합회원 개인정보 공동이용(제공)에 동의해 주세요." });
  if (!validEmail(email)) return res.status(400).json({ error: "이메일을 올바르게 입력해 주세요." });
  if (!validPersonName(name)) return res.status(400).json({ error: "이름은 한글 또는 영문 2자 이상으로 입력해 주세요." });
  if (!validMobile010(phone)) return res.status(400).json({ error: "연락처는 010-0000-0000 형식으로 입력해 주세요." });
  if (confirm && password !== confirm) {
    return res.status(400).json({ error: "비밀번호가 일치하지 않습니다." });
  }
  const policy = security.passwordError(password);
  if (policy) return res.status(400).json({ error: policy });
  if (await db.findUserByEmail(email) || await db.findUserByUsername(username)) {
    return res.status(409).json({ error: "이미 사용 중인 이메일입니다." });
  }
  if (await db.findUserByPhone(phone)) {
    return res.status(409).json({ error: "이미 가입된 휴대폰 번호입니다." });
  }
  const user = {
    id: "u_" + crypto.randomUUID(),
    name,
    username,
    email,
    phone,
    passwordHash: hashPassword(password),
    role: "user",
    careRole: "user",
    shopRole: "user",
    isSuperAdmin: false,
    tokenVersion: 1,
    heriumLinked: false,
    heriumRelation: "",
    heriumNote: "",
    createdAt: new Date().toISOString(),
    age14: true,
    marketing
  };
  await db.createUser(user);
  if (address) {
    await db.updateBuyerProfile(user.id, { name, phone, address, email });
  }
  if (zipcode || addressBasic || addressDetail) {
    await db.upsertShopProfile(user.id, {
      recipient_name: name,
      recipient_phone: phone,
      zipcode,
      address_basic: addressBasic,
      address_detail: addressDetail
    });
  }
  setSession(res, user);
  res.json({ user: await publicUserWithShop(user), token: issueAccessToken(user) });
}));

async function linkHeriumLogin(login, password, sharedUser) {
  const herium = await db.findHeriumAccount(login);
  if (!herium || !herium.isActive) return null;
  if (herium.status === "suspended" || herium.status === "withdrawn") return null;
  if (!(await passwords.verifyDjangoPassword(password, herium.password))) return null;
  const passwordHash = hashPassword(password);
  const samePerson = (user) => {
    if (!user) return false;
    const samePhone = herium.phone && normalizePhone(user.phone) === herium.phone;
    const sameId = String(user.username || "").toLowerCase() === herium.username.toLowerCase();
    const sameEmail = herium.email && String(user.email || "").toLowerCase() === herium.email.toLowerCase();
    return samePhone || sameId || sameEmail;
  };
  if (sharedUser && !samePerson(sharedUser)) return null;
  let target = sharedUser && samePerson(sharedUser) ? sharedUser : null;
  if (!target && herium.phone) target = await db.findUserByPhone(herium.phone);
  if (!target && herium.username) target = await db.findUserByUsername(herium.username);
  if (!target && herium.email) target = await db.findUserByEmail(herium.email);
  if (target) {
    await db.updatePassword(target.id, passwordHash, { bumpToken: false });
    await db.setUsername(target.id, herium.username);
    if (herium.name) await db.setGuardianName(target.id, herium.name);
    return withAdminFlag(await db.findUserById(target.id));
  }
  const phone = validPhone(herium.phone) ? herium.phone : "";
  if (!validPhone(phone)) return null;
  const created = {
    id: "u_" + crypto.randomUUID(),
    name: herium.name || herium.username || "",
    username: herium.username,
    email: herium.email || "",
    phone,
    passwordHash,
    role: "user",
    careRole: "user",
    shopRole: "user",
    isSuperAdmin: false,
    tokenVersion: 1,
    heriumLinked: true,
    guardianName: String(herium.name || "").slice(0, 40),
    heriumRelation: "",
    heriumNote: "herium_username=" + herium.username,
    createdAt: new Date().toISOString()
  };
  try {
    await db.createUser(created);
    return withAdminFlag(created);
  } catch (_err) {
    const again = (herium.phone && await db.findUserByPhone(herium.phone))
      || await db.findUserByPhone(phone)
      || await db.findUserByUsername(herium.username);
    if (!again) return null;
    await db.updatePassword(again.id, passwordHash, { bumpToken: false });
    await db.setUsername(again.id, herium.username);
    return withAdminFlag(await db.findUserById(again.id));
  }
}

function maskFoundUsername(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  if (text.includes("@")) {
    const parts = text.split("@");
    const local = parts[0];
    const head = local.slice(0, Math.min(2, local.length));
    return head + "*".repeat(Math.max(2, local.length - head.length)) + "@" + parts[1];
  }
  if (text.length <= 2) return text[0] + "*";
  return text.slice(0, 2) + "*".repeat(Math.max(2, text.length - 2));
}

function maskFoundPhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length < 7) return "***";
  return digits.slice(0, 3) + "-****-" + digits.slice(-4);
}

app.post("/api/login", guard.loginLimiter, asyncHandler(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const login = String(req.body.login || req.body.username || req.body.phone || "").trim();
  const password = String(req.body.password || "");
  const user = await db.findUserByLogin(login);
  if (user && user.loginLockedUntil && !db.lockMessage(user)) {
    await db.clearLoginFailure(user.id);
    user.loginFailures = 0;
    user.loginLockedUntil = "";
  }
  const locked = user ? db.lockMessage(user) : "";
  if (user && user.withdrawnAt) return res.status(403).json({ error: "탈퇴 처리된 계정입니다." });
  if (locked) return res.status(423).json({ error: locked });
  if (user && await passwords.verifyAnyPassword(password, user.passwordHash)) {
    if (passwords.needsRehash(user.passwordHash)) await db.updatePassword(user.id, hashPassword(password), { bumpToken: false });
    await db.clearLoginFailure(user.id);
    withAdminFlag(user);
    setSession(res, user);
    return res.json({ user: await publicUserWithShop(user), token: issueAccessToken(user) });
  }
  const linked = await linkHeriumLogin(login, password, user);
  if (!linked) {
    if (user) {
      const state = await db.noteLoginFailure(user.id, user.loginFailures);
      if (state.locked) return res.status(423).json({ error: db.lockMessage({ loginLockedUntil: state.until }) });
    }
    try { await db.writeAudit("anon", "login_failed", String(login || "").slice(0, 80), ip); } catch (_e) {}
    return res.status(401).json({ error: "아이디 또는 비밀번호가 올바르지 않습니다." });
  }
  await db.clearLoginFailure(linked.id);
  setSession(res, linked);
  res.json({ user: await publicUserWithShop(linked), token: issueAccessToken(linked) });
}));

app.post("/api/find-id", asyncHandler(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (guard.tooMany("find-id", ip, 8, 10 * 60 * 1000)) {
    return res.status(429).json({ error: "요청이 너무 많습니다. 10분 뒤에 다시 시도해 주세요." });
  }
  const name = String(req.body.name || "").trim();
  const phone = normalizePhone(req.body.phone);
  if (name.length < 2 || !validPhone(phone)) {
    return res.status(400).json({ error: "이름과 휴대폰 번호를 확인해 주세요." });
  }
  const user = await db.findUserByPhone(phone);
  if (user && sameName(user.name, name)) {
    return res.json({ username: maskFoundUsername(user.username || user.email || ""), phone: maskFoundPhone(user.phone) });
  }
  const herium = await db.findHeriumByNamePhone(name, phone);
  if (!herium || herium.status === "suspended" || herium.status === "withdrawn" || !herium.isActive) {
    return res.status(404).json({ error: "일치하는 회원 정보가 없습니다." });
  }
  res.json({ username: maskFoundUsername(herium.username || ""), phone: maskFoundPhone(herium.phone) });
}));

app.post("/api/forgot-password", asyncHandler(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (guard.tooMany("forgot-pw", ip, 8, 10 * 60 * 1000)) {
    return res.status(429).json({ error: "요청이 너무 많습니다. 10분 뒤에 다시 시도해 주세요." });
  }
  const email = String(req.body.email || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "이메일 형식을 확인해 주세요." });
  }
  if (!security.mailConfigured()) {
    return res.status(503).json({ error: "비밀번호 재설정 메일을 보낼 설정이 아직 없습니다. 관리자에게 문의해 주세요." });
  }
  const generic = { ok: true, message: "가입된 이메일이라면 재설정 링크를 보냈습니다. 30분 안에 메일을 확인해 주세요." };
  const user = await db.findUserByEmail(email);
  if (user) {
    try {
      const token = await db.issueResetToken(user.id);
      const link = SITE + "/reset-password.html?token=" + encodeURIComponent(token);
      await security.sendResetMail(email, link, "현대 의료기");
    } catch (err) {
      console.error("password reset mail failed");
    }
  }
  res.json(generic);
}));

app.post("/api/password-help", asyncHandler(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (guard.tooMany("password-help", ip, 8, 10 * 60 * 1000)) {
    return res.status(429).json({ error: "요청이 너무 많습니다. 10분 뒤에 다시 시도해 주세요." });
  }
  const name = String(req.body.name || "").trim();
  const phone = normalizePhone(req.body.phone);
  if (name.length < 2 || !validPhone(phone)) {
    return res.status(400).json({ error: "이름과 휴대폰 번호를 확인해 주세요." });
  }
  const sent = {
    ok: true,
    message: "요청을 접수했습니다. 고객센터(054-334-9986)에서 본인 확인 후 연락드립니다."
  };
  try {
    const user = await db.findNoEmailMember(name, phone);
    if (user) await db.openPasswordHelp(user.id, name, phone, "medical");
  } catch (err) {
    console.error("password help request failed");
    return res.status(503).json({ error: "지금은 요청을 저장할 수 없습니다. 054-334-9986으로 전화해 주세요." });
  }
  res.json(sent);
}));

app.get("/api/password-help", requireUser, asyncHandler(async (req, res) => {
  if (!db.isShopAdmin(req.user)) return res.status(403).json({ error: "관리자만 볼 수 있습니다." });
  const items = await db.listPasswordHelp();
  await db.writeAudit(req.user.id, "view_password_help", "open", req.ip || "");
  res.json({
    items: items.map((item) => ({
      id: item.id,
      name: item.name,
      phone: item.phone,
      site: item.site,
      createdAt: item.createdAt
    }))
  });
}));

app.post("/api/password-help/:id/reset", requireUser, asyncHandler(async (req, res) => {
  if (!db.isShopAdmin(req.user)) return res.status(403).json({ error: "관리자만 변경할 수 있습니다." });
  const password = String(req.body.password || "");
  const confirm = String(req.body.confirm || "");
  if (password !== confirm) return res.status(400).json({ error: "비밀번호 확인이 일치하지 않습니다." });
  const policy = security.passwordError(password);
  if (policy) return res.status(400).json({ error: policy });
  const item = await db.findOpenPasswordHelp(req.params.id);
  if (!item) return res.status(404).json({ error: "요청을 찾을 수 없습니다." });
  await db.updatePassword(item.userId, hashPassword(password));
  await db.clearLoginFailure(item.userId);
  await db.closePasswordHelp(item.id);
  await db.writeAudit(req.user.id, "password_help_reset", item.id, req.ip || "");
  res.json({ ok: true });
}));

app.post("/api/reset-password", asyncHandler(async (req, res) => {
  const token = String(req.body.token || "");
  const password = String(req.body.password || "");
  if (!token) return res.status(400).json({ error: "재설정 링크가 올바르지 않습니다." });
  const policy = security.passwordError(password);
  if (policy) return res.status(400).json({ error: policy });
  const userId = await db.takeResetToken(token);
  if (!userId) {
    return res.status(400).json({ error: "재설정 링크가 없거나 만료되었습니다. 비밀번호 찾기에서 다시 요청해 주세요." });
  }
  await db.updatePassword(userId, hashPassword(password));
  await db.clearLoginFailure(userId);
  res.json({ ok: true });
}));

app.get("/api/public-config", (_req, res) => {
  res.json({
    registrationOpen: guard.registrationOpen(),
    tossClientKey: process.env.TOSS_CLIENT_KEY || ""
  });
});

app.get("/api/auth/providers", (_req, res) => {
  res.json({
    kakao: oauth.enabled("kakao"),
    naver: oauth.enabled("naver"),
    google: oauth.enabled("google")
  });
});

app.get("/api/auth/:provider", (req, res) => {
  const provider = String(req.params.provider || "");
  if (["kakao", "naver", "google"].indexOf(provider) < 0) {
    return res.redirect("/login.html?error=" + encodeURIComponent("지원하지 않는 로그인입니다."));
  }
  if (!oauth.enabled(provider)) {
    return res.redirect("/login.html?error=" + encodeURIComponent("간편 로그인 키가 아직 등록되지 않았습니다."));
  }
  const state = oauth.randomState();
  setOauth(res, { s: state, next: safeNext(req.query.next) });
  res.redirect(oauth.authorizeUrl(SITE, provider, state));
});

app.get("/api/auth/:provider/callback", asyncHandler(async (req, res) => {
  const provider = String(req.params.provider || "");
  const fail = (msg) => res.redirect("/login.html?error=" + encodeURIComponent(msg));
  if (["kakao", "naver", "google"].indexOf(provider) < 0) return fail("지원하지 않는 로그인입니다.");
  const payload = unsign(parseCookies(req).hm_oauth);
  clearOauth(res);
  if (!payload || payload.s !== String(req.query.state || "")) return fail("로그인 확인에 실패했습니다. 다시 시도해 주세요.");
  if (req.query.error) return fail("소셜 로그인이 취소되었습니다.");
  const code = String(req.query.code || "");
  if (!code) return fail("인증 코드가 없습니다.");
  try {
    const profile = await oauth.profile(SITE, provider, code);
    if (!profile.id) return fail("소셜 계정 정보를 읽지 못했습니다.");
    const user = await upsertSocialUser(provider, profile);
    if (!user) return fail("현재 정식 오픈 준비 중입니다.");
    setSession(res, user);
    res.redirect(safeNext(payload.next));
  } catch (err) {
    fail(err.message || "소셜 로그인에 실패했습니다.");
  }
}));

app.post("/api/logout", asyncHandler(async (req, res) => {
  try {
    const user = await currentUser(req);
    if (user) await db.bumpTokenVersion(user.id);
  } catch (_e) {}
  clearSession(res);
  res.json({ ok: true });
}));

function unitPrice(product) {
  return catalog.payPrice(product);
}

async function buildItems(rawItems) {
  if (!Array.isArray(rawItems)) return { items: [], total: 0 };
  const merged = new Map();
  for (const row of rawItems) {
    const id = String((row && row.id) || "").trim();
    if (!id) {
      const err = new Error("주문할 상품을 확인해 주세요.");
      err.status = 400;
      throw err;
    }
    const rawQty = row && (row.qty !== undefined ? row.qty : row.quantity);
    const qty = Number(rawQty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      const err = new Error("수량은 1~20 사이의 정수여야 합니다.");
      err.status = 400;
      throw err;
    }
    const prev = merged.get(id);
    if (prev) {
      const nextQty = prev.qty + qty;
      if (nextQty > 20) {
        const err = new Error("같은 상품은 최대 20개까지 주문할 수 있습니다.");
        err.status = 400;
        throw err;
      }
      prev.qty = nextQty;
      if (!prev.option_text && row.option_text) prev.option_text = String(row.option_text);
    } else {
      merged.set(id, { id, qty, option_text: String((row && row.option_text) || "") });
    }
  }
  const items = [];
  let total = 0;
  for (const row of merged.values()) {
    const product = await productStore.one(catalog, row.id);
    if (!product || product.isActive === false) {
      const err = new Error("주문할 상품을 확인해 주세요.");
      err.status = 400;
      throw err;
    }
    const qty = row.qty;
    if (Number(product.stock) === 0) {
      const err = new Error(product.name + "은(는) 품절입니다.");
      err.status = 409;
      throw err;
    }
    if (Number(product.stock) > 0 && qty > Number(product.stock)) {
      const err = new Error(product.name + " 재고가 부족합니다.");
      err.status = 409;
      throw err;
    }
    const unit = unitPrice(product);
    const line = unit * qty;
    total += line;
    items.push({
      id: product.id,
      name: product.name,
      qty,
      unit,
      total: line,
      option_text: row.option_text || "",
      hygiene: Boolean(product.isHygiene),
      group: catalog.productGroup(product),
      mode: product.mode
    });
  }
  return { items, total };
}

payments.attach(app, {
  buildItems,
  currentUser,
  normalizePhone,
  validPhone,
  updateBuyerProfile: db.updateBuyerProfile,
  SITE
});
orderUrls.attach(app, { buildItems, currentUser, root: ROOT, requireUser });

app.post("/api/orders", asyncHandler(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  if (guard.tooMany("orders", ip, 8, 10 * 60 * 1000)) {
    return res.status(429).json({ error: "잠시 후 다시 신청해 주세요." });
  }
  const user = await currentUser(req);
  const type = req.body.type === "consult" ? "consult" : "order";
  let name = String(req.body.name || (user && user.name) || "").trim();
  const phone = normalizePhone(req.body.phone || (user && user.phone) || "");
  let address = String(req.body.address || "").trim();
  let memo = String(req.body.memo || "").trim().slice(0, 1000);
  try {
    name = cleanText(name, 40);
    address = cleanText(address, 200);
    memo = cleanText(memo, 1000);
  } catch (err) {
    return res.status(400).json({ error: err.message || "입력 내용을 확인해 주세요." });
  }
  const topics = Array.isArray(req.body.topics) ? req.body.topics.map((t) => String(t).slice(0, 40)).slice(0, 12) : [];

  if (type !== "order" && name.length < 2) return res.status(400).json({ error: "이름을 입력해 주세요." });
  if (!validPhone(phone)) return res.status(400).json({ error: "휴대폰 번호를 확인해 주세요." });
  if (type === "order" && address.length < 5) return res.status(400).json({ error: "배송·설치 주소를 입력해 주세요." });

  let built;
  try {
    built = await buildItems(req.body.items);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || "주문할 상품이 없습니다." });
  }
  if (type === "order" && !built.items.length) return res.status(400).json({ error: "주문할 상품이 없습니다." });

  const order = {
    id: "o_" + crypto.randomUUID(),
    number: "HM" + Date.now().toString().slice(-10),
    userId: user ? user.id : null,
    type,
    name: name || (type === "order" ? "비회원" : name),
    phone,
    address,
    memo,
    topics,
    items: built.items,
    total: built.total,
    status: "received",
    createdAt: new Date().toISOString()
  };
  await db.createOrder(order);
  if (user && type === "order" && address) {
    await db.updateBuyerProfile(user.id, {
      name: name || user.name || "",
      phone: phone || normalizePhone(user.phone),
      address
    });
  }
  res.json({ order: { id: order.id, number: order.number, status: order.status } });
}));

app.get("/api/orders", requireUser, asyncHandler(async (req, res) => {
  const shopAdmin = db.isShopAdmin(req.user);
  const limit = req.query.limit != null ? Number(req.query.limit) : null;
  const offset = req.query.offset != null ? Number(req.query.offset) : 0;
  const list = await db.listOrders({
    all: shopAdmin,
    userId: req.user.id,
    limit,
    offset
  });
  const mask = !shopAdmin;
  if (!mask) {
    await db.writeAudit(req.user.id, "view_orders", "all", req.ip || "");
  }
  res.json({
    orders: list.map((o) => payments.publicOrder(o, mask)),
    carriers: shopAdmin ? CARRIERS : []
  });
}));

app.patch("/api/orders/:id", requireUser, asyncHandler(async (req, res) => {
  if (!db.isShopAdmin(req.user)) return res.status(403).json({ error: "관리자만 변경할 수 있습니다." });
  const allowed = ["READY", "PENDING", "PAID", "PREPARING", "SHIPPING", "SHIPPED", "DELIVERED", "CANCEL_REQUESTED", "CANCELLED", "CANCELED"];
  const status = String(req.body.status || "");
  if (allowed.indexOf(status) < 0) return res.status(400).json({ error: "상태 값이 올바르지 않습니다." });
  const order = await db.findOrderById(req.params.id);
  if (!order) return res.status(404).json({ error: "주문을 찾을 수 없습니다." });
  const fulfillment = ["PREPARING", "SHIPPING", "SHIPPED", "DELIVERED"];
  if (fulfillment.indexOf(status) >= 0 && order.status !== "PAID" && fulfillment.indexOf(order.status) < 0) {
    return res.status(400).json({ error: "결제 완료 전에 배송 상태로 바꿀 수 없습니다." });
  }
  if (status === "CANCELED" || status === "CANCELLED") {
    try {
      const canceled = await payments.cancelPaidOrder(order);
      if (!canceled) await db.updateOrderStatus(order.id, "CANCELLED");
    } catch (_err) {
      return res.status(400).json({ error: "결제 취소가 완료되지 않았습니다." });
    }
    await db.writeAudit(req.user.id, "order_status", order.number + ":CANCELLED", req.ip || "");
    return res.json({ ok: true, status: "CANCELLED" });
  }
  if (status === "SHIPPING" || status === "SHIPPED") {
    const tracking = String(req.body.tracking_number || order.trackingNumber || "").trim();
    const carrier = String(req.body.carrier || order.carrier || "").trim();
    if (!tracking) {
      return res.status(400).json({ error: "배송중으로 바꾸려면 택배사와 송장번호를 입력한 뒤 발송 저장을 눌러 주세요." });
    }
    const saved = await db.updateOrderStatus(order.id, "SHIPPING", {
      tracking_number: tracking,
      carrier
    });
    await db.writeAudit(req.user.id, "order_ship", order.number + ":" + (carrier || "SHIPPING"), req.ip || "");
    return res.json({ ok: true, status: saved.status, tracking_number: tracking, carrier });
  }
  const tracking = String(req.body.tracking_number || "").trim();
  const saved = await db.updateOrderStatus(order.id, status, { tracking_number: tracking });
  await db.writeAudit(req.user.id, "order_status", order.number + ":" + status, req.ip || "");
  res.json({ ok: true, status: saved.status, tracking_number: tracking || "" });
}));

app.post("/api/me/withdraw", requireUser, asyncHandler(async (req, res) => {
  const nextHash = hashPassword(crypto.randomBytes(24).toString("hex"));
  await db.withdrawUser(Object.assign({}, req.user, { passwordHash: nextHash }));
  clearSession(res);
  res.json({ ok: true, message: "탈퇴가 완료되었습니다. 주문·결제 기록은 관계 법령에 따라 보관됩니다." });
}));

app.get("/api/products/search", asyncHandler(async (req, res) => {
  const q = String(req.query.q || "");
  res.json({ q, products: await productStore.search(catalog, q) });
}));

app.get("/api/products", asyncHandler(async (_req, res) => {
  res.json({ products: await productStore.all(catalog) });
}));

app.get("/api/products/:id", asyncHandler(async (req, res) => {
  const product = await productStore.one(catalog, req.params.id);
  if (!product) return res.status(404).json({ error: "상품을 찾을 수 없습니다." });
  const stats = await db.productSocialStats(req.params.id);
  res.json({ product: Object.assign({}, product, stats) });
}));

async function requireAdmin(req, res, next) {
  try {
    const user = await currentUser(req);
    if (!user) return res.status(401).json({ error: "로그인이 필요합니다." });
    if (!db.isShopAdmin(user)) {
      return res.status(403).json({ error: "쇼핑몰 관리자만 사용할 수 있습니다." });
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

app.post("/api/admin/upload", requireAdmin, (req, res) => {
  const { uploadImage, saveProductImage } = require("./server/upload");
  uploadImage(req, res, async (err) => {
    if (err) return res.status(err.status || 400).json({ error: err.message || "업로드에 실패했습니다." });
    try {
      const url = await saveProductImage(req.file);
      await db.writeAudit(req.user.id, "admin_upload", url, req.ip || "");
      res.json({ ok: true, url });
    } catch (saveErr) {
      res.status(saveErr.status || 500).json({ error: saveErr.message || "업로드에 실패했습니다." });
    }
  });
});

app.post("/api/admin/products", requireAdmin, asyncHandler(async (req, res) => {
  if (!String(req.body.name || "").trim() || !Number(req.body.price)) {
    return res.status(400).json({ error: "상품명과 가격을 입력해 주세요." });
  }
  // 새 상품 등록: 기존 상품을 덮어쓰지 않도록 번호는 서버가 새로 만든다
  delete req.body.id;
  if (!(catalog.CATEGORIES || []).some((c) => c.id === req.body.category)) {
    return res.status(400).json({ error: "분류를 선택해 주세요." });
  }
  const saved = await productStore.save(req.body);
  res.json({ product: saved });
}));

app.patch("/api/admin/products/:id", requireAdmin, asyncHandler(async (req, res) => {
  req.body.id = req.params.id;
  const saved = await productStore.save(req.body);
  res.json({ product: saved });
}));

app.get("/api/products/:id/reviews", asyncHandler(async (req, res) => {
  const stats = await db.productSocialStats(req.params.id);
  res.json({
    reviews: await db.listProductReviews(req.params.id),
    average: stats.ratingAvg,
    count: stats.reviewCount
  });
}));

app.post("/api/products/:id/reviews", requireUser, asyncHandler(async (req, res) => {
  const bought = await db.userPurchasedProduct(req.user.id, req.params.id);
  if (!bought) return res.status(403).json({ error: "결제 완료된 상품만 후기를 작성할 수 있습니다." });
  let content = "";
  let optionText = "";
  try {
    content = cleanText((req.body && req.body.content) || "", 2000);
    optionText = cleanText((req.body && (req.body.option_text || req.body.optionText)) || "", 80);
  } catch (err) {
    return res.status(400).json({ error: err.message || "후기 내용을 확인해 주세요." });
  }
  if (content.length < 5) return res.status(400).json({ error: "후기를 5자 이상 입력해 주세요." });
  await db.createProductReview({
    productId: req.params.id,
    userId: req.user.id,
    authorName: req.user.name || req.user.username || "",
    rating: req.body.rating,
    optionText,
    content
  });
  res.json({ ok: true });
}));

app.get("/api/products/:id/inquiries", asyncHandler(async (req, res) => {
  const viewer = await currentUser(req);
  res.json({ inquiries: await db.listProductInquiries(req.params.id, viewer) });
}));

app.post("/api/products/:id/inquiries", requireUser, asyncHandler(async (req, res) => {
  let content = "";
  try {
    content = cleanText((req.body && req.body.content) || "", 2000);
  } catch (err) {
    return res.status(400).json({ error: err.message || "문의 내용을 확인해 주세요." });
  }
  if (content.length < 5) return res.status(400).json({ error: "문의 내용을 5자 이상 입력해 주세요." });
  await db.createProductInquiry({
    productId: req.params.id,
    userId: req.user.id,
    authorName: req.user.name || req.user.username || "",
    content,
    isSecret: Boolean(req.body && (req.body.is_secret || req.body.isSecret))
  });
  res.json({ ok: true });
}));

app.post("/api/admin/inquiries/:id/answer", requireAdmin, asyncHandler(async (req, res) => {
  const saved = await db.answerProductInquiry(req.params.id, req.body && req.body.answer);
  if (!saved) return res.status(400).json({ error: "답변 내용을 입력해 주세요." });
  res.json({ ok: true });
}));

adminRoutes.attach(app, { requireAdmin });

app.get("/api/admin/products", requireAdmin, asyncHandler(async (_req, res) => {
  const products = await productStore.all(catalog);
  const everything = await productStore.allForAdmin(catalog);
  res.json({
    products,
    all: everything,
    categories: catalog.CATEGORIES || [],
    lowStock: products.filter((p) => Number(p.stock) <= 10)
  });
}));

function productNameMap(list) {
  const names = {};
  (list || []).forEach((p) => { names[p.id] = p.name; });
  return names;
}

// 관리자 첫 화면: 오늘 할 일 숫자와 최근 주문
app.get("/api/admin/summary", requireAdmin, asyncHandler(async (_req, res) => {
  const orders = await db.listOrders({ all: true });
  const products = await productStore.all(catalog);
  const inquiries = await db.listAllInquiries();
  const help = await db.listPasswordHelp();
  const count = (codes) => orders.filter((o) => codes.indexOf(o.status) >= 0).length;
  res.json({
    counts: {
      toShip: count(["PAID", "PREPARING"]),
      cancelRequested: count(["CANCEL_REQUESTED"]),
      pendingInquiries: inquiries.filter((q) => q.status === "PENDING").length,
      lowStock: products.filter((p) => Number(p.stock) <= 10).length,
      passwordHelp: help.length
    },
    recentOrders: orders.slice(0, 6).map((o) => ({
      id: o.id,
      number: o.number,
      status: o.status,
      total: o.total,
      createdAt: o.createdAt,
      firstItem: ((o.items || [])[0] || {}).name || "",
      itemCount: (o.items || []).length
    }))
  });
}));

app.get("/api/admin/inquiries", requireAdmin, asyncHandler(async (_req, res) => {
  const names = productNameMap(await productStore.allForAdmin(catalog));
  const items = (await db.listAllInquiries()).map((q) => Object.assign(q, { productName: names[q.productId] || q.productId }));
  items.sort((a, b) => (a.status === b.status ? 0 : a.status === "PENDING" ? -1 : 1));
  res.json({ inquiries: items });
}));

app.get("/api/admin/reviews", requireAdmin, asyncHandler(async (_req, res) => {
  const names = productNameMap(await productStore.allForAdmin(catalog));
  res.json({ reviews: (await db.listRecentReviews()).map((r) => Object.assign(r, { productName: names[r.productId] || r.productId })) });
}));

app.delete("/api/admin/reviews/:id", requireAdmin, asyncHandler(async (req, res) => {
  const ok = await db.deleteReview(req.params.id);
  if (!ok) return res.status(404).json({ error: "후기를 찾을 수 없습니다." });
  await db.writeAudit(req.user.id, "review_delete", req.params.id, req.ip || "");
  res.json({ ok: true });
}));

app.get("/api/company", asyncHandler(async (_req, res) => {
  const saved = await db.companyContent();
  const envFallback = {};
  if (process.env.SHOP_MEDICAL_SALES_NO) envFallback.shop_medical_sales_no = process.env.SHOP_MEDICAL_SALES_NO;
  if (process.env.SHOP_HOSTING_PROVIDER) envFallback.shop_hosting_provider = process.env.SHOP_HOSTING_PROVIDER;
  res.json({ company: Object.assign(envFallback, saved) });
}));

app.get("/api/admin/company", requireAdmin, asyncHandler(async (_req, res) => {
  res.json({ company: await db.companyContent() });
}));

app.post("/api/admin/company", requireAdmin, asyncHandler(async (req, res) => {
  const raw = req.body || {};
  const cleaned = {};
  for (const key of Object.keys(raw)) {
    cleaned[key] = cleanText(raw[key], 300);
  }
  await db.setCompanyContent(cleaned);
  res.json({ ok: true });
}));

app.get("/api/admin/members", requireAdmin, asyncHandler(async (_req, res) => {
  const orders = await db.listOrders({ all: true });
  const users = {};
  const members = {};
  orders.forEach((o) => {
    if (!o.userId) return;
    // 결제가 끝나지 않은 주문(결제창만 열었다 닫은 것 등)은 회원 목록에 세지 않는다
    const paid = ["PAID", "PREPARING", "SHIPPING", "SHIPPED", "DELIVERED", "CANCEL_REQUESTED"].indexOf(o.status) >= 0;
    users[o.userId] = (users[o.userId] || 0) + (Number(o.total) || 0);
    const m = members[o.userId] || (members[o.userId] = { userId: o.userId, name: o.name || "", orders: 0, total: 0, lastOrderAt: "" });
    if (!m.name && o.name) m.name = o.name;
    if (paid) {
      m.orders += 1;
      m.total += Number(o.total) || 0;
    }
    if (!m.lastOrderAt || String(o.createdAt) > m.lastOrderAt) m.lastOrderAt = String(o.createdAt || "");
  });
  const list = Object.keys(members).map((k) => members[k]).filter((m) => m.orders > 0).sort((a, b) => b.total - a.total);
  res.json({ totals: users, members: list });
}));

app.use((err, req, res, next) => {
  if (!err) return next();
  if (DEBUG) console.error(err);
  else console.error(err && err.message ? err.message : err);
  const status = Number(err.status) >= 400 && Number(err.status) < 600 ? Number(err.status) : 500;
  if (req.path && String(req.path).startsWith("/api/")) {
    return res.status(status).json({ error: status === 500 ? "서버 오류가 발생했습니다." : (err.message || "요청을 처리하지 못했습니다.") });
  }
  res.status(status === 500 ? 500 : status).sendFile(path.join(ROOT, status === 404 ? "404.html" : "500.html"));
});

app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "없는 요청입니다." });
  res.status(404).sendFile(path.join(ROOT, "404.html"));
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startDatabase() {
  let lastError = null;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      await db.init();
      await productStore.seed(catalog);
      console.log("DB 준비 완료");
      return;
    } catch (err) {
      lastError = err;
      const msg = String((err && err.message) || err).replace(/postgresql:\/\/\S+/gi, "postgresql://***");
      console.error("DB 시작 재시도 " + attempt + "/8:", msg);
      await sleep(Math.min(20000, 2000 * attempt));
    }
  }
  console.error("DB 시작 실패. 페이지는 열고 API는 잠시 후 다시 시도합니다.", lastError && lastError.message);
}

process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection", reason && reason.message ? reason.message : reason);
});

if (require.main === module) {
  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log("현대 의료기 서버 0.0.0.0:" + PORT);
  });
  startDatabase();
  const shutdown = (sig) => {
    console.log("종료 신호 수신:", sig);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

app.validateRequiredSecrets = validateRequiredSecrets;
app.asyncHandler = asyncHandler;
module.exports = app;
