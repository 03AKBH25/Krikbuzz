import "dotenv/config";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL is not set. Add your MySQL connection string to backend/.env before using Prisma."
  );
}

function buildAdapterConfig(rawUrl) {
  const url = new URL(rawUrl);
  const sslMode = (
    url.searchParams.get("ssl-mode") ||
    url.searchParams.get("sslmode") ||
    ""
  ).toLowerCase();
  const sslAccept = (url.searchParams.get("sslaccept") || "").toLowerCase();

  const config = {
    host: url.hostname,
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\//, ""),
    connectionLimit: 5,
    connectTimeout: 10000,
  };

  // Enable TLS when requested via URL params; use strict verification only when explicitly configured.
  if (sslMode === "required" || sslMode === "require" || sslAccept) {
    config.ssl = {
      rejectUnauthorized: sslAccept === "strict",
    };
  }

  return config;
}

const globalForPrisma = globalThis;

function createPrismaClient() {
  const adapter = new PrismaMariaDb(buildAdapterConfig(databaseUrl));
  return new PrismaClient({ adapter });
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export default prisma;
