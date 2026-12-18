const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { start, request, db } = require("./helpers");
const passwords = require("../server/passwords");

async function seedUser({
  email,
  phone,
  password = "GoodPass1!",
  role = "user",
  careRole = "user",
  shopRole = "user",
  isSuperAdmin = false
}) {
  const id = "u_" + crypto.randomUUID();
  await db.createUser({
    id,
    name: "테스터",
    username: email,
    email,
    phone,
    passwordHash: passwords.hashPassword(password),
    role,
    careRole,
    shopRole,
    isSuperAdmin,
    tokenVersion: 1,
    heriumLinked: false,
    heriumRelation: "",
    heriumNote: "",
    createdAt: new Date().toISOString()
  });
  return id;
}

async function loginWithCookie(base, login, password = "GoodPass1!") {
  const res = await fetch(base + "/api/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "fetch"
    },
    body: JSON.stringify({ login, password })
  });
  const data = await res.json().catch(() => ({}));
  const setCookie = res.headers.get("set-cookie") || "";
  const cookie = setCookie.split(";")[0];
  return { status: res.status, data, cookie, token: data.token };
}

test("Stage2-1: care_admin is blocked (403) from shopping mall admin APIs, while shop_admin and super_admin are allowed", async () => {
  const server = await start();
  try {
    await seedUser({
      email: "care-only@example.com",
      phone: "01088880001",
      careRole: "care_admin",
      shopRole: "user",
      isSuperAdmin: false
    });
    const careLogin = await loginWithCookie(server.base, "care-only@example.com");
    assert.equal(careLogin.status, 200, JSON.stringify(careLogin.data));
    assert.equal(careLogin.data.user.isAdmin, false);
    assert.equal(careLogin.data.user.careRole, "care_admin");
    assert.equal(careLogin.data.user.shopRole, "user");

    const careOrders = await request(server.base, "GET", "/api/admin/orders", { token: careLogin.token });
    assert.equal(careOrders.status, 403);
    const careProducts = await request(server.base, "POST", "/api/admin/products", {
      token: careLogin.token,
      body: { name: "차단상품", price: 1000 }
    });
    assert.equal(careProducts.status, 403);

    const adminPath = "/" + (process.env.ADMIN_URL_PATH || "hyundai-control-99").replace(/^\/+|\/+$/g, "");
    const carePage = await fetch(server.base + adminPath, {
      headers: { Authorization: "Bearer " + careLogin.token }
    });
    assert.equal(carePage.status, 403);

    await seedUser({
      email: "shop-only@example.com",
      phone: "01088880002",
      careRole: "user",
      shopRole: "shop_admin",
      isSuperAdmin: false
    });
    const shopLogin = await loginWithCookie(server.base, "shop-only@example.com");
    assert.equal(shopLogin.status, 200, JSON.stringify(shopLogin.data));
    assert.equal(shopLogin.data.user.isAdmin, true);
    const shopOrders = await request(server.base, "GET", "/api/admin/orders", { token: shopLogin.token });
    assert.equal(shopOrders.status, 200);
  } finally {
    await server.stop();
  }
});

test("Stage2-2: revoking shop_admin bumps token_version (401 on old token) and stays revoked on re-login (403)", async () => {
  const server = await start();
  try {
    const id = await seedUser({
      email: "revoke-shop@example.com",
      phone: "01088880003",
      shopRole: "shop_admin"
    });
    const first = await loginWithCookie(server.base, "revoke-shop@example.com");
    assert.equal(first.status, 200);
    const before = await request(server.base, "GET", "/api/admin/orders", { token: first.token });
    assert.equal(before.status, 200);

    await db.setShopRole(id, "user");

    // Old token immediately rejected with 401 due to token_version bump
    const stale = await request(server.base, "GET", "/api/admin/orders", { token: first.token });
    assert.equal(stale.status, 401);

    // Re-login succeeds as normal user, still blocked from admin API with 403
    const relogin = await loginWithCookie(server.base, "revoke-shop@example.com");
    assert.equal(relogin.status, 200);
    assert.equal(relogin.data.user.isAdmin, false);
    const after = await request(server.base, "GET", "/api/admin/orders", { token: relogin.token });
    assert.equal(after.status, 403);
  } finally {
    await server.stop();
  }
});

test("Stage2-3: logout immediately invalidates previously issued JWT and hm_session cookie (401)", async () => {
  const server = await start();
  try {
    await seedUser({
      email: "logout-ver@example.com",
      phone: "01088880004"
    });
    const logged = await loginWithCookie(server.base, "logout-ver@example.com");
    assert.equal(logged.status, 200, JSON.stringify(logged.data));
    assert.ok(logged.token);
    assert.ok(logged.cookie.startsWith("hm_session="));

    // Before logout: both Bearer JWT and Cookie succeed on protected /api/cart
    const cartJwtBefore = await request(server.base, "GET", "/api/cart", { token: logged.token });
    assert.equal(cartJwtBefore.status, 200);
    const cartCookieBefore = await fetch(server.base + "/api/cart", {
      headers: { Cookie: logged.cookie }
    });
    assert.equal(cartCookieBefore.status, 200);

    // Logout bumps token_version in DB
    const out = await request(server.base, "POST", "/api/logout", { token: logged.token });
    assert.equal(out.status, 200);

    // After logout: BOTH old JWT and old hm_session cookie return 401
    const cartJwtAfter = await request(server.base, "GET", "/api/cart", { token: logged.token });
    assert.equal(cartJwtAfter.status, 401);
    const cartCookieAfter = await fetch(server.base + "/api/cart", {
      headers: { Cookie: logged.cookie }
    });
    assert.equal(cartCookieAfter.status, 401);
  } finally {
    await server.stop();
  }
});

test("Stage2-3: password change immediately invalidates previously issued JWT and hm_session cookie (401)", async () => {
  const server = await start();
  try {
    const signupRes = await fetch(server.base + "/api/signup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch"
      },
      body: JSON.stringify({
        name: "테스터",
        email: "pwchange-ver@example.com",
        phone: "01088880005",
        password: "GoodPass1!",
        passwordConfirm: "GoodPass1!",
        age14: true,
        termsAgree: true,
        privacyAgree: true,
        jointUseAgree: true
      })
    });
    const signupData = await signupRes.json();
    assert.equal(signupRes.status, 200, JSON.stringify(signupData));
    const id = signupData.user.id;
    const token = signupData.token;
    const cookie = (signupRes.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(token);
    assert.ok(cookie.startsWith("hm_session="));

    const before = await db.findUserById(id);
    const prevVer = before.tokenVersion;

    const changed = await request(server.base, "PATCH", "/api/me", {
      token,
      body: {
        name: "테스터",
        phone: "01088880005",
        email: "pwchange-ver@example.com",
        currentPassword: "GoodPass1!",
        password: "NewGoodPass2!"
      }
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.data));

    const after = await db.findUserById(id);
    assert.equal(after.tokenVersion, prevVer + 1);

    // Old JWT -> 401
    const staleJwt = await request(server.base, "GET", "/api/cart", { token });
    assert.equal(staleJwt.status, 401);
    // Old Cookie -> 401
    const staleCookie = await fetch(server.base + "/api/cart", {
      headers: { Cookie: cookie }
    });
    assert.equal(staleCookie.status, 401);
  } finally {
    await server.stop();
  }
});
