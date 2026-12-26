import { useMatchRealtime } from "../hooks/useMatchRealtime.js";
import { InteractiveFeatures } from "./InteractiveFeatures.jsx";

function initials(team) {
  return team?.shortName || team?.name?.split(/\s+/).map((part) => part[0]).join("").slice(0, 3).toUpperCase() || "—";
}

function formatRunRate(score, legalBalls, ballsPerOver) {
  if (!Number.isFinite(score) || !Number.isFinite(legalBalls) || legalBalls <= 0) return "—";
  return ((score / legalBalls) * ballsPerOver).toFixed(2);
}

function formatPlayerOvers(legalBalls, ballsPerOver) {
  return `${Math.floor(legalBalls / ballsPerOver)}.${legalBalls % ballsPerOver}`;
}

function statusLabel(status) {
  return status === "LIVE" ? "Live" : status === "COMPLETED" ? "Full time" : status?.toLowerCase().replace(/^./, (letter) => letter.toUpperCase()) || "Status unavailable";
}

function StatusPill({ status }) {
  return <span className={`status-pill status-pill-${String(status || "unknown").toLowerCase()}`}><i />{statusLabel(status)}</span>;
}

function TeamIdentity({ team, side }) {
  return (
    <div className={`team-identity team-identity-${side}`}>
      <span className={`team-crest crest-${side}`}>{initials(team)}</span>
      <span className="team-name">{team?.name || "Team unavailable"}</span>
    </div>
  );
}

function Scoreboard({ snapshot, innings, ballsPerOver }) {
  const batting = innings?.battingTeam;
  const bowling = innings?.bowlingTeam;
  const score = innings?.score ?? 0;
  const wickets = innings?.wickets ?? 0;
  const overs = innings?.overs ?? "0.0";
  const result = typeof snapshot.result === "string" ? snapshot.result : snapshot.result?.outcome;

  return (
    <section className="score-card" aria-labelledby="score-heading">
      <div className="score-card-topline">
        <div className="match-meta">
          <span className="format-tag">{snapshot.format || "Match"}</span>
          <span className="meta-dot" />
          <span>Innings {snapshot.currentInningsNumber ?? "—"}</span>
          <span className="meta-dot" />
          <span>Generation {snapshot.generation ?? 1}</span>
        </div>
        <StatusPill status={snapshot.status} />
      </div>

      <div className="score-card-main">
        <div className="score-team-column">
          <TeamIdentity team={batting} side="home" />
          <span className="team-context">BATTING</span>
        </div>
        <div className="score-center">
          <h2 id="score-heading" className="sr-only">Live score</h2>
          {innings ? (
            <>
              <div className="score-figure"><span>{score}</span><b>/</b><span>{wickets}</span></div>
              <div className="overs-line">{overs} <span>overs</span></div>
            </>
          ) : (
            <div className="score-not-started">Innings not started</div>
          )}
          {innings?.target != null && <p className="target-line">Target <strong>{innings.target}</strong></p>}
          {result && snapshot.status === "COMPLETED" && <p className="result-line">{result}</p>}
        </div>
        <div className="score-team-column score-team-column-away">
          <TeamIdentity team={bowling} side="away" />
          <span className="team-context">BOWLING</span>
        </div>
      </div>

      {innings && (
        <div className="score-card-footer">
          <div><span className="stat-caption">RUN RATE</span><strong>{formatRunRate(score, innings.legalBalls, ballsPerOver)}</strong></div>
          <div><span className="stat-caption">LEGAL BALLS</span><strong>{innings.legalBalls ?? 0}</strong></div>
          <div><span className="stat-caption">EXTRAS</span><strong>{innings.extras?.total ?? 0}</strong></div>
        </div>
      )}
    </section>
  );
}

function PlayerStatRow({ player, stats, role, active, ballsPerOver }) {
  if (!player) return null;
  return (
    <div className={`player-row${active ? " player-row-active" : ""}`}>
      <span className={`player-indicator${active ? " player-indicator-on" : ""}`} aria-hidden="true">{active ? "●" : ""}</span>
      <div className="player-name-block">
        <strong>{player.name || player.id}</strong>
        <span>{active ? role : player.role || role}</span>
      </div>
      {stats && <div className="player-numbers"><strong>{role === "Bowler" ? `${stats.wickets ?? 0}/${stats.runsConceded ?? 0}` : stats.runs ?? 0}</strong><span>{role === "Bowler" ? `${formatPlayerOvers(stats.legalBalls ?? 0, ballsPerOver)} ov` : `${stats.ballsFaced ?? 0} balls`}</span></div>}
    </div>
  );
}

function PlayerCards({ snapshot, innings, matchState, ballsPerOver }) {
  if (!innings) return null;
  const stateInnings = matchState?.state?.innings?.find((entry) => entry.inningsNumber === snapshot.currentInningsNumber);
  const battingStats = stateInnings?.battingStats ?? {};
  const bowlingStats = stateInnings?.bowlingStats ?? {};
  const currentBowlerStats = innings.currentBowler ? bowlingStats[innings.currentBowler.id] : null;
  const bowling = currentBowlerStats ? { ...currentBowlerStats, runsConceded: currentBowlerStats.runsConceded, wickets: currentBowlerStats.wickets } : null;
  const economy = bowling && bowling.legalBalls > 0 ? (bowling.runsConceded / (bowling.legalBalls / ballsPerOver)).toFixed(2) : "—";

  return (
    <section className="players-card panel-card" aria-label="Players at the crease">
      <div className="panel-heading">
        <div><p className="eyebrow">AT THE CREASE</p><h2>Players</h2></div>
        <span className="panel-heading-mark" aria-hidden="true">↗</span>
      </div>
      <div className="players-section-label">BATTERS <span>R · B</span></div>
      <PlayerStatRow player={innings.striker} stats={battingStats[innings.striker?.id]} role="Striker" active ballsPerOver={ballsPerOver} />
      <PlayerStatRow player={innings.nonStriker} stats={battingStats[innings.nonStriker?.id]} role="Non-striker" ballsPerOver={ballsPerOver} />
      <div className="players-section-label bowling-label">CURRENT BOWLER <span>W · R</span></div>
      <PlayerStatRow player={innings.currentBowler} stats={bowling} role="Bowler" active ballsPerOver={ballsPerOver} />
      {bowling && <div className="economy-line"><span>Economy</span><strong>{economy}</strong></div>}
    </section>
  );
}

