const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { start, request, db } = require("./helpers");
const { confirmTossOrder } = require("../server/payments");
const settings = require("../server/settings");
const passwords = require("../server/passwords");

async function signup(server, { email, phone, name = "홍길동", password = "GoodPass1!" }) {
  return request(server.base, "POST", "/api/signup", {
    body: {
      name,
      email,
      phone,
      password,
      passwordConfirm: password,
      age14: true,
      termsAgree: true,
      privacyAgree: true,
      jointUseAgree: true
    }
  });
}

async function createAndLoginUser(server, { email, phone, role = "user", password = "GoodPass1!" }) {
  const id = "u_" + crypto.randomUUID();
  await db.createUser({
    id,
    name: "홍길동",
    username: email,
    email,
    phone,
    passwordHash: passwords.hashPassword(password),
    role,
    heriumLinked: false,
    heriumRelation: "",
    heriumNote: "",
    createdAt: new Date().toISOString()
  });
  const loginRes = await request(server.base, "POST", "/api/login", {
    body: { login: email, password }
  });
  assert.equal(loginRes.status, 200, JSON.stringify(loginRes.data));
  return { id, token: loginRes.data.token, user: loginRes.data.user };
}

async function seedCatalogProduct(price = 45000, stock = 10) {
  await db.upsertProduct({
    id: "walker-frame",
    name: "접이식 실내용 워커",
    price,
    salePrice: null,
    stock,
    category: "walker",
    thumbnail: "",
    description: "설명",
    isHygiene: false,
    isActive: true
  });
}

test("P0-5: locked account returns 423 immediately without invoking linkHeriumLogin", async () => {
  const server = await start();
  const origFindHerium = db.findHeriumAccount;
  let heriumCalls = 0;
  db.findHeriumAccount = async (...args) => {
    heriumCalls += 1;
    return origFindHerium.apply(db, args);
  };
  try {
    const id = "u_" + crypto.randomUUID();
    await db.createUser({
      id,
      name: "잠금유저",
      username: "locked-p0@example.com",
      email: "locked-p0@example.com",
      phone: "01077770007",
      passwordHash: passwords.hashPassword("GoodPass1!"),
      role: "user",
      heriumLinked: false,
      heriumRelation: "",
      heriumNote: "",
      createdAt: new Date().toISOString()
    });

    let lockedState = null;
    for (let i = 0; i < 5; i += 1) {
      lockedState = await db.noteLoginFailure(id, i);
    }
    assert.equal(lockedState.locked, true);

    const res = await request(server.base, "POST", "/api/login", {
      body: { login: "locked-p0@example.com", password: "GoodPass1!" }
    });
    assert.equal(res.status, 423, JSON.stringify(res.data));
    assert.equal(heriumCalls, 0, "findHeriumAccount must NOT be called for a locked account");
  } finally {
    db.findHeriumAccount = origFindHerium;
    await server.stop();
  }
});

test("P0-1: admin@example.com signup and ADMIN_PHONE do not auto-promote to admin", async () => {
  const prevAdminPhone = process.env.ADMIN_PHONE;
  process.env.ADMIN_PHONE = "01077770001";
  const server = await start();
  try {
    const res = await signup(server, { email: "admin@example.com", phone: "01077770001" });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.user.role, "user");
    assert.equal(res.data.user.isAdmin, false);

    const me = await request(server.base, "GET", "/api/me", { token: res.data.token });
    assert.equal(me.data.user.role, "user");
    assert.equal(me.data.user.isAdmin, false);

    const adminCall = await request(server.base, "POST", "/api/admin/products", {
      token: res.data.token,
      body: { name: "불법등록", price: 1000 }
    });
    assert.equal(adminCall.status, 403);
  } finally {
    if (prevAdminPhone === undefined) delete process.env.ADMIN_PHONE;
    else process.env.ADMIN_PHONE = prevAdminPhone;
    await server.stop();
  }
});

test("P0-4: admin.html requires server-side admin authentication", async () => {
  const server = await start();
  try {
    const adminPath = "/" + (process.env.ADMIN_URL_PATH || "hyundai-control-99").replace(/^\/+|\/+$/g, "");
    const anon = await fetch(server.base + adminPath);
    assert.equal(anon.status, 401);

    const normal = await createAndLoginUser(server, { email: "normal-page@example.com", phone: "01077770002" });
    const memberRes = await fetch(server.base + adminPath, {
      headers: { Authorization: "Bearer " + normal.token }
    });
    assert.equal(memberRes.status, 403);

    await db.setUserRole(normal.id, "admin");
    const adminRes = await fetch(server.base + adminPath, {
      headers: { Authorization: "Bearer " + normal.token }
    });
    assert.equal(adminRes.status, 200);
    const html = await adminRes.text();
    assert.match(html, /admin-dashboard/);
  } finally {
    await server.stop();
  }
});

