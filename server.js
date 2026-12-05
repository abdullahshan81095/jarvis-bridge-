const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

// 1. YouTube monitor GET endpoint (returns JSON)
app.get("/yt-stats", (req, res) => {
  res.json({
    ok: true,
    channel: "Jarvis Monitored Channel",
    subscribers: "Live / Webhook Synced",
    latestVideo: "Latest update fetched via bridge",
    updatedAt: new Date().toISOString()
  });
});

// 2. App / Webhook bridge POST endpoint
app.post("/webhook", (req, res) => {
  const { action, source } = req.body || {};
  console.log("Received from JARVIS:", { action, source });
  res.json({
    ok: true,
    receivedAction: action || "unknown",
    source: source || "jarvis-app",
    message: `Action '${action || "none"}' executed on bridge`,
    time: new Date().toISOString()
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Bridge running on port ${PORT}`);
});
