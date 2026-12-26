const INVALID_CERTS_MODE = "accept_invalid_certs";

function parseRelaxedTlsFlag(value) {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error("DB_SSL_ACCEPT_INVALID_CERTS must be either true or false.");
}

export function resolveDatabaseTls(rawUrl, env = process.env) {
  const url = new URL(rawUrl);
  const allowInvalidCertificates = parseRelaxedTlsFlag(env.DB_SSL_ACCEPT_INVALID_CERTS);
  const sslMode = (url.searchParams.get("ssl-mode") || url.searchParams.get("sslmode") || "").toLowerCase();
  const sslAccept = (url.searchParams.get("sslaccept") || "").toLowerCase();

  if (sslAccept && sslAccept !== "strict" && sslAccept !== INVALID_CERTS_MODE) {
    throw new Error("DATABASE_URL sslaccept must be strict or accept_invalid_certs.");
  }
  if (sslAccept === INVALID_CERTS_MODE) {
    throw new Error("Remove sslaccept=accept_invalid_certs from DATABASE_URL; use DB_SSL_ACCEPT_INVALID_CERTS=true for development only.");
  }
  if (allowInvalidCertificates && env.NODE_ENV !== "development") {
    throw new Error("DB_SSL_ACCEPT_INVALID_CERTS=true is allowed only when NODE_ENV=development.");
  }
  if (allowInvalidCertificates && sslAccept === "strict") {
    throw new Error("DATABASE_URL sslaccept=strict conflicts with DB_SSL_ACCEPT_INVALID_CERTS=true.");
  }

  const urlRequestsTls = ["required", "require"].includes(sslMode) || Boolean(sslAccept);
  if (env.NODE_ENV === "production" && !urlRequestsTls) {
    throw new Error("Production DATABASE_URL must request TLS (ssl-mode=REQUIRED).");
  }

  return {
    url,
    enabled: urlRequestsTls || allowInvalidCertificates,
    allowInvalidCertificates,
    rejectUnauthorized: !allowInvalidCertificates,
  };
}

export function normalizePrismaDatabaseUrl(rawUrl, env = process.env) {
  const tls = resolveDatabaseTls(rawUrl, env);
  if (!tls.enabled) return tls.url.toString();

  tls.url.searchParams.delete("ssl-mode");
  tls.url.searchParams.set("sslmode", "require");
  tls.url.searchParams.set("sslaccept", tls.allowInvalidCertificates ? INVALID_CERTS_MODE : "strict");
  return tls.url.toString();
}