test("P0-2: create-preorder inserts READY payment row and confirmTossOrder requires status DONE", async () => {
  const prevSecret = settings.TOSS_SECRET_KEY;
  const origFetch = global.fetch;
  settings.TOSS_SECRET_KEY = "test_sk_dummy_secret_key";
  const server = await start();
  try {
    await seedCatalogProduct(45000, 10);
    const user = await createAndLoginUser(server, { email: "buyer-p0@example.com", phone: "01077770003" });
    const pre = await request(server.base, "POST", "/orders/create-preorder/", {
      token: user.token,
      body: {
        items: [{ id: "walker-frame", qty: 1 }],
        recipient_name: "홍길동",
        recipient_phone: "01077770003",
        address: "서울시 종로구 1"
      }
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.data));
    const orderId = pre.data.order_id;
    const expectedAmount = pre.data.amount;

    const paymentRow = await db.findPaymentByTossOrderId(orderId);
    assert.ok(paymentRow, "createReadyOrder must create a READY payment row");
    assert.equal(paymentRow.status, "READY");
    assert.equal(paymentRow.amount, expectedAmount);

    // 1) POST /confirm returns non-DONE (WAITING_FOR_DEPOSIT) -> must reject
    global.fetch = async (url, opts) => {
      if (String(url).includes("api.tosspayments.com")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "WAITING_FOR_DEPOSIT", orderId, totalAmount: expectedAmount, paymentKey: "pk_wait_1" })
        };
      }
      return origFetch(url, opts);
    };
    await assert.rejects(
      () => confirmTossOrder({ paymentKey: "pk_wait_1", orderId, amount: expectedAmount, ip: "127.0.0.1" }),
      /완료되지 않았습니다/
    );
    let saved = await db.findOrderByNumber(orderId);
    assert.equal(saved.status, "READY");

    // 2) POST /confirm fails, fallback GET returns CANCELED with matching orderId & amount -> must reject
    global.fetch = async (url, opts) => {
      if (String(url).includes("api.tosspayments.com")) {
        if (opts && opts.method === "POST") {
          return { ok: false, status: 400, json: async () => ({ message: "already canceled" }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "CANCELED", orderId, totalAmount: expectedAmount, paymentKey: "pk_cancel_1" })
        };
      }
      return origFetch(url, opts);
    };
    await assert.rejects(
      () => confirmTossOrder({ paymentKey: "pk_cancel_1", orderId, amount: expectedAmount, ip: "127.0.0.1" }),
      /완료되지 않았습니다/
    );
    saved = await db.findOrderByNumber(orderId);
    assert.equal(saved.status, "READY");

    // 3) POST /confirm returns DONE with matching orderId & amount -> PAID
    global.fetch = async (url, opts) => {
      if (String(url).includes("api.tosspayments.com")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "DONE", orderId, totalAmount: expectedAmount, paymentKey: "pk_done_1", method: "카드" })
        };
      }
      return origFetch(url, opts);
    };
    const confirmed = await confirmTossOrder({ paymentKey: "pk_done_1", orderId, amount: expectedAmount, ip: "127.0.0.1" });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.status, "PAID");
    saved = await db.findOrderByNumber(orderId);
    assert.equal(saved.status, "PAID");
  } finally {
    global.fetch = origFetch;
    settings.TOSS_SECRET_KEY = prevSecret;
    await server.stop();
  }
});

