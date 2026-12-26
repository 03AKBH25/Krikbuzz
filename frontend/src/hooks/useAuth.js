import { useEffect, useState } from "react";
import { authApi } from "../lib/api.js";

export function useAuth() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    authApi.me().then((result) => {
      if (active) setUser(result.user ?? null);
    }).catch((requestError) => {
      if (active) setError(requestError.message);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  async function login(credentials) {
    setError(null);
    const result = await authApi.login(credentials);
    setUser(result.user);
    return result.user;
  }

  async function register(account) {
    setError(null);
    const result = await authApi.register(account);
    setUser(result.user);
    return result.user;
  }

  async function logout() {
    await authApi.logout();
    setUser(null);
  }

  return { user, loading, error, login, register, logout };
}
