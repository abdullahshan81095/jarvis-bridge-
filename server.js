const express = require('express');
const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

const ytData = {
  ok: true,
  channel: "Jarvis Monitored Channel",
  subscribers: "Live / Webhook Synced",
  latestVideo: "Latest update fetched via bridge",
  updatedAt: new Date().toISOString()
};

app.get('/', (req, res) => {
  res.status(200).json({ ...ytData, updatedAt: new Date().toISOString() });
});

app.get('/webhook', (req, res) => {
  res.status(200).json({ ...ytData, updatedAt: new Date().toISOString() });
});

app.post('/webhook', (req, res) => {
  console.log('Webhook received:', req.body);
  res.status(200).json({ ok: true, received: req.body });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on ${PORT}`));
