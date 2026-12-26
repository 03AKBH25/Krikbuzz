# Krikbuzz Live

Your real-time cricket match centre.

This repository contains the Krikbuzz match simulator: a React + Vite match
centre, Node.js + Express API, MySQL/Prisma persistence, cricket engine and
simulator, and polling-only Socket.IO replay. Account, prediction, chat,
leaderboard, and Ask the Match integrations are included. See
[`DEPLOYMENT.md`](DEPLOYMENT.md) for production configuration and current
deployment blockers.

## Technology Stack

### Frontend
- React
- Vite
- JavaScript (ES Modules)
- CSS
- Fetch API

### Backend
- Node.js
- Express.js
- JavaScript (ES Modules)
- CORS
- dotenv

## Project Directory Structure

```text
Krikbuzz/
│
├── frontend/
│   ├── public/
│   ├── src/
│   │   ├── App.jsx
│   │   ├── App.css
│   │   ├── index.css
│   │   └── main.jsx
│   ├── .env.example
│   ├── index.html
│   └── package.json
│
├── backend/
│   ├── src/
│   │   ├── config/
│   │   ├── routes/
│   │   │   └── health.routes.js
│   │   ├── app.js
│   │   └── server.js
│   ├── .env.example
│   └── package.json
│
├── .gitignore
└── README.md
```

## Prerequisites

- **Node.js** (v18 or later recommended; built-in `--watch` is used for backend dev mode)
- **npm** (included with Node.js)

## Installation

1. **Install backend dependencies:**

   ```bash
   cd backend
   npm install
   ```

2. **Install frontend dependencies:**

   ```bash
   cd frontend
   npm install
   ```

3. **Create local environment files from the examples:**

   In `backend/`:
   ```bash
   cp .env.example .env
   ```
   (On Windows PowerShell: `Copy-Item .env.example .env`)

   Default backend values:
   ```env
   PORT=5000
   FRONTEND_URL=http://localhost:5173
   ```

   In `frontend/`:
   ```bash
   cp .env.example .env
   ```
   (On Windows PowerShell: `Copy-Item .env.example .env`)

   Default frontend value:
   ```env
   VITE_API_BASE_URL=http://localhost:5000
   ```

   > `.env` files are ignored by Git and should not be committed.

## Running Locally

Start the backend and frontend in separate terminal windows.

### Start the Backend

```bash
cd backend
npm run dev
```

For production mode:

```bash
cd backend
npm start
```

### Start the Frontend

```bash
cd frontend
npm run dev
```

## Local Development URLs

- **Frontend:** `http://localhost:5173`
- **Backend:** `http://localhost:5000`
- **Health Endpoint:** `http://localhost:5000/api/health`

## Testing the Health Endpoint

### Direct API Check

With the backend running, visit `http://localhost:5000/api/health` in a browser or run:

```bash
curl http://localhost:5000/api/health
```

Expected response:

```json
{
  "status": "ok"
}
```

### Frontend-to-Backend Check

1. Make sure both the backend and frontend servers are running.
2. Open `http://localhost:5173` in your browser.
3. Click **Check Backend Connection**.
4. Confirm the status updates from **Loading** to **Connected**, displaying the `{ "status": "ok" }` response.
