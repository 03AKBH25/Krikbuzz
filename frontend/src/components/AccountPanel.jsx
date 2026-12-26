import { useState } from "react";

export function AccountPanel({ auth }) {
  const [mode, setMode] = useState("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const credentials = { email, password };
      if (mode === "register") await auth.register({ ...credentials, name });
      else await auth.login(credentials);
      setPassword("");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setError(null);
    try { await auth.logout(); }
    catch (requestError) { setError(requestError.message); }
    finally { setBusy(false); }
  }

  if (auth.loading) return <span className="account-loading">Checking account…</span>;
  if (auth.user) {
    return (
      <div className="account-signed-in">
        <span className="account-avatar" aria-hidden="true">{auth.user.name.slice(0, 1).toUpperCase()}</span>
        <span className="account-name">{auth.user.name}</span>
        <button type="button" onClick={logout} disabled={busy} className="account-signout">{busy ? "Signing out" : "Sign out"}</button>
        {error && <span className="account-inline-error" role="alert">{error}</span>}
      </div>
    );
  }

  return (
    <details className="account-control">
      <summary><span className="account-avatar account-avatar-empty" aria-hidden="true">↗</span><span>{busy ? "Please wait" : "Sign in"}</span></summary>
      <form className="account-popover" onSubmit={submit}>
        <div className="account-popover-heading">
          <div><p className="eyebrow">YOUR KRIKBUZZ ACCOUNT</p><h2>{mode === "login" ? "Welcome back" : "Create account"}</h2></div>
          <button type="button" className="account-mode-switch" onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(null); }}>{mode === "login" ? "Register" : "Sign in"}</button>
        </div>
        {mode === "register" && <label className="form-field">Display name<input required minLength={2} maxLength={120} value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" /></label>}
        <label className="form-field">Email<input required type="email" maxLength={255} value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" /></label>
        <label className="form-field">Password<input required type="password" minLength={mode === "register" ? 12 : 1} maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} autoComplete={mode === "login" ? "current-password" : "new-password"} /></label>
        {mode === "register" && <p className="auth-hint">Use at least 12 characters. Your password is stored as a salted hash.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {auth.error && !error && <p className="form-error" role="status">{auth.error}</p>}
        <button type="submit" className="account-submit" disabled={busy}>{busy ? "Please wait…" : mode === "login" ? "Sign in" : "Create account"}</button>
      </form>
    </details>
  );
}