function ballLabel(delivery) {
  if (delivery.isWicket) return "W";
  if (delivery.extrasType === "WIDE") return "Wd";
  if (delivery.extrasType === "NO_BALL") return "Nb";
  if (delivery.extrasType === "BYE") return "B";
  if (delivery.extrasType === "LEG_BYE") return "Lb";
  return String(delivery.batterRuns ?? delivery.totalRuns ?? 0);
}

function deliveryDescription(delivery) {
  if (delivery.isWicket) return delivery.dismissalType ? `${delivery.dismissalType.replaceAll("_", " ").toLowerCase()} · Wicket` : "Wicket";
  if (delivery.extrasType) {
    const label = delivery.extrasType.replaceAll("_", " ").toLowerCase();
    return `${label}${delivery.batterRuns ? ` · ${delivery.batterRuns} off the bat` : ""}`;
  }
  const runs = delivery.totalRuns ?? 0;
  return runs === 0 ? "Dot ball" : `${runs} ${runs === 1 ? "run" : "runs"}`;
}

function RecentDeliveries({ deliveries }) {
  const groups = [];
  for (const event of deliveries) {
    const delivery = event.delivery;
    if (!delivery) continue;
    const key = `${delivery.inningsNumber ?? "?"}-${delivery.overNumber}`;
    let group = groups.find((item) => item.key === key);
    if (!group) {
      group = { key, inningsNumber: delivery.inningsNumber, overNumber: delivery.overNumber, events: [] };
      groups.push(group);
    }
    group.events.push(event);
  }
  groups.reverse();

  return (
    <section className="deliveries-card panel-card" aria-labelledby="deliveries-title">
      <div className="panel-heading deliveries-heading">
        <div><p className="eyebrow">THE RECENT ACTION</p><h2 id="deliveries-title">Ball by ball</h2></div>
        <span className="recent-count">{deliveries.length} BALL{deliveries.length === 1 ? "" : "S"}</span>
      </div>
      {groups.length === 0 ? (
        <div className="empty-deliveries"><span className="empty-ball" aria-hidden="true">•</span><p>No deliveries have been recorded for this innings yet.</p></div>
      ) : (
        <div className="over-list">
          {groups.map((group) => (
            <div className="over-group" key={group.key}>
              <div className="over-heading"><span>INNINGS {group.inningsNumber ?? "—"}</span><strong>Over {group.overNumber}</strong><span className="over-heading-rule" /></div>
              <div className="delivery-list">
                {[...group.events].reverse().map((event) => {
                  const delivery = event.delivery;
                  const badgeKind = delivery.isWicket ? "wicket" : delivery.totalRuns >= 4 && !delivery.extrasType ? "boundary" : delivery.extrasType ? "extra" : "normal";
                  return (
                    <article className="delivery-row" key={`${event.instanceId}-${event.seq}`}>
                      <span className={`delivery-ball delivery-ball-${badgeKind}`}>{ballLabel(delivery)}</span>
                      <span className="delivery-number">{delivery.overNumber}.{delivery.ballNumber}</span>
                      <span className="delivery-description">{deliveryDescription(delivery)}</span>
                      <span className="delivery-total">{delivery.totalRuns ?? 0}</span>
                      {event.commentary?.text && <p className="delivery-commentary">{event.commentary.text}</p>}
                    </article>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
      <p className="delivery-footnote">Recent persisted deliveries · newest first</p>
    </section>
  );
}

function SnapshotNote({ snapshot, connectionState }) {
  return (
    <div className="snapshot-note">
      <span className="snapshot-note-icon" aria-hidden="true">✓</span>
      <span>Snapshot <strong>v{snapshot.version ?? 0}</strong></span>
      <span className="snapshot-note-divider" />
      <span>Sequence <strong>#{snapshot.lastSeq ?? 0}</strong></span>
      <span className="snapshot-generation">Instance {snapshot.instanceId}</span>
      <span className={`sync-state sync-state-${connectionState.replaceAll(" ", "-")}`}><i />{connectionState === "connected" ? "Live sync" : connectionState}</span>
    </div>
  );
}

export function MatchDashboard({ data: initialData, matchId, user }) {
  const { data, connectionState, chat, sendChatMessage } = useMatchRealtime(matchId, initialData, Boolean(user));
  const { snapshot, deliveries } = data;
  const innings = snapshot.currentInnings;
  const ballsPerOver = snapshot.matchState?.config?.ballsPerOver ?? 6;

  return (
    <>
      <Scoreboard snapshot={snapshot} innings={innings} ballsPerOver={ballsPerOver} />
      <div className="dashboard-grid">
        <PlayerCards snapshot={snapshot} innings={innings} matchState={snapshot.matchState} ballsPerOver={ballsPerOver} />
        <RecentDeliveries deliveries={deliveries} />
      </div>
      <SnapshotNote snapshot={snapshot} connectionState={connectionState} />
      <InteractiveFeatures matchId={snapshot.logicalId || matchId} snapshot={snapshot} user={user} chat={chat} sendChatMessage={sendChatMessage} />
    </>
  );
}
