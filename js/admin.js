/* 관리자 대시보드: 왼쪽 메뉴로 화면을 나눈 관리자 전용 페이지
   app.js의 공용 함수(api, esc, toast, won, statusLabel 등)를 그대로 씁니다. */
(function () {
  const state = {
    products: null,
    categories: [],
    orderStatus: "",
    qnaFilter: "PENDING",
    photos: []
  };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const fmtDate = (v) => String(v || "").replace("T", " ").slice(0, 16);
  const catName = (id) => {
    const found = state.categories.find((c) => c.id === id);
    return found ? found.name : (id || "-");
  };
  const fail = (err) => toast((err && err.message) || "불러오지 못했습니다.");

  /* ───────── 화면 전환 ───────── */
  const PAGES = {
    home: loadHome,
    orders: () => loadOrders(false),
    cancel: () => loadOrders(true),
    products: loadProducts,
    "product-edit": loadProductEdit,
    stock: loadStock,
    qna: loadQna,
    reviews: loadReviews,
    members: loadMembers,
    password: () => renderPasswordHelp(),
    company: loadCompany
  };

  function route() {
    const raw = (location.hash || "#home").slice(1);
    const [name, arg] = raw.split("/");
    const key = PAGES[name] ? name : "home";
    const pageKey = key === "cancel" ? "orders" : key;
    $$(".admin-page").forEach((el) => { el.hidden = el.getAttribute("data-page") !== pageKey; });
    const navKey = key === "product-edit" ? "products" : key;
    $$("[data-nav]").forEach((a) => {
      const on = a.getAttribute("data-nav") === navKey;
      a.classList.toggle("is-on", on);
      if (on) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    window.scrollTo(0, 0);
    Promise.resolve(PAGES[key](arg ? decodeURIComponent(arg) : "")).catch(fail);
  }

  /* ───────── 메뉴 숫자와 첫 화면 ───────── */
  async function loadSummary() {
    const data = await api("/api/admin/summary");
    const counts = data.counts || {};
    $$("[data-badge]").forEach((el) => {
      const n = Number(counts[el.getAttribute("data-badge")]) || 0;
      el.textContent = n > 99 ? "99+" : String(n);
      el.hidden = n === 0;
    });
    $$("[data-count]").forEach((el) => {
      const n = Number(counts[el.getAttribute("data-count")]) || 0;
      el.textContent = String(n);
      el.closest(".admin-card").classList.toggle("has-work", n > 0);
    });
    return data;
  }

  async function loadHome() {
    const data = await loadSummary();
    const box = $("#admin-recent-orders");
    const rows = data.recentOrders || [];
    box.innerHTML = rows.length
      ? `<ul class="admin-list">${rows.map((o) => `
          <li>
            <span class="admin-list-main"><b>${esc(o.firstItem || o.number)}</b>${o.itemCount > 1 ? ` 외 ${o.itemCount - 1}건` : ""}
              <small>${esc(o.number)} · ${esc(fmtDate(o.createdAt))}</small></span>
            <span>${won(o.total || 0)}</span>
            <span class="status-pill ${esc(statusClass(o.status))}">${esc(statusLabel(o.status))}</span>
          </li>`).join("")}</ul>`
      : `<p class="admin-empty">아직 주문이 없습니다.</p>`;
  }

  /* ───────── 주문·배송 / 취소 요청 ───────── */
  const ORDER_FILTERS = [
    ["", "전체"], ["PAID", "결제완료"], ["PREPARING", "배송준비중"], ["SHIPPING", "배송중"],
    ["DELIVERED", "배송완료"], ["CANCEL_REQUESTED", "취소요청"], ["CANCELLED", "취소완료"]
  ];

  function loadOrders(cancelOnly) {
    $("#admin-orders-title").textContent = cancelOnly ? "취소 요청" : "주문·배송";
    $("#admin-orders-help").textContent = cancelOnly
      ? "고객이 취소를 요청한 주문입니다. 승인하면 토스 결제가 환불되고 재고가 돌아옵니다."
      : "결제가 끝난 주문에 송장번호를 넣으면 배송중으로 바뀌고 고객에게 배송 조회가 열립니다.";
    const filter = $("#admin-order-status");
    filter.closest(".admin-toolbar").hidden = cancelOnly;
    if (!filter.dataset.ready) {
      filter.dataset.ready = "1";
      filter.innerHTML = ORDER_FILTERS.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
      filter.onchange = () => renderOrders().catch(fail);
    }
    state.orderStatus = cancelOnly ? "CANCEL_REQUESTED" : "";
    filter.value = "";
    bindOrderEvents();
    return renderOrders();
  }

  async function renderOrders() {
    const box = $("#admin-orders");
    const filter = $("#admin-order-status");
    const status = state.orderStatus === "CANCEL_REQUESTED" ? "CANCEL_REQUESTED" : filter.value;
    box.innerHTML = `<p class="muted">불러오는 중…</p>`;
    const data = await api("/api/admin/orders" + (status ? "?status=" + encodeURIComponent(status) : ""));
    const carriers = data.carriers && data.carriers.length ? data.carriers : SHIP_CARRIERS;
    const orders = data.orders || [];
    if (!orders.length) {
      box.innerHTML = `<p class="admin-empty">${status === "CANCEL_REQUESTED" ? "처리할 취소 요청이 없습니다." : "해당 주문이 없습니다."}</p>`;
      return;
    }
    box.innerHTML = orders.map((o) => orderCard(o, carriers)).join("");
  }

  function orderCard(o, carriers) {
    const items = (o.items || []).map((i) => `${esc(i.name)} × ${i.qty} <span class="muted">(${won(i.total || i.unit * i.qty || 0)})</span>`).join("<br>");
    const canShip = o.status === "PAID" || o.status === "PREPARING" || o.status === "SHIPPING";
    const carrierOpts = carriers.map((c) => `<option value="${esc(c.code)}" ${c.code === o.carrier ? "selected" : ""}>${esc(c.name)}</option>`).join("");
    const statusSelect = (canShip || o.status === "DELIVERED")
      ? `<label class="admin-inline">상태
          <select data-admin-status="${esc(o.id)}">
            ${["PAID", "PREPARING", "SHIPPING", "DELIVERED"].map((s) => `<option value="${s}" ${s === o.status ? "selected" : ""}>${statusLabel(s)}</option>`).join("")}
          </select>
        </label>` : "";
    const shipForm = canShip
      ? `<div class="admin-inline ship-fields" data-ship="${esc(o.id)}" ${o.status === "SHIPPING" ? "" : "hidden"}>
          <select data-carrier>${carrierOpts}</select>
          <input data-tracking placeholder="송장번호" value="${esc(o.trackingNumber || "")}" />
          <button class="btn btn-teal" type="button" data-ship-save="${esc(o.id)}">발송 저장</button>
        </div>` : "";
    const cancelBtns = o.status === "CANCEL_REQUESTED"
      ? `<div class="admin-inline">
          <button class="btn btn-teal" type="button" data-cancel-approve="${esc(o.id)}">취소 승인 (환불)</button>
          <input data-reject-reason placeholder="거절 사유" />
          <select data-restore>
            <option value="PREPARING">배송준비중으로 되돌리기</option>
            <option value="SHIPPING">배송중으로 되돌리기</option>
          </select>
          <button class="btn btn-outline" type="button" data-cancel-reject="${esc(o.id)}">취소 거절</button>
        </div>` : "";
    const directCancel = (o.status === "PAID" || o.status === "PREPARING")
      ? `<button class="btn btn-danger admin-direct-cancel" type="button" data-cancel-direct="${esc(o.id)}">직권 취소</button>` : "";
    return `<article class="admin-order">
      <div class="admin-order-top">
        <div><b>${esc(o.number)}</b> <span class="status-pill ${esc(statusClass(o.status))}">${esc(statusLabel(o.status))}</span></div>
        <small class="muted">${esc(fmtDate(o.createdAt))}</small>
      </div>
      <div class="admin-order-body">
        <div>
          <p class="admin-label">주문 상품</p>
          <p>${items || "상품 없음"}</p>
          <p><b>${won(o.total || 0)}</b>${o.shippingFee ? ` · 배송비 ${won(o.shippingFee)}` : " · 배송비 무료"}${o.paymentMethod ? " · " + esc(o.paymentMethod) : ""}</p>
        </div>
        <div>
          <p class="admin-label">받는 분</p>
          <p>${esc(o.recipientName || o.name || "")} · ${esc(o.recipientPhone || o.phone || "")}</p>
          <p class="muted">${o.postalCode ? `[${esc(o.postalCode)}] ` : ""}${esc(o.addressBasic || o.address || "")} ${esc(o.addressDetail || "")}</p>
          <p class="muted">주문자 ${esc(o.name || "")} · ${esc(o.phone || "")}</p>
          ${o.memo ? `<p class="muted">메모: ${esc(o.memo)}</p>` : ""}
        </div>
      </div>
      ${cancelReasonLine(o)}
      ${o.status !== "CANCELLED" && o.status !== "CANCELED" && o.cancelReason ? `<p class="muted">거절 사유: ${esc(o.cancelReason)}</p>` : ""}
      <div class="admin-order-actions">${statusSelect}${shipForm}${directCancel}</div>
      ${cancelBtns}
    </article>`;
  }

  function bindOrderEvents() {
    const box = $("#admin-orders");
    if (box.dataset.bound) return;
    box.dataset.bound = "1";
    const modal = $("#admin-cancel-modal");
    const cancelForm = $("#admin-cancel-form");
    const closeModal = () => { modal.hidden = true; };
    modal.addEventListener("click", (e) => { if (e.target.closest("[data-cancel-modal-close]")) closeModal(); });
    cancelForm.onsubmit = async (e) => {
      e.preventDefault();
      showFormError("#admin-cancel-error", "");
      if (!cancelForm.reason.value) return showFormError("#admin-cancel-error", "취소 사유를 선택해 주세요.");
      if (!confirm("이 주문의 결제를 환불하고 취소할까요?")) return;
      try {
        const result = await api("/api/admin/orders/" + encodeURIComponent(cancelForm.order_id.value) + "/cancel-direct", {
          method: "POST",
          body: JSON.stringify({ reason: cancelForm.reason.value, detailReason: cancelForm.detailReason.value })
        });
        toast(result.message || "취소와 환불을 마쳤습니다.");
        closeModal();
        await afterOrderChange();
      } catch (err) {
        showFormError("#admin-cancel-error", err.message);
      }
    };
    box.addEventListener("change", (e) => {
      const sel = e.target.closest("[data-admin-status]");
      if (!sel) return;
      const shipBox = sel.closest("article").querySelector("[data-ship]");
      if (sel.value === "SHIPPING") {
        if (shipBox) shipBox.hidden = false;
        return;
      }
      if (shipBox) shipBox.hidden = true;
      api("/api/orders/" + encodeURIComponent(sel.getAttribute("data-admin-status")), {
        method: "PATCH",
        body: JSON.stringify({ status: sel.value })
      }).then(() => { toast("상태를 바꿨습니다."); return afterOrderChange(); }).catch(fail);
    });
    box.addEventListener("click", async (e) => {
      const ship = e.target.closest("[data-ship-save]");
      const approve = e.target.closest("[data-cancel-approve]");
      const reject = e.target.closest("[data-cancel-reject]");
      const direct = e.target.closest("[data-cancel-direct]");
      try {
        if (direct) {
          cancelForm.reset();
          cancelForm.order_id.value = direct.getAttribute("data-cancel-direct");
          showFormError("#admin-cancel-error", "");
          modal.hidden = false;
          return;
        }
        if (ship) {
          const wrap = ship.closest("[data-ship]");
          const tracking = wrap.querySelector("[data-tracking]").value.trim();
          if (!tracking) return toast("송장번호를 입력해 주세요.");
          await api("/api/admin/orders/" + encodeURIComponent(ship.getAttribute("data-ship-save")) + "/ship", {
            method: "POST",
            body: JSON.stringify({ carrier: wrap.querySelector("[data-carrier]").value, tracking_number: tracking })
          });
          toast("발송 정보를 저장했습니다.");
          await afterOrderChange();
        }
        if (approve) {
          if (!confirm("토스 결제를 취소(환불)하고 재고를 되돌릴까요?")) return;
          await api("/api/admin/orders/" + encodeURIComponent(approve.getAttribute("data-cancel-approve")) + "/cancel/approve", { method: "POST", body: "{}" });
          toast("취소를 승인했습니다.");
          await afterOrderChange();
        }
        if (reject) {
          const card = reject.closest("article");
          await api("/api/admin/orders/" + encodeURIComponent(reject.getAttribute("data-cancel-reject")) + "/cancel/reject", {
            method: "POST",
            body: JSON.stringify({
              reason: card.querySelector("[data-reject-reason]").value,
              restore_status: card.querySelector("[data-restore]").value || "PREPARING"
            })
          });
          toast("취소 요청을 거절했습니다.");
          await afterOrderChange();
        }
      } catch (err) {
        fail(err);
      }
    });
  }

  async function afterOrderChange() {
    await renderOrders();
    loadSummary().catch(() => {});
  }

  /* ───────── 상품 ───────── */
  async function fetchProducts(force) {
    if (state.products && !force) return state.products;
    const data = await api("/api/admin/products");
    state.products = data.all || data.products || [];
    state.categories = data.categories || [];
    return state.products;
  }

  async function loadProducts() {
    await fetchProducts(true);
    const cat = $("#admin-product-cat");
    if (!cat.dataset.ready) {
      cat.dataset.ready = "1";
      cat.innerHTML = `<option value="">모든 분류</option>` + state.categories.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("");
      ["#admin-product-q", "#admin-product-cat", "#admin-product-inactive"].forEach((sel) => {
        $(sel).addEventListener("input", renderProductRows);
        $(sel).addEventListener("change", renderProductRows);
      });
    }
    renderProductRows();
  }

  function priceText(p) {
    if (p.salePrice) return `<s class="muted">${won(p.price)}</s><br>${won(p.salePrice)}`;
    return won(p.price || 0);
  }

  function renderProductRows() {
    const q = $("#admin-product-q").value.replace(/\s+/g, "").toLowerCase();
    const cat = $("#admin-product-cat").value;
    const onlyOff = $("#admin-product-inactive").checked;
    const rows = (state.products || []).filter((p) => {
      if (cat && p.category !== cat) return false;
      if (onlyOff && p.isActive !== false) return false;
      if (q && String(p.name || "").replace(/\s+/g, "").toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    const body = $("#admin-product-rows");
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="7" class="admin-empty">조건에 맞는 상품이 없습니다.</td></tr>`;
      return;
    }
    body.innerHTML = rows.map((p) => {
      const href = "#product-edit/" + encodeURIComponent(p.id);
      const hasStock = p.stock != null && p.stock !== "" && !Number.isNaN(Number(p.stock));
      const low = hasStock && Number(p.stock) <= 10;
      return `<tr>
        <td>${p.thumbnail ? `<img class="admin-thumb" src="${esc(p.thumbnail)}" alt="" loading="lazy">` : `<span class="admin-thumb is-none">사진 없음</span>`}</td>
        <td class="admin-ellipsis"><a href="${href}" title="${esc(p.name)}">${esc(p.name)}</a></td>
        <td>${esc(catName(p.category))}</td>
        <td>${priceText(p)}</td>
        <td class="${low ? "low-stock" : ""}">${hasStock ? Number(p.stock) + "개" : "-"}</td>
        <td>${p.isActive === false ? `<span class="admin-tag is-off">판매중지</span>` : `<span class="admin-tag is-on">판매중</span>`}</td>
        <td><a class="btn btn-outline admin-sm" href="${href}">수정</a></td>
      </tr>`;
    }).join("");
  }

  async function loadProductEdit(id) {
    const form = $("#product-form");
    await fetchProducts(false);
    const isNew = id === "new";
    const p = isNew
      ? { id: "", name: "", price: "", salePrice: "", stock: 0, category: "", desc: "", isHygiene: false, isActive: true, images: [] }
      : (state.products || []).find((x) => x.id === id);
    if (!p) {
      toast("상품을 찾을 수 없습니다.");
      location.hash = "#products";
      return;
    }
    const cat = form.category;
    cat.innerHTML = `<option value="">분류 선택</option>` + state.categories.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("");
    $("#admin-product-title").textContent = isNew ? "새 상품 등록" : p.name + " 수정";
    form.id.value = p.id;
    form.name.value = p.name || "";
    form.price.value = p.price || "";
    form.sale_price.value = p.salePrice || "";
    form.stock.value = Number(p.stock) || 0;
    cat.value = p.category || "";
    form.description.value = p.desc || "";
    form.is_hygiene_product.checked = Boolean(p.isHygiene);
    form.is_active.checked = p.isActive !== false;
    state.photos = (p.images && p.images.length ? p.images : (p.thumbnail ? [p.thumbnail] : [])).slice();
    showFormError("#admin-error", "");
    renderPhotos();
    bindProductForm();
  }

  function renderPhotos() {
    const box = $("#admin-photos");
    box.innerHTML = state.photos.length
      ? state.photos.map((url, i) => `
        <figure class="admin-photo ${i === 0 ? "is-main" : ""}">
          <img src="${esc(url)}" alt="">
          ${i === 0 ? `<figcaption>대표</figcaption>` : ""}
          <div class="admin-photo-btns">
            ${i === 0 ? "" : `<button type="button" data-photo-main="${i}">대표로</button>`}
            <button type="button" data-photo-del="${i}">빼기</button>
          </div>
        </figure>`).join("")
      : `<p class="admin-empty">등록된 사진이 없습니다.</p>`;
  }

  function addPhoto(url) {
    const clean = String(url || "").trim();
    if (!clean) return;
    if (!/^(https:\/\/|\/uploads\/|\/img\/|img\/)/.test(clean)) {
      toast("https:// 로 시작하는 사진 주소를 넣어 주세요.");
      return;
    }
    if (state.photos.indexOf(clean) < 0) state.photos.push(clean);
    renderPhotos();
  }

  async function uploadFile(file) {
    const body = new FormData();
    body.append("image", file);
    const res = await fetch("/api/admin/upload", {
      method: "POST",
      credentials: "include",
      headers: { "X-Requested-With": "fetch" },
      body
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "사진을 올리지 못했습니다.");
    return data.url;
  }

  function bindProductForm() {
    const form = $("#product-form");
    if (form.dataset.bound) return;
    form.dataset.bound = "1";
    $("#admin-photos").addEventListener("click", (e) => {
      const main = e.target.closest("[data-photo-main]");
      const del = e.target.closest("[data-photo-del]");
      if (main) {
        const i = Number(main.getAttribute("data-photo-main"));
        state.photos.unshift(state.photos.splice(i, 1)[0]);
        renderPhotos();
      }
      if (del) {
        state.photos.splice(Number(del.getAttribute("data-photo-del")), 1);
        renderPhotos();
      }
    });
    $("#admin-photo-file").addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = "";
      for (const file of files) {
        try {
          addPhoto(await uploadFile(file));
        } catch (err) {
          fail(err);
        }
      }
    });
    $("#admin-photo-url-add").addEventListener("click", () => {
      const input = $("#admin-photo-url");
      addPhoto(input.value);
      input.value = "";
    });
    form.onsubmit = async (e) => {
      e.preventDefault();
      showFormError("#admin-error", "");
      try {
        const isNew = !form.id.value;
        if (isNew && !form.category.value) return showFormError("#admin-error", "분류를 선택해 주세요.");
        await api(isNew ? "/api/admin/products" : "/api/admin/products/" + encodeURIComponent(form.id.value), {
          method: isNew ? "POST" : "PATCH",
          body: JSON.stringify({
            id: form.id.value || undefined,
            name: form.name.value,
            price: form.price.value,
            sale_price: form.sale_price.value,
            stock: form.stock.value,
            category: form.category.value,
            thumbnail_url: state.photos[0] || "",
            images: state.photos,
            description: form.description.value,
            is_hygiene_product: form.is_hygiene_product.checked,
            is_active: form.is_active.checked
          })
        });
        toast(isNew ? "새 상품을 등록했습니다. 쇼핑몰에 바로 나옵니다." : "상품을 저장했습니다.");
        state.products = null;
        loadSummary().catch(() => {});
        location.hash = "#products";
      } catch (err) {
        showFormError("#admin-error", err.message);
      }
    };
  }

  /* ───────── 재고 부족 ───────── */
  async function loadStock() {
    const list = (await fetchProducts(true)).filter((p) => p.isActive !== false && Number(p.stock) <= 10);
    const body = $("#admin-stock-rows");
    body.innerHTML = list.length
      ? list.sort((a, b) => Number(a.stock) - Number(b.stock)).map((p) => `<tr>
          <td><a href="#product-edit/${encodeURIComponent(p.id)}">${esc(p.name)}</a></td>
          <td><form class="admin-inline" data-stock-form="${esc(p.id)}">
            <input type="number" name="stock" min="0" value="${Number(p.stock) || 0}" aria-label="${esc(p.name)} 재고">
            <button class="btn btn-teal admin-sm" type="submit">저장</button>
          </form></td>
        </tr>`).join("")
      : `<tr><td colspan="2" class="admin-empty">재고가 10개 이하인 상품이 없습니다.</td></tr>`;
    if (body.dataset.bound) return;
    body.dataset.bound = "1";
    body.addEventListener("submit", async (e) => {
      const f = e.target.closest("[data-stock-form]");
      if (!f) return;
      e.preventDefault();
      const p = (state.products || []).find((x) => x.id === f.getAttribute("data-stock-form"));
      if (!p) return;
      try {
        await api("/api/admin/products/" + encodeURIComponent(p.id), {
          method: "PATCH",
          body: JSON.stringify({
            name: p.name, price: p.price, sale_price: p.salePrice || "", stock: f.stock.value,
            category: p.category, thumbnail_url: p.thumbnail || "", images: p.images || [],
            description: p.desc || "", is_hygiene_product: Boolean(p.isHygiene), is_active: p.isActive !== false
          })
        });
        toast("재고를 저장했습니다.");
        await loadStock();
        loadSummary().catch(() => {});
      } catch (err) {
        fail(err);
      }
    });
  }

  /* ───────── 상품 문의 ───────── */
  async function loadQna() {
    const tabs = $("#admin-qna-tabs");
    if (!tabs.dataset.bound) {
      tabs.dataset.bound = "1";
      tabs.addEventListener("click", (e) => {
        const b = e.target.closest("[data-qna-filter]");
        if (!b) return;
        state.qnaFilter = b.getAttribute("data-qna-filter");
        loadQna().catch(fail);
      });
      $("#admin-qna-list").addEventListener("submit", async (e) => {
        const f = e.target.closest("[data-qna-answer]");
        if (!f) return;
        e.preventDefault();
        try {
          await api("/api/admin/inquiries/" + encodeURIComponent(f.getAttribute("data-qna-answer")) + "/answer", {
            method: "POST",
            body: JSON.stringify({ answer: f.answer.value })
          });
          toast("답변을 저장했습니다.");
          await loadQna();
          loadSummary().catch(() => {});
        } catch (err) {
          fail(err);
        }
      });
    }
    $$("[data-qna-filter]").forEach((b) => b.classList.toggle("is-on", b.getAttribute("data-qna-filter") === state.qnaFilter));
    const data = await api("/api/admin/inquiries");
    const list = (data.inquiries || []).filter((q) => state.qnaFilter === "ALL" || q.status === "PENDING");
    $("#admin-qna-list").innerHTML = list.length
      ? list.map((q) => `<article class="admin-qna">
          <div class="admin-order-top">
            <div><a href="product-detail.html?id=${encodeURIComponent(q.productId)}" target="_blank" rel="noopener"><b>${esc(q.productName)}</b></a>
              ${q.isSecret ? `<span class="admin-tag">비밀글</span>` : ""}
              <span class="admin-tag ${q.status === "PENDING" ? "is-wait" : "is-on"}">${q.status === "PENDING" ? "답변 대기" : "답변 완료"}</span></div>
            <small class="muted">${esc(q.author)} · ${esc(fmtDate(q.createdAt))}</small>
          </div>
          <p class="admin-qna-q">${esc(q.content)}</p>
          <form class="admin-qna-form" data-qna-answer="${esc(q.id)}">
            <textarea name="answer" rows="3" required placeholder="답변을 적어 주세요">${esc(q.answer)}</textarea>
            <button class="btn btn-teal admin-sm" type="submit">${q.status === "PENDING" ? "답변 등록" : "답변 수정"}</button>
          </form>
        </article>`).join("")
      : `<p class="admin-empty">${state.qnaFilter === "PENDING" ? "답변을 기다리는 문의가 없습니다." : "문의가 없습니다."}</p>`;
  }

  /* ───────── 상품 후기 ───────── */
  async function loadReviews() {
    const box = $("#admin-review-list");
    const data = await api("/api/admin/reviews");
    const list = data.reviews || [];
    box.innerHTML = list.length
      ? list.map((r) => `<article class="admin-qna">
          <div class="admin-order-top">
            <div><a href="product-detail.html?id=${encodeURIComponent(r.productId)}" target="_blank" rel="noopener"><b>${esc(r.productName)}</b></a>
              <span class="admin-stars" aria-label="별점 ${r.rating}점">${starIcons(r.rating)}</span></div>
            <small class="muted">${esc(r.author)} · ${esc(fmtDate(r.createdAt))}</small>
          </div>
          ${r.optionText ? `<p class="muted">옵션: ${esc(r.optionText)}</p>` : ""}
          <p class="admin-qna-q">${esc(r.content)}</p>
          <div class="admin-form-actions"><button class="btn btn-danger admin-sm" type="button" data-review-del="${esc(r.id)}">삭제</button></div>
        </article>`).join("")
      : `<p class="admin-empty">아직 후기가 없습니다.</p>`;
    if (box.dataset.bound) return;
    box.dataset.bound = "1";
    box.addEventListener("click", async (e) => {
      const del = e.target.closest("[data-review-del]");
      if (!del) return;
      if (!confirm("이 후기를 삭제할까요? 되돌릴 수 없습니다.")) return;
      try {
        await api("/api/admin/reviews/" + encodeURIComponent(del.getAttribute("data-review-del")), { method: "DELETE" });
        toast("후기를 삭제했습니다.");
        await loadReviews();
      } catch (err) {
        fail(err);
      }
    });
  }

  /* ───────── 회원·구매액 ───────── */
  async function loadMembers() {
    const data = await api("/api/admin/members");
    const list = data.members || [];
    $("#admin-member-rows").innerHTML = list.length
      ? list.map((m) => `<tr>
          <td>${esc(m.name || "이름 없음")}</td>
          <td>${m.orders}건</td>
          <td><b>${won(m.total)}</b></td>
          <td>${esc(fmtDate(m.lastOrderAt).slice(0, 10))}</td>
        </tr>`).join("")
      : `<tr><td colspan="4" class="admin-empty">결제한 회원이 아직 없습니다.</td></tr>`;
  }

  /* ───────── 회사 정보 ───────── */
  async function loadCompany() {
    const form = $("#company-form");
    const data = await api("/api/admin/company").catch(() => ({ company: {} }));
    Object.keys(data.company || {}).forEach((key) => { if (form[key]) form[key].value = data.company[key]; });
    if (form.dataset.bound) return;
    form.dataset.bound = "1";
    form.onsubmit = async (e) => {
      e.preventDefault();
      const body = {};
      ["shop_company_name", "shop_owner", "shop_privacy_officer", "shop_biz_no", "shop_online_sales_no", "shop_medical_sales_no", "shop_phone", "shop_email", "shop_hosting_provider", "shop_address"].forEach((key) => {
        if (form[key]) body[key] = form[key].value;
      });
      try {
        await api("/api/admin/company", { method: "POST", body: JSON.stringify(body) });
        toast("회사 정보를 저장했습니다.");
      } catch (err) {
        toast(err.message || "회사 정보 저장에 실패했습니다.");
      }
    };
  }

  /* ───────── 로그인 ───────── */
  function showGate(msg) {
    $("#admin-dashboard").hidden = true;
    $("#admin-gate").hidden = false;
    if (msg) showFormError("#admin-login-error", msg);
    const form = $("#admin-login-form");
    if (form.dataset.bound) return;
    form.dataset.bound = "1";
    bindPasswordToggles(form);
    form.onsubmit = async (e) => {
      e.preventDefault();
      showFormError("#admin-login-error", "");
      try {
        const data = await api("/api/login", {
          method: "POST",
          body: JSON.stringify({ login: form.login.value, password: form.password.value })
        });
        if (data.token) try { localStorage.setItem("sso_access_token", data.token); } catch (_e) {}
        if (!isAdminUser(data.user)) {
          showFormError("#admin-login-error", "관리자 권한이 없는 계정입니다. 헤리움 관리자 계정으로 로그인해 주세요.");
          return;
        }
        location.reload();
      } catch (err) {
        showFormError("#admin-login-error", err.message);
      }
    };
  }

  function initAdmin() {
    apiMe().then((user) => {
      if (!isAdminUser(user)) {
        const next = location.pathname.replace(/^\//, "") || "admin.html";
        const link = $("#admin-login-page");
        if (link) link.href = "login.html?next=" + encodeURIComponent(next);
        showGate(user ? "관리자 권한이 없는 계정입니다. 헤리움 관리자 계정으로 다시 로그인해 주세요." : "");
        return;
      }
      $("#admin-gate").hidden = true;
      $("#admin-dashboard").hidden = false;
      $("#admin-logout").addEventListener("click", logout);
      window.addEventListener("hashchange", route);
      route();
      if ((location.hash || "#home") !== "#home") loadSummary().catch(() => {});
    }).catch(() => showGate("로그인 정보를 확인하지 못했습니다. 다시 로그인해 주세요."));
  }

  window.Oncare = Object.assign(window.Oncare || {}, { initAdmin });
})();
