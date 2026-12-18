const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { start, request, db } = require("./helpers");
const app = require("../server");
const passwords = require("../server/passwords");

async function seedCatalogProduct(price = 45000, stock = 25) {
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

async function createAndLoginUser(server, email, phone) {
  const id = "u_" + crypto.randomUUID();
  await db.createUser({
    id,
    name: "테스터",
    username: email,
    email,
    phone,
    passwordHash: passwords.hashPassword("GoodPass1!"),
    role: "user",
    careRole: "user",
    shopRole: "user",
    isSuperAdmin: false,
    tokenVersion: 1,
    heriumLinked: false,
    heriumRelation: "",
    heriumNote: "",
    createdAt: new Date().toISOString()
  });
  const login = await request(server.base, "POST", "/api/login", {
    body: { login: email, password: "GoodPass1!" }
  });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  return { id, token: login.data.token };
}

test("Stage3-1: signup enforces all 4 separated mandatory consents on the server", async () => {
  const server = await start();
  try {
    const baseBody = {
      name: "홍길동",
      email: "consent-test@example.com",
      phone: "01091110001",
      password: "GoodPass1!",
      passwordConfirm: "GoodPass1!",
      age14: true,
      termsAgree: true,
      privacyAgree: true,
      jointUseAgree: true
    };
    for (const missing of ["age14", "termsAgree", "privacyAgree", "jointUseAgree"]) {
      const body = Object.assign({}, baseBody, { [missing]: false });
      const res = await request(server.base, "POST", "/api/signup", { body });
      assert.equal(res.status, 400, `missing ${missing} must return 400`);
    }
    const ok = await request(server.base, "POST", "/api/signup", { body: baseBody });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
  } finally {
    await server.stop();
  }
});

test("Stage3-2: fail-closed production secrets, PG TLS rejectUnauthorized, and robots.txt/client admin path hiding", async () => {
  const valid32 = crypto.randomBytes(32).toString("base64");
  assert.throws(() => app.validateRequiredSecrets({ NODE_ENV: "production" }), /SESSION_SECRET/);
  assert.throws(() => app.validateRequiredSecrets({ NODE_ENV: "" }), /SESSION_SECRET/);
  assert.throws(
    () => app.validateRequiredSecrets({ NODE_ENV: "production", SESSION_SECRET: "a", JWT_SECRET: "b" }),
    /DATA_ENCRYPTION_KEY/
  );
  assert.doesNotThrow(() =>
    app.validateRequiredSecrets({
      NODE_ENV: "production",
      SESSION_SECRET: "prod-session-secret",
      JWT_SECRET: "prod-jwt-secret",
      DATA_ENCRYPTION_KEY: valid32
    })
  );
  assert.doesNotThrow(() => app.validateRequiredSecrets({ NODE_ENV: "development" }));

  const prodPg = db.buildPgPoolConfig("postgresql://u:p@ep.neon.tech/db", {
    NODE_ENV: "production",
    PG_SSL_REJECT_UNAUTHORIZED: "false"
  });
  assert.equal(prodPg.ssl.rejectUnauthorized, true, "production PG must always enforce TLS cert verification");

  const devPgInsecure = db.buildPgPoolConfig("postgresql://u:p@ep.neon.tech/db", {
    NODE_ENV: "development",
    PG_SSL_REJECT_UNAUTHORIZED: "false"
  });
  assert.equal(devPgInsecure.ssl.rejectUnauthorized, false);

  const server = await start();
  try {
    const robots = await fetch(server.base + "/robots.txt").then((r) => r.text());
    assert.ok(!robots.includes("hyundai-control-99"), "robots.txt must not expose obscured admin path");
  } finally {
    await server.stop();
  }

  const mypageHtml = fs.readFileSync(path.join(__dirname, "..", "mypage.html"), "utf8");
  const appJs = fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8");
  assert.ok(!mypageHtml.includes("/hyundai-control-99"), "mypage.html must not hardcode admin path");
  assert.ok(!appJs.includes("/hyundai-control-99"), "app.js must not hardcode admin path");
});

test("Stage3-3: payment_key UNIQUE constraint, buildItems duplicate merge & strict integer qty validation", async () => {
  const server = await start();
  try {
    await seedCatalogProduct(45000, 25);

    // Duplicate non-null payment_key rejected by DB UNIQUE index
    const o1 = { id: "o_pk_1", number: "ORD-PK-1", name: "홍길동", phone: "01091110002", total: 45000, items: [], createdAt: new Date().toISOString() };
    const o2 = { id: "o_pk_2", number: "ORD-PK-2", name: "홍길동", phone: "01091110002", total: 45000, items: [], createdAt: new Date().toISOString() };
    await db.createReadyOrder(o1, []);
    await db.createReadyOrder(o2, []);
    await db.finalizePaidOrder("ORD-PK-1", { paymentKey: "pk_unique_test_1", amount: 45000, method: "카드" });
    await assert.rejects(
      () => db.finalizePaidOrder("ORD-PK-2", { paymentKey: "pk_unique_test_1", amount: 45000, method: "카드" }),
      /UNIQUE/i
    );

    // POST /api/orders rejects negative, zero, float, and duplicate-sum > 20 quantities with 400
    const baseOrder = {
      type: "order",
      name: "홍길동",
      phone: "01091110003",
      address: "서울시 종로구 테스트로 1"
    };
    for (const badItems of [
      [{ id: "walker-frame", qty: 0 }],
      [{ id: "walker-frame", qty: -2 }],
      [{ id: "walker-frame", qty: 1.5 }],
      [{ id: "walker-frame", qty: 15 }, { id: "walker-frame", qty: 10 }]
    ]) {
      const res = await request(server.base, "POST", "/api/orders", {
        body: Object.assign({}, baseOrder, { items: badItems })
      });
      assert.equal(res.status, 400, `bad items ${JSON.stringify(badItems)} must return 400`);
    }

    // Valid duplicate product IDs merge cleanly (2 + 3 = 5)
    const merged = await request(server.base, "POST", "/api/orders", {
      body: Object.assign({}, baseOrder, {
        items: [{ id: "walker-frame", qty: 2 }, { id: "walker-frame", qty: 3 }]
      })
    });
    assert.equal(merged.status, 200, JSON.stringify(merged.data));
    const saved = await db.findOrderById(merged.data.order.id);
    assert.equal(saved.items.length, 1);
    assert.equal(saved.items[0].qty, 5);
  } finally {
    await server.stop();
  }
});

test("Stage3-3: PUT /api/cart enforces CSRF X-Requested-With header, product existence, integer qty, and max 50 items", async () => {
  const server = await start();
  try {
    await seedCatalogProduct(45000, 10);
    const user = await createAndLoginUser(server, "cart-s3@example.com", "01091110004");

    // Missing X-Requested-With header -> 403
    const noHeader = await fetch(server.base + "/api/cart", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + user.token
      },
      body: JSON.stringify({ items: [{ id: "walker-frame", qty: 1 }] })
    });
    assert.equal(noHeader.status, 403);

    // Non-existent product -> 400
    const badProduct = await request(server.base, "PUT", "/api/cart", {
      token: user.token,
      body: { items: [{ id: "does-not-exist-999", qty: 1 }] }
    });
    assert.equal(badProduct.status, 400);

    // Float qty -> 400
    const floatQty = await request(server.base, "PUT", "/api/cart", {
      token: user.token,
      body: { items: [{ id: "walker-frame", qty: 1.5 }] }
    });
    assert.equal(floatQty.status, 400);

    // > 50 items -> 400
    const tooManyItems = Array.from({ length: 51 }, () => ({ id: "walker-frame", qty: 1 }));
    const overLimit = await request(server.base, "PUT", "/api/cart", {
      token: user.token,
      body: { items: tooManyItems }
    });
    assert.equal(overLimit.status, 400);

    // Valid item -> 200
    const ok = await request(server.base, "PUT", "/api/cart", {
      token: user.token,
      body: { items: [{ id: "walker-frame", qty: 2 }] }
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.items.length, 1);
    assert.equal(ok.data.items[0].qty, 2);
  } finally {
    await server.stop();
  }
});

