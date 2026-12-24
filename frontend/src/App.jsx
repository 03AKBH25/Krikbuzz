import React, { useState } from "react";
import "./App.css";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL;

function App() {
  const [status, setStatus] = useState("idle");
  const [message, setMessage] = useState("Not checked yet.");

  async function handleCheckConnection() {
    if (!API_BASE_URL) {
      setStatus("error");
      setMessage(
        "VITE_API_BASE_URL is not configured. Copy frontend/.env.example to frontend/.env and restart the dev server."
      );
      return;
    }

    setStatus("loading");
    setMessage("Checking backend connection...");

    const normalizedBaseUrl = API_BASE_URL.replace(/\/+$/, "");

    try {
      const response = await fetch(`${normalizedBaseUrl}/api/health`);

      if (!response.ok) {
        throw new Error(`Server responded with HTTP ${response.status}.`);
      }

      const data = await response.json();

      if (data && data.status === "ok") {
        setStatus("success");
        setMessage('Connected successfully. Backend responded with { "status": "ok" }.');
      } else {
        setStatus("error");
        setMessage("Backend responded, but returned an unexpected payload.");
      }
    } catch (error) {
      setStatus("error");
      setMessage(
        `Could not reach the backend server. Make sure it is running and CORS is configured. (${error.message})`
      );
    }
  }

  return (
    <main className="page">
      <section className="card" aria-labelledby="app-title">
        <h1 id="app-title" className="title">
          Krikbuzz Live
        </h1>
        <p className="description">Your real-time cricket match centre.</p>

        <button
          type="button"
          className="check-button"
          onClick={handleCheckConnection}
          disabled={status === "loading"}
        >
          {status === "loading" ? "Checking..." : "Check Backend Connection"}
        </button>

        <div className={`status-box status-${status}`} role="status" aria-live="polite">
          <span className="status-label">
            {status === "idle" && "Status: Idle"}
            {status === "loading" && "Status: Loading"}
            {status === "success" && "Status: Connected"}
            {status === "error" && "Status: Error"}
          </span>
          <p className="status-message">{message}</p>
        </div>
      </section>
    </main>
  );
}

export default App;
