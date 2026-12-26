export function LoadingState() {
  return (
    <section className="loading-card" aria-live="polite" aria-busy="true">
      <span className="loading-spinner" aria-hidden="true" />
      <div>
        <h2>Opening the scorebook</h2>
        <p>Loading the latest persisted match snapshot and recent deliveries.</p>
      </div>
      <div className="loading-score-lines" aria-hidden="true"><i /><i /><i /></div>
    </section>
  );
}

export function ErrorState({ error, matchId, onRetry }) {
  const isMissing = error?.status === 404 || error?.code === "MATCH_NOT_FOUND";
  return (
    <section className="message-card error-card" role="alert">
      <span className="message-icon" aria-hidden="true">!</span>
      <div className="message-copy">
        <p className="eyebrow">{isMissing ? "MATCH NOT FOUND" : "SCOREBOARD UNAVAILABLE"}</p>
        <h2>{isMissing ? `No match named “${matchId}”` : "We couldn’t load this match"}</h2>
        <p>{error?.message || "Please try again in a moment."}</p>
        <button className="secondary-button" type="button" onClick={onRetry}>Try again</button>
      </div>
    </section>
  );
}
