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

let lastAction = null;

function getChannelPayload() {
  return {
    ok: true,
    channel: "ASFM Gaming",
    handle: "@ASFMgaming45678",
    channelUrl: "https://youtube.com/ASFMgaming45678",
    subscribers: "Live / Webhook Synced",
    latestVideo: "https://youtube.com/shorts/kaiDN3pIxzA?si=qiWPqSjs3FWhMUZR",
    lastTriggeredAction: lastAction,
    updatedAt: new Date().toISOString()
  };
}

app.get('/', (req, res) => {
  res.status(200).json(getChannelPayload());
});

app.get('/webhook', (req, res) => {
  res.status(200).json(getChannelPayload());
});

app.post('/webhook', (req, res) => {
  lastAction = req.body || {};
  console.log('Webhook received:', lastAction);
  res.status(200).json({ ok: true, received: lastAction });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on ${PORT}`));