test("P0-2: webhook requires TOSS_WEBHOOK_SECRET and auto-cancels Toss on amount mismatch", async () => {
  const prevSecret = settings.TOSS_SECRET_KEY;
  const prevWebhook = process.env.TOSS_WEBHOOK_SECRET;
  const origFetch = global.fetch;
  settings.TOSS_SECRET_KEY = "test_sk_dummy_secret_key";
  delete process.env.TOSS_WEBHOOK_SECRET;
  const server = await start();
  try {
    await seedCatalogProduct(55000, 10);
    const user = await createAndLoginUser(server, { email: "buyer-wh@example.com", phone: "01077770004" });
    const pre = await request(server.base, "POST", "/orders/create-preorder/", {
      token: user.token,
      body: {
        items: [{ id: "walker-frame", qty: 1 }],
        recipient_name: "홍길동",
        recipient_phone: "01077770004",
        address: "서울시 종로구 2"
      }
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.data));
    const orderId = pre.data.order_id;

    // Missing webhook secret -> 503
    const noSecret = await origFetch(server.base + "/api/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: { paymentKey: "pk_wh_1" } })
    });
    assert.equal(noSecret.status, 503);

    // Wrong Authorization -> 401
    process.env.TOSS_WEBHOOK_SECRET = "super_strong_webhook_secret_123";
    const badAuth = await origFetch(server.base + "/api/payments/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "wrong_secret_value" },
      body: JSON.stringify({ data: { paymentKey: "pk_wh_1" } })
    });
    assert.equal(badAuth.status, 401);

    // Valid Authorization + mismatched amount -> calls Toss cancel API
    let cancelCalled = false;
    let cancelReason = "";
    global.fetch = async (url, opts) => {
      const target = String(url);
      if (target.includes("api.tosspayments.com") && target.endsWith("/cancel")) {
        cancelCalled = true;
        cancelReason = JSON.parse(opts.body).cancelReason;
        return { ok: true, status: 200, json: async () => ({ status: "CANCELED" }) };
      }
      if (target.includes("api.tosspayments.com")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ status: "DONE", orderId, totalAmount: 1000, paymentKey: "pk_wh_1" })
        };
      }
      return origFetch(url, opts);
    };
    const whRes = await origFetch(server.base + "/api/payments/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "super_strong_webhook_secret_123"
      },
      body: JSON.stringify({ data: { paymentKey: "pk_wh_1" } })
    });
    assert.equal(whRes.status, 200);
    assert.equal(cancelCalled, true, "Toss cancel API must be called on webhook amount mismatch");
    assert.match(cancelReason, /불일치/);
    const order = await db.findOrderByNumber(orderId);
    assert.equal(order.status, "READY");
  } finally {
    global.fetch = origFetch;
    settings.TOSS_SECRET_KEY = prevSecret;
    if (prevWebhook === undefined) delete process.env.TOSS_WEBHOOK_SECRET;
    else process.env.TOSS_WEBHOOK_SECRET = prevWebhook;
    await server.stop();
  }
});

test("P0-4: payments/fail and payments/prepare block IDOR on another user's order", async () => {
  const prevClient = settings.TOSS_CLIENT_KEY;
  const prevSecret = settings.TOSS_SECRET_KEY;
  settings.TOSS_CLIENT_KEY = "test_ck_dummy_client_key";
  settings.TOSS_SECRET_KEY = "test_sk_dummy_secret_key";
  const server = await start();
  try {
    await seedCatalogProduct(30000, 10);
    const owner = await createAndLoginUser(server, { email: "owner-idor@example.com", phone: "01077770005" });
    const attackerRes = await signup(server, { email: "attacker-idor@example.com", phone: "01077770006" });
    assert.equal(attackerRes.status, 200, JSON.stringify(attackerRes.data));
    const attacker = { token: attackerRes.data.token };

    const pre = await request(server.base, "POST", "/orders/create-preorder/", {
      token: owner.token,
      body: {
        items: [{ id: "walker-frame", qty: 1 }],
        recipient_name: "원소유자",
        recipient_phone: "01077770005",
        address: "서울시 강남구 테헤란로 1"
      }
    });
    assert.equal(pre.status, 200, JSON.stringify(pre.data));
    const orderId = pre.data.order_id;

    // Anonymous /fail -> 401
    const anonFail = await request(server.base, "POST", "/api/payments/fail", { body: { orderId } });
    assert.equal(anonFail.status, 401);

    // Attacker /fail -> 403
    const attackerFail = await request(server.base, "POST", "/api/payments/fail", {
      token: attacker.token,
      body: { orderId }
    });
    assert.equal(attackerFail.status, 403);

    // Attacker /prepare trying to overwrite owner's order -> 403
    const attackerPrepare = await request(server.base, "POST", "/api/payments/prepare", {
      token: attacker.token,
      body: {
        order_id: orderId,
        name: "공격자",
        phone: "01077770006",
        address: "서울시 공격구 999",
        items: [{ id: "walker-frame", qty: 1 }]
      }
    });
    assert.equal(attackerPrepare.status, 403);

    const untouched = await db.findOrderByNumber(orderId);
    assert.equal(untouched.status, "READY");

    // Owner /fail -> 200 and cancels own order
    const ownerFail = await request(server.base, "POST", "/api/payments/fail", {
      token: owner.token,
      body: { orderId }
    });
    assert.equal(ownerFail.status, 200);
    const cancelled = await db.findOrderByNumber(orderId);
    assert.equal(cancelled.status, "CANCELLED");
  } finally {
    settings.TOSS_CLIENT_KEY = prevClient;
    settings.TOSS_SECRET_KEY = prevSecret;
    await server.stop();
  }
});

test("P0-3: frontend app.js escapes query param and product fields against XSS", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8");
  assert.ok(src.includes('value="${esc(getParam("q") || "")}"'), "header search input must escape q param");
  assert.ok(!src.includes('value="${getParam("q") || ""}"'), "unescaped q param must not remain");
  assert.ok(src.includes("function safeUrl("), "safeUrl helper must be defined");
  assert.ok(src.includes("<h1>${esc(p.name)}</h1>"), "product title must be escaped");
  assert.ok(src.includes("<p>${esc(p.desc)}</p>"), "product description must be escaped");
});
