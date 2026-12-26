import { useEffect, useRef, useState } from "react";
import { askMatchApi, leaderboardApi, predictionApi } from "../lib/api.js";
import { isCurrentMatchGeneration } from "../lib/matchGeneration.js";

const TABS = [["chat", "Fan chat"], ["predictions", "Predictions"], ["leaderboard", "Leaderboard"], ["ask", "Ask the Match"]];

function SignInPrompt({ feature }) {
  return <div className="feature-empty"><span className="feature-empty-mark" aria-hidden="true">↗</span><h3>Join the conversation</h3><p>Use the sign-in control above to access {feature}.</p></div>;
}

function ChatPanel({ chat, user, sendChatMessage }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  async function submit(event) {
    event.preventDefault();
    if (!text.trim() || sending) return;
    setSending(true); setError(null);
    try { await sendChatMessage(text.trim()); setText(""); }
    catch (requestError) { setError(requestError.message); }
    finally { setSending(false); }
  }
  return <div className="chat-panel">
    <div className="feature-panel-heading"><div><p className="eyebrow">MATCH CHAT</p><h3>Fans in the stands</h3></div><span className={`feature-live-dot chat-state-${chat.status}`} title={chat.status} /></div>
    <div className="chat-message-list" aria-live="polite">
      {chat.status === "connecting" && <p className="feature-loading">Loading match chat…</p>}
      {chat.messages.length === 0 && chat.status !== "connecting" && <p className="feature-empty-copy">No messages yet. Start the conversation.</p>}
      {chat.messages.map((message) => <article className="chat-message" key={message.id}><span className="chat-avatar" aria-hidden="true">{message.user?.name?.slice(0, 1).toUpperCase() || "F"}</span><div><div className="chat-message-meta"><strong>{message.user?.name || "Fan"}</strong><time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time></div><p>{message.text}</p></div></article>)}
    </div>
    {user ? <form className="chat-compose" onSubmit={submit}><input aria-label="Write a match chat message" value={text} maxLength={500} onChange={(event) => setText(event.target.value)} placeholder="Say something about the match…" /><button type="submit" disabled={!text.trim() || sending}>{sending ? "Sending" : "Send"}</button></form> : <p className="chat-signin-note">Sign in to send a message.</p>}
    {(error || chat.error) && <p className="feature-error" role="alert">{error || chat.error}</p>}
    <p className="feature-footnote">Messages are limited to 500 characters and rate-limited.</p>
  </div>;
}

