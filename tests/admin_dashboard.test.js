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
