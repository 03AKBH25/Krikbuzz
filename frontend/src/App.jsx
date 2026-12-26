import { useEffect, useState } from "react";
import { getMatchCenter } from "./lib/api.js";
import { MatchDashboard } from "./components/MatchDashboard.jsx";
import { ErrorState, LoadingState } from "./components/States.jsx";
import { AccountPanel } from "./components/AccountPanel.jsx";
import { useAuth } from "./hooks/useAuth.js";
import "./App.css";

export default function App() {
  const [matchInput, setMatchInput] = useState("demo");
  const [matchId, setMatchId] = useState("demo");
  const [matchCenter, setMatchCenter] = useState(null);
  const [requestState, setRequestState] = useState({ status: "loading", error: null });
  const [refreshKey, setRefreshKey] = useState(0);
  const auth = useAuth();

  useEffect(() => {
    const controller = new AbortController();
    setRequestState({ status: "loading", error: null });

    getMatchCenter(matchId, { signal: controller.signal })
      .then((data) => {
        setMatchCenter(data);
        setRequestState({ status: "ready", error: null });
      })
      .catch((error) => {
        if (error.name === "AbortError") return;
        setMatchCenter(null);
        setRequestState({ status: "error", error });
      });

    return () => controller.abort();
  }, [matchId, refreshKey]);

  function submitMatch(event) {
    event.preventDefault();
    const nextMatchId = matchInput.trim();
    if (!nextMatchId) return;
    if (nextMatchId === matchId) setRefreshKey((value) => value + 1);
    else setMatchId(nextMatchId);
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#main" aria-label="Krikbuzz Live home">
          <span className="brand-mark" aria-hidden="true">K</span>
          <span className="brand-wordmark">Krikbuzz<span>LIVE</span></span>
        </a>
        <div className="topbar-right">
          <span className="edition-label">THE MATCH CENTRE</span>
          <span className="topbar-divider" aria-hidden="true" />
          <span className="snapshot-indicator"><span /> Persisted match data</span>
        </div>
        <AccountPanel auth={auth} />
      </header>

      <section className="intro-row" aria-label="Match centre">
        <div>
          <p className="eyebrow">CRICKET · LIVE COVERAGE</p>
          <h1>Match centre</h1>
          <p className="intro-copy">The score, the spell, every delivery that matters.</p>
        </div>
        <form className="match-picker" onSubmit={submitMatch}>
          <label htmlFor="match-id">Match ID</label>
          <div className="match-picker-control">
            <input
              id="match-id"
              value={matchInput}
              onChange={(event) => setMatchInput(event.target.value)}
              placeholder="Try demo"
              maxLength={64}
              autoComplete="off"
            />
            <button type="submit" disabled={!matchInput.trim() || requestState.status === "loading"}>
              {requestState.status === "loading" ? "Loading" : "Open match"}
            </button>
          </div>
        </form>
      </section>

      <div id="main" className="dashboard-content">
        {requestState.status === "loading" && <LoadingState />}
        {requestState.status === "error" && (
          <ErrorState error={requestState.error} matchId={matchId} onRetry={() => setRefreshKey((value) => value + 1)} />
        )}
        {requestState.status === "ready" && matchCenter && <MatchDashboard data={matchCenter} matchId={matchId} user={auth.user} />}
      </div>

      <footer className="site-footer">
        <span>Krikbuzz Live</span>
        <span>Score data from the persisted match snapshot</span>
      </footer>
    </main>
  );
}