function PredictionPanel({ matchId, snapshot, user }) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const currentOver = snapshot.currentInnings?.currentOver;
  const legalBalls = snapshot.currentInnings?.legalBalls;
  useEffect(() => {
    if (!user) { setLoading(false); return undefined; }
    const controller = new AbortController();
    setLoading(true);
    predictionApi.get(matchId, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      setStatus(result); setSelected(result.prediction?.bucket ?? null); setError(null);
    }).catch((requestError) => { if (!controller.signal.aborted) setError(requestError.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [matchId, snapshot.instanceId, snapshot.currentInningsNumber, currentOver, legalBalls, snapshot.lastSeq, user]);

  async function submit() {
    if (!selected || submitting) return;
    setSubmitting(true); setError(null);
    try { await predictionApi.submit(matchId, selected); setStatus(await predictionApi.get(matchId)); }
    catch (requestError) { setError(requestError.message); }
    finally { setSubmitting(false); }
  }
  if (!user) return <SignInPrompt feature="predictions" />;
  if (loading) return <p className="feature-loading">Loading your prediction card…</p>;
  return <div className="prediction-panel">
    <div className="feature-panel-heading"><div><p className="eyebrow">OVER {status?.overNumber ?? "—"} · INNINGS {status?.inningsNumber ?? "—"}</p><h3>How many runs this over?</h3></div><span className="prediction-points">{status?.totalPoints ?? 0}<small>PTS</small></span></div>
    <p className="prediction-rule">Pick this over’s total runs. Your pick locks with its first delivery; an exact bucket earns 10 points.</p>
    <div className="prediction-options" role="group" aria-label="Predicted runs in the over">{(status?.buckets ?? ["0-5", "6-10", "11+"]).map((bucket) => <button key={bucket} type="button" className={`prediction-option${selected === bucket ? " prediction-option-selected" : ""}`} aria-pressed={selected === bucket} disabled={!status?.cutoff?.open || Boolean(status?.prediction) || submitting} onClick={() => setSelected(bucket)}><strong>{bucket}</strong><span>runs</span></button>)}</div>
    <div className={`prediction-cutoff${status?.cutoff?.open ? " prediction-cutoff-open" : ""}`}><span className="cutoff-dot" />{status?.cutoff?.open ? "Open · locks at the first delivery" : status?.prediction ? `Your pick: ${status.prediction.bucket}${status.prediction.settled ? ` · ${status.prediction.points} points` : " · awaiting result"}` : "Closed · this over has started"}</div>
    {!status?.prediction && status?.cutoff?.open && <button type="button" className="feature-action prediction-submit" onClick={submit} disabled={!selected || submitting}>{submitting ? "Saving…" : "Lock in prediction"}</button>}
    {status?.history?.length > 0 && <div className="prediction-history"><div className="feature-subheading"><strong>Recent picks</strong><span>{status.totalPoints} total points</span></div>{status.history.slice(0, 5).map((pick) => <div className="prediction-history-row" key={pick.id}><span>{pick.teams?.join(" vs ") || pick.matchId} · Inn {pick.inningsNumber}, Ov {pick.overNumber}</span><strong>{pick.bucket}</strong><span className={pick.points ? "points-earned" : ""}>{pick.settled ? `${pick.points} pts` : "Pending"}</span></div>)}</div>}
    {error && <p className="feature-error" role="alert">{error}</p>}
  </div>;
}

function LeaderboardPanel({ user }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => { let active = true; setLoading(true); leaderboardApi.get().then((result) => { if (active) { setData(result); setError(null); } }).catch((requestError) => { if (active) setError(requestError.message); }).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, [refreshKey]);
  return <div className="leaderboard-panel">
    <div className="feature-panel-heading"><div><p className="eyebrow">SEASON TABLE</p><h3>Prediction leaderboard</h3></div><button type="button" className="leaderboard-refresh" onClick={() => setRefreshKey((value) => value + 1)} disabled={loading}>Refresh</button></div>
    {loading && <p className="feature-loading">Loading official rankings…</p>}{error && <p className="feature-error" role="alert">{error}</p>}
    {!loading && !error && !data?.rankings?.length && <div className="feature-empty-copy">The leaderboard will appear when predictions have been scored.</div>}
    {!loading && data?.rankings?.length > 0 && <div className="leaderboard-list"><div className="leaderboard-head"><span>RANK / FAN</span><span>POINTS</span></div>{data.rankings.map((entry) => <div className={`leaderboard-row${entry.userId === user?.id ? " leaderboard-row-you" : ""}`} key={entry.userId}><span className="rank-number">{String(entry.rank).padStart(2, "0")}</span><span className="rank-name">{entry.name}{entry.userId === user?.id && <small>YOU</small>}</span><strong>{entry.points}</strong></div>)}</div>}
    <p className="feature-footnote">Rankings and points are supplied by the backend.</p>
  </div>;
}

function AskMatchPanel({ matchId, snapshot }) {
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState(null);
  const [error, setError] = useState(null);
  const requestRef = useRef(null);
  useEffect(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    setQuestion("");
    setAsking(false);
    setAnswer(null);
    setError(null);
    return () => requestRef.current?.abort();
  }, [matchId, snapshot.instanceId, snapshot.generation]);
  async function submit(event) {
    event.preventDefault();
    if (!question.trim() || asking) return;
    const controller = new AbortController();
    requestRef.current?.abort();
    requestRef.current = controller;
    setAsking(true); setError(null); setAnswer(null);
    try {
      const result = await askMatchApi.ask(matchId, question.trim(), { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!isCurrentMatchGeneration(result, snapshot)) {
        setError("The match changed while preparing this answer. Please ask again.");
        return;
      }
      setAnswer(result);
    } catch (requestError) {
      if (requestError.name !== "AbortError" && !controller.signal.aborted) setError(requestError.message);
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null;
        setAsking(false);
      }
    }
  }
  return <div className="ask-panel">
    <div className="feature-panel-heading"><div><p className="eyebrow">AI MATCH EXPLAINER</p><h3>Ask the Match</h3></div><span className="ask-mark" aria-hidden="true">?</span></div>
    <p className="ask-context">Questions use the current persisted snapshot for <strong>{snapshot.teams?.teamA?.name} vs {snapshot.teams?.teamB?.name}</strong>, generation {snapshot.generation}.</p>
    <form className="ask-form" onSubmit={submit}><label htmlFor="match-question" className="sr-only">Ask a question about this match</label><textarea id="match-question" rows="3" maxLength={600} value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="Why did the required run rate change?" /><div className="ask-form-footer"><span>{question.length}/600</span><button className="feature-action" type="submit" disabled={!question.trim() || asking}>{asking ? "Thinking…" : "Ask"}</button></div></form>
    {asking && <p className="feature-loading" aria-live="polite">Checking the match context and preparing an answer…</p>}{error && <p className="feature-error" role="alert">{error}</p>}
    {isCurrentMatchGeneration(answer, snapshot) && <article className="ai-answer"><div><span>GENERATED ANSWER</span><span>{answer.model}</span></div><p>{answer.answer}</p><small>AI-generated analysis; the persisted scoreboard remains authoritative.</small></article>}
  </div>;
}

export function InteractiveFeatures({ matchId, snapshot, user, chat, sendChatMessage }) {
  const [activeTab, setActiveTab] = useState("chat");
  return <section className="features-card panel-card" aria-label="Match community and tools">
    <div className="feature-tabs" role="tablist" aria-label="Match features">{TABS.map(([id, label]) => <button type="button" role="tab" id={`tab-${id}`} aria-controls={`panel-${id}`} aria-selected={activeTab === id} className={activeTab === id ? "feature-tab feature-tab-active" : "feature-tab"} key={id} onClick={() => setActiveTab(id)}>{label}{id === "chat" && chat.messages.length > 0 && <span className="tab-count">{chat.messages.length}</span>}</button>)}</div>
    <div className="feature-tab-content" role="tabpanel" id={`panel-${activeTab}`} aria-labelledby={`tab-${activeTab}`}>
      {activeTab === "chat" && (user ? <ChatPanel chat={chat} user={user} sendChatMessage={sendChatMessage} /> : <SignInPrompt feature="fan chat" />)}
      {activeTab === "predictions" && (user ? <PredictionPanel matchId={matchId} snapshot={snapshot} user={user} /> : <SignInPrompt feature="predictions" />)}
      {activeTab === "leaderboard" && <LeaderboardPanel user={user} />}
      {activeTab === "ask" && (user ? <AskMatchPanel matchId={matchId} snapshot={snapshot} /> : <SignInPrompt feature="Ask the Match" />)}
    </div>
  </section>;
}
