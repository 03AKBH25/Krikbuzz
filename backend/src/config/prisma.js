import "dotenv/config";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";
import { resolveDatabaseTls } from "./databaseTls.js";

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL is not set. Add your MySQL connection string to backend/.env before using Prisma."
  );
}

function buildAdapterConfig(rawUrl) {
  const url = new URL(rawUrl);
  const tls = resolveDatabaseTls(rawUrl);

  const connectionLimit = process.env.DB_CONNECTION_LIMIT === undefined ? 5 : Number(process.env.DB_CONNECTION_LIMIT);
  const connectTimeout = process.env.DB_CONNECT_TIMEOUT_MS === undefined ? 10000 : Number(process.env.DB_CONNECT_TIMEOUT_MS);
  if (!Number.isInteger(connectionLimit) || connectionLimit < 1 || connectionLimit > 100) {
    throw new Error("DB_CONNECTION_LIMIT must be an integer from 1 to 100.");
  }
  if (!Number.isInteger(connectTimeout) || connectTimeout < 1000 || connectTimeout > 120000) {
    throw new Error("DB_CONNECT_TIMEOUT_MS must be an integer from 1000 to 120000.");
  }
  const config = {
    host: url.hostname,
    port: url.port ? Number(url.port) : 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.replace(/^\//, ""),
    connectionLimit,
    connectTimeout,
  };

  // The explicit development flag relaxes certificate verification only;
  // setting `ssl` still encrypts the MySQL connection.
  if (tls.enabled) {
    config.ssl = { rejectUnauthorized: tls.rejectUnauthorized };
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
