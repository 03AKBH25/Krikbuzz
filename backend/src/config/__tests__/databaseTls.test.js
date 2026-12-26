import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizePrismaDatabaseUrl, resolveDatabaseTls } from "../databaseTls.js";

const databaseUrl = "mysql://dev%40user:private%40password@mysql.example.test:3307/defaultdb?ssl-mode=REQUIRED";

test("relaxed development TLS keeps encryption and skips certificate verification for Prisma CLI and adapter", () => {
  const env = { NODE_ENV: "development", DB_SSL_ACCEPT_INVALID_CERTS: "true" };
  const tls = resolveDatabaseTls(databaseUrl, env);
  const cliUrl = new URL(normalizePrismaDatabaseUrl(databaseUrl, env));

  assert.equal(tls.enabled, true);
  assert.equal(tls.allowInvalidCertificates, true);
  assert.equal(tls.rejectUnauthorized, false);
  assert.equal(cliUrl.searchParams.get("sslmode"), "require");
  assert.equal(cliUrl.searchParams.get("sslaccept"), "accept_invalid_certs");
  assert.equal(cliUrl.hostname, "mysql.example.test");
  assert.equal(cliUrl.port, "3307");
  assert.equal(cliUrl.pathname, "/defaultdb");
  assert.equal(decodeURIComponent(cliUrl.username), "dev@user");
  assert.equal(decodeURIComponent(cliUrl.password), "private@password");
});

test("relaxed certificate verification fails outside explicit development", () => {
  const databaseUrlWithoutTls = "mysql://user:password@mysql.example.test:3307/defaultdb";
  for (const nodeEnv of ["production", "test", undefined]) {
    assert.throws(
      () => resolveDatabaseTls(databaseUrlWithoutTls, { NODE_ENV: nodeEnv, DB_SSL_ACCEPT_INVALID_CERTS: "true" }),
      /allowed only when NODE_ENV=development/,
    );
  }
  assert.throws(
    () => normalizePrismaDatabaseUrl(databaseUrlWithoutTls, { NODE_ENV: "production", DB_SSL_ACCEPT_INVALID_CERTS: "true" }),
    /allowed only when NODE_ENV=development/,
  );
});

test("production keeps strict TLS and requires encryption", () => {
  const tls = resolveDatabaseTls(databaseUrl, { NODE_ENV: "production", DB_SSL_ACCEPT_INVALID_CERTS: "false" });
  const cliUrl = new URL(normalizePrismaDatabaseUrl(databaseUrl, { NODE_ENV: "production" }));

  assert.equal(tls.enabled, true);
  assert.equal(tls.allowInvalidCertificates, false);
  assert.equal(tls.rejectUnauthorized, true);
  assert.equal(cliUrl.searchParams.get("sslaccept"), "strict");
  assert.throws(
    () => resolveDatabaseTls("mysql://user:password@mysql.example.test/defaultdb", { NODE_ENV: "production" }),
    /Production DATABASE_URL must request TLS/,
  );
});

test("certificate relaxation cannot be duplicated in DATABASE_URL", () => {
  const conflicting = "mysql://user:password@mysql.example.test/defaultdb?ssl-mode=REQUIRED&sslaccept=accept_invalid_certs";
  assert.throws(
    () => resolveDatabaseTls(conflicting, { NODE_ENV: "development", DB_SSL_ACCEPT_INVALID_CERTS: "true" }),
    /Remove sslaccept=accept_invalid_certs from DATABASE_URL/,
  );
});
