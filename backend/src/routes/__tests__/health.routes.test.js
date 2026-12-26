import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createApp } from "../../app.js";

test("configured health check reports dependency outages without leaking internal errors", async () => {
  let available = true;
  const server = http.createServer(createApp({
    healthCheck: async () => {
      if (!available) throw new Error("private database connection detail");
    },
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/health`;
  try {
    const healthy = await fetch(url);
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { status: "ok" });

    available = false;
    const unavailable = await fetch(url);
    const payload = await unavailable.json();
    assert.equal(unavailable.status, 503);
    assert.equal(payload.error.code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(JSON.stringify(payload).includes("private database"), false);

    const crossOriginMutation = await fetch(url, { method: "POST", headers: { Origin: "https://attacker.example" } });
    assert.equal(crossOriginMutation.status, 403);
    assert.equal((await crossOriginMutation.json()).error.code, "ORIGIN_NOT_ALLOWED");

    const crossSiteMutation = await fetch(url, { method: "POST", headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(crossSiteMutation.status, 403);
    assert.equal((await crossSiteMutation.json()).error.code, "ORIGIN_NOT_ALLOWED");
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("generic HTTP errors do not echo request URLs or parser internals", async () => {
  const server = http.createServer(createApp());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const missing = await fetch(`${baseUrl}/missing?token=private-value`);
    assert.equal(missing.status, 404);
    assert.equal(JSON.stringify(await missing.json()).includes("private-value"), false);

    const malformed = await fetch(`${baseUrl}/api/unknown`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"password":"private-value",}',
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: "Request body must be valid JSON." });
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("reverse proxy trust is explicit and bounded", () => {
  const previous = process.env.TRUST_PROXY_HOPS;
  try {
    process.env.TRUST_PROXY_HOPS = "1";
    assert.equal(createApp().get("trust proxy"), 1);
    process.env.TRUST_PROXY_HOPS = "9";
    assert.throws(() => createApp(), /TRUST_PROXY_HOPS must be an integer from 0 to 8/);
  } finally {
    if (previous === undefined) delete process.env.TRUST_PROXY_HOPS;
    else process.env.TRUST_PROXY_HOPS = previous;
  }
});
