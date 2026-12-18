const test = require("node:test");
const assert = require("node:assert/strict");
const { start, request, db } = require("./helpers");

async function tokenFor(server, email, phone, role) {
  const created = await request(server.base, "POST", "/api/signup", {
    body: {
      name: "홍길동", email, phone,
      password: "GoodPass1!", passwordConfirm: "GoodPass1!",
      age14: true, termsAgree: true, privacyAgree: true, jointUseAgree: true
    }
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  if (role === "admin") await db.setUserRole(created.data.user.id, "admin");
  return created.data.token;
}

test("새 관리자 대시보드 API는 관리자만 쓸 수 있다", async () => {
  const server = await start();
  try {
    const member = await tokenFor(server, "dash-member@example.com", "01066660001", "user");
    for (const [method, path] of [["GET", "/api/admin/summary"], ["GET", "/api/admin/inquiries"], ["GET", "/api/admin/reviews"], ["DELETE", "/api/admin/reviews/x"]]) {
      assert.equal((await request(server.base, method, path)).status, 401, path);
      assert.equal((await request(server.base, method, path, { token: member })).status, 403, path);
    }
  } finally {
    await server.stop();
  }
});

test("관리자 첫 화면 숫자, 문의 목록, 후기 삭제가 동작한다", async () => {
  const server = await start();
  try {
    const admin = await tokenFor(server, "dash-admin@example.com", "01066660002", "admin");
    const member = await tokenFor(server, "dash-asker@example.com", "01066660003", "user");
    const products = await request(server.base, "GET", "/api/admin/products", { token: admin });
    assert.equal(products.status, 200);
    assert.ok(products.data.all.length >= products.data.products.length);
    assert.ok(products.data.categories.length > 0);
    const pid = products.data.products[0].id;

    const asked = await request(server.base, "POST", "/api/products/" + pid + "/inquiries", {
      token: member, body: { content: "배송은 언제 되나요?", is_secret: true }
    });
    assert.equal(asked.status, 200);

    let summary = await request(server.base, "GET", "/api/admin/summary", { token: admin });
    assert.equal(summary.status, 200);
    assert.equal(summary.data.counts.pendingInquiries, 1);
    assert.ok("toShip" in summary.data.counts && "lowStock" in summary.data.counts);

    const list = await request(server.base, "GET", "/api/admin/inquiries", { token: admin });
    assert.equal(list.data.inquiries.length, 1);
    const q = list.data.inquiries[0];
    assert.equal(q.content, "배송은 언제 되나요?");
    assert.ok(q.productName);

    await request(server.base, "POST", "/api/admin/inquiries/" + q.id + "/answer", { token: admin, body: { answer: "내일 출고됩니다." } });
    summary = await request(server.base, "GET", "/api/admin/summary", { token: admin });
    assert.equal(summary.data.counts.pendingInquiries, 0);

    await db.createProductReview({ productId: pid, userId: "u1", authorName: "김철수", rating: 4, content: "아주 좋아요 만족합니다" });
    const reviews = await request(server.base, "GET", "/api/admin/reviews", { token: admin });
    assert.equal(reviews.data.reviews.length, 1);
    const del = await request(server.base, "DELETE", "/api/admin/reviews/" + reviews.data.reviews[0].id, { token: admin });
    assert.equal(del.status, 200);
    const after = await request(server.base, "GET", "/api/admin/reviews", { token: admin });
    assert.equal(after.data.reviews.length, 0);
  } finally {
    await server.stop();
  }
});

test("관리자가 고친 가격과 새로 등록한 상품이 쇼핑몰과 결제 금액에 그대로 쓰인다", async () => {
  const server = await start();
  try {
    const admin = await tokenFor(server, "live-admin@example.com", "01066660011", "admin");
    const list = await request(server.base, "GET", "/api/admin/products", { token: admin });
    const target = list.data.products.find((p) => p.group === "uninsured") || list.data.products[0];

    // 기존 상품 이름·가격 변경
    const patched = await request(server.base, "PATCH", "/api/admin/products/" + target.id, {
      token: admin,
      body: { name: "이름 바꾼 상품", price: 50000, sale_price: 40000, stock: 5, category: target.category, is_active: true }
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));

    // 새 상품 등록: 분류가 없으면 거절, 있으면 등록
    const noCat = await request(server.base, "POST", "/api/admin/products", { token: admin, body: { name: "새 상품", price: 12000 } });
    assert.equal(noCat.status, 400);
    const created = await request(server.base, "POST", "/api/admin/products", {
      token: admin,
      body: { id: target.id, name: "관리자 등록 상품", price: 12000, stock: 7, category: target.category, is_active: true }
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const newId = created.data.product.id;
    assert.notEqual(newId, target.id, "기존 상품을 덮어쓰면 안 된다");

    const live = await fetch(server.base + "/js/catalog-live.js").then((r) => r.text());
    assert.ok(live.includes("이름 바꾼 상품"));
    assert.ok(live.includes("관리자 등록 상품"));

    const shop = await request(server.base, "GET", "/api/products");
    assert.ok(shop.data.products.some((p) => p.id === newId));
    const one = await request(server.base, "GET", "/api/products/" + encodeURIComponent(newId));
    assert.equal(one.status, 200);
    assert.equal(one.data.product.name, "관리자 등록 상품");

    // 판매중지하면 쇼핑몰 목록에서 빠지고 화면 스크립트에도 빠짐 표시
    await request(server.base, "PATCH", "/api/admin/products/" + encodeURIComponent(newId), {
      token: admin, body: { name: "관리자 등록 상품", price: 12000, stock: 7, category: target.category, is_active: false }
    });
    const shop2 = await request(server.base, "GET", "/api/products");
    assert.ok(!shop2.data.products.some((p) => p.id === newId));
    const sitemap = await fetch(server.base + "/sitemap.xml").then((r) => r.text());
    assert.ok(!sitemap.includes(encodeURIComponent(newId)));
  } finally {
    await server.stop();
  }
});

test("화면과 서버가 같은 결제 금액 계산을 쓴다", () => {
  const fs = require("fs");
  const vm = require("vm");
  const path = require("path");
  const c = vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "js", "data.js"), "utf8") + "\n({ payPrice, PRODUCTS, isWelfare })");
  const welfare = c.PRODUCTS.find((p) => c.isWelfare(p));
  const other = c.PRODUCTS.find((p) => !c.isWelfare(p));
  assert.equal(c.payPrice(Object.assign({}, welfare, { price: 100000, salePrice: 80000 })), 12000);
  assert.equal(c.payPrice(Object.assign({}, other, { price: 100000, salePrice: 80000 })), 80000);
  assert.equal(c.payPrice(Object.assign({}, other, { price: 100000, salePrice: null })), 100000);
  const app = fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8");
  assert.ok(!/copay\(p\.price\)/.test(app), "화면에서 할인가를 무시한 계산이 남아 있으면 안 된다");
});
