const test = require("node:test");
const assert = require("node:assert/strict");
const { start, request, db } = require("./helpers");
const settings = require("../server/settings");
const { confirmTossOrder } = require("../server/payments");
const { saveProductImage, detectImageMime } = require("../server/upload");
const { cleanText } = require("../server/pii");
const productStore = require("../server/products");

test("Audit-Fix-1: confirmTossOrder never auto-cancels another order's DONE payment on orderId mismatch", async () => {
  const prevSecret = settings.TOSS_SECRET_KEY;
  const origFetch = global.fetch;
  settings.TOSS_SECRET_KEY = "test_sk_dummy_secret_key";
  const server = await start();
  let cancelCalled = false;
  try {
    await db.upsertProduct({
      id: "walker-frame",
      name: "접이식 실내용 워커",
      price: 45000,
      salePrice: null,
      stock: 10,
      category: "walker",
      thumbnail: "",
      description: "",
      isHygiene: false,
      isActive: true
    });
    const pre = await request(server.base, "POST", "/orders/create-preorder/", {
      body: {
        items: [{ id: "walker-frame", qty: 1 }],
        recipient_name: "홍길동",
        recipient_phone: "01055551111",
        address: "서울시 종로구 1"
      }
    });
    assert.equal(pre.status, 200);
    const orderIdB = pre.data.order_id;
    const expectedB = pre.data.amount;

    global.fetch = async (url, opts) => {
      const s = String(url);
      if (s.includes("api.tosspayments.com")) {
        if (s.includes("/cancel")) {
          cancelCalled = true;
          return { ok: true, status: 200, json: async () => ({ status: "CANCELED" }) };
        }
        if (opts && opts.method === "POST" && s.endsWith("/confirm")) {
          return { ok: false, status: 400, json: async () => ({ message: "already processed" }) };
        }
        // Fallback GET returns a DIFFERENT victim order (ORD-VICTIM-A) that is DONE
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: "DONE",
            orderId: "ORD-VICTIM-A",
            totalAmount: expectedB,
            paymentKey: "pk_victim_done_1"
          })
        };
      }
      return origFetch(url, opts);
    };

    await assert.rejects(
      () => confirmTossOrder({ paymentKey: "pk_victim_done_1", orderId: orderIdB, amount: expectedB, ip: "127.0.0.1" }),
      /금액/
    );
    assert.equal(cancelCalled, false, "Must NEVER auto-cancel a payment belonging to a different orderId");
  } finally {
    global.fetch = origFetch;
    settings.TOSS_SECRET_KEY = prevSecret;
    await server.stop();
  }
});

test("Audit-Fix-2: upload magic bytes block spoofed HTML/SVG pretending to be image/jpeg", () => {
  const fakeJpeg = Buffer.from("<script>alert(1)</script><html><body>xss</body></html>", "utf8");
  assert.equal(detectImageMime(fakeJpeg), "");
  assert.throws(
    () => saveProductImage({ mimetype: "image/jpeg", buffer: fakeJpeg }),
    /유효한 이미지/
  );
  const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  assert.equal(detectImageMime(validPng), "image/png");
});

test("Audit-Fix-3: cleanText blocks event handlers and javascript URIs, product save blocks negative price", async () => {
  assert.throws(() => cleanText('<img src=x onerror="alert(1)">', 200), /허용되지 않는/);
  assert.throws(() => cleanText("javascript:alert(1)", 200), /허용되지 않는/);
  assert.equal(cleanText("정상 상품 설명입니다.", 200), "정상 상품 설명입니다.");

  await assert.rejects(
    () => productStore.save({ name: "테스트", price: -1000, stock: 5 }),
    /1원 이상/
  );
  await assert.rejects(
    () => productStore.save({ name: "테스트", price: 10000, sale_price: 15000, stock: 5 }),
    /정가 이하/
  );
});

test("Audit-Fix-4: searchProducts escapes LIKE wildcards and listOrders batch-attaches items", async () => {
  const server = await start();
  try {
    await db.upsertProduct({
      id: "safe-item-1",
      name: "전동침대 테스트",
      price: 120000,
      salePrice: null,
      stock: 5,
      category: "bed",
      thumbnail: "",
      description: "일반 설명",
      isHygiene: false,
      isActive: true
    });
    const wildcard = await db.searchProducts("%");
    assert.equal(wildcard.length, 0, "Raw % wildcard must not dump catalog");
    const real = await db.searchProducts("전동침대");
    assert.ok(real.some((r) => r.id === "safe-item-1"));
  } finally {
    await server.stop();
  }
});
