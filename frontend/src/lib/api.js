const API_BASE_URL = import.meta.env.VITE_API_BASE_URL?.replace(/\/+$/, "");

export class ApiError extends Error {
  constructor(message, { status = 0, code = "API_ERROR" } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export async function requestJson(path, { signal, method = "GET", body } = {}) {
  if (!API_BASE_URL) {
    throw new ApiError("The backend URL is not configured. Set VITE_API_BASE_URL and restart Vite.", { code: "CONFIGURATION_ERROR" });
  }

  let response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      signal,
      method,
      credentials: "include",
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new ApiError("Could not reach the backend. Check that it is running and that the API URL is correct.", { code: "NETWORK_ERROR" });
  }

  if (response.status === 204) return null;
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ApiError(`The backend returned an unreadable response (HTTP ${response.status}).`, { status: response.status });
  }

  if (!response.ok) {
    const code = payload?.error?.code ?? "HTTP_ERROR";
    const serverMessage = payload?.error?.message;
    const message = response.status === 404
      ? "This match could not be found. Check the match ID and try again."
      : serverMessage || `The backend returned HTTP ${response.status}.`;
    throw new ApiError(message, { status: response.status, code });
  }

  return payload;
}

export async function getMatchCenter(matchId, { signal } = {}) {
  const encodedId = encodeURIComponent(matchId);
  const snapshot = await requestJson(`/api/matches/${encodedId}`, { signal });
  const since = Math.max(0, (snapshot.lastSeq ?? 0) - 24);
  const params = new URLSearchParams({ since: String(since), limit: "100", through: String(snapshot.lastSeq ?? 0) });
  // Pin replay to the snapshot's physical generation so a recycle between the
  // two requests cannot mix events from different matches.
  const events = await requestJson(`/api/matches/${encodeURIComponent(snapshot.instanceId)}/events?${params}`, { signal });
  return { snapshot, deliveries: events.events ?? [] };
}

export const authApi = {
  me: () => requestJson("/api/auth/me"),
  login: (credentials) => requestJson("/api/auth/login", { method: "POST", body: credentials }),
  register: (account) => requestJson("/api/auth/register", { method: "POST", body: account }),
  logout: () => requestJson("/api/auth/logout", { method: "POST", body: {} }),
};

export const predictionApi = {
  get: (matchId, { signal } = {}) => requestJson(`/api/matches/${encodeURIComponent(matchId)}/predictions`, { signal }),
  submit: (matchId, bucket) => requestJson(`/api/matches/${encodeURIComponent(matchId)}/predictions`, { method: "POST", body: { bucket } }),
};

export const chatApi = {
  getHistory: (matchId) => requestJson(`/api/matches/${encodeURIComponent(matchId)}/chat?limit=50`),
};

export const leaderboardApi = {
  get: () => requestJson("/api/leaderboard?limit=50"),
};

export const askMatchApi = {
  ask: (matchId, question, { signal } = {}) => requestJson(`/api/matches/${encodeURIComponent(matchId)}/ask`, { method: "POST", body: { question }, signal }),
};
