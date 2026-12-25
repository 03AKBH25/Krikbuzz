import "dotenv/config";
import { defineConfig, env } from "prisma/config";

function normalizeMysqlUrl(rawUrl) {
  const url = new URL(rawUrl);
  const sslMode = url.searchParams.get("ssl-mode")?.toLowerCase();

  // Prisma's MySQL schema engine ignores `ssl-mode=REQUIRED` and uses `sslaccept`.
  // Map it only when the caller has not already specified `sslaccept` or `sslcert`.
  if (
    (sslMode === "required" || sslMode === "require") &&
    !url.searchParams.has("sslaccept") &&
    !url.searchParams.has("sslcert")
  ) {
    url.searchParams.delete("ssl-mode");
    url.searchParams.set("sslmode", "require");
    url.searchParams.set("sslaccept", "accept_invalid_certs");
  }

  return url.toString();
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: normalizeMysqlUrl(env("DATABASE_URL")),
  },
});