test("Stage3-4: asyncHandler catches async errors and external fetch timeouts / legal UI assets exist", async () => {
  let caught = null;
  const wrapped = app.asyncHandler(async () => {
    throw new Error("boom");
  });
  await wrapped({}, {}, (err) => {
    caught = err;
  });
  assert.ok(caught instanceof Error);
  assert.equal(caught.message, "boom");

  const paymentsSrc = fs.readFileSync(path.join(__dirname, "..", "server", "payments.js"), "utf8");
  const oauthSrc = fs.readFileSync(path.join(__dirname, "..", "server", "oauth.js"), "utf8");
  const checkoutHtml = fs.readFileSync(path.join(__dirname, "..", "checkout.html"), "utf8");
  const appJs = fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8");
  const privacyHtml = fs.readFileSync(path.join(__dirname, "..", "privacy.html"), "utf8");

  assert.ok(paymentsSrc.includes("AbortSignal.timeout(10000)"), "Toss fetch must set 10s timeout");
  assert.ok(oauthSrc.includes("AbortSignal.timeout(10000)"), "OAuth fetch must set 10s timeout");
  assert.ok(checkoutHtml.includes('href="/returns/"'), "checkout.html must link to /returns/");
  assert.ok(checkoutHtml.includes("checkout-hygiene-notice"), "checkout.html must have hygiene warning container");
  assert.ok(appJs.includes("checkoutState.isSubmitting"), "initCheckout must guard against double submit race");
  assert.ok(appJs.includes("shop_medical_sales_no") && appJs.includes("shop_hosting_provider"), "footer must include medical sales no and hosting provider");
  assert.ok(privacyHtml.includes("헤리움 케어센터"), "medicaldevice privacy.html must disclose joint use with Herium");
});
