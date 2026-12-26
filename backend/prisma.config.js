import "dotenv/config";
import { defineConfig, env } from "prisma/config";
import { normalizePrismaDatabaseUrl } from "./src/config/databaseTls.js";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: normalizePrismaDatabaseUrl(env("DATABASE_URL")),
  },
});
