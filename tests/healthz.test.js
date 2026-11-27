const test = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");

test("GET /healthz returns ok without needing JSON APIs", async () => {
  const server = await start();
  try {
    const res = await fetch(server.base + "/healthz");
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.equal(body, "ok");
  } finally {
    await server.stop();
  }
});
