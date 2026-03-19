/**
 * CO3ER · api/chat.js — Secure Gemini AI Proxy
 * Tries multiple models in order if quota is exceeded
 */

const rateMap = new Map();

function checkRate(ip) {
  const now = Date.now();
  const r = rateMap.get(ip) || { n: 0, t: now };
  if (now - r.t > 60000) { r.n = 0; r.t = now; }
  r.n++;
  rateMap.set(ip, r);
  return r.n > 30;
}

// Try these models in order until one works
const MODELS = [
  'gemini-1.5-flash',
  'gemini-1.5-flash-8b',
  'gemini-1.0-pro',
];

async function callGemini(apiKey, model, contents, sysText) {
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: sysText }] },
        contents,
        generationConfig: {
          temperature: 0.8,
          maxOutputTokens: 1500,
          topP: 0.95
        }
      })
    }
  );
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown';
  if (checkRate(ip)) return res.status(429).json({ error: 'Too many requests, slow down.' });

  // Parse body
  let body = req.body;
  if (!body) {
    try {
      const raw = await new Promise((resolve, reject) => {
        let d = '';
        req.on('data', c => d += c);
        req.on('end', () => resolve(d));
        req.on('error', reject);
      });
      body = JSON.parse(raw);
    } catch (e) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
  }

  const { messages, systemPrompt } = body || {};
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages array required' });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY not configured in environment variables' });
  }

  // Build contents array — Gemini needs alternating user/model, starting with user
  const contents = messages.slice(-20)
    .map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '').slice(0, 6000) }]
    }))
    .filter((_, i, arr) => {
      // Remove consecutive same-role messages (keep last of each run)
      return i === arr.length - 1 || arr[i].role !== arr[i + 1].role;
    });

  // Must start with user
  while (contents.length > 0 && contents[0].role === 'model') contents.shift();
  if (contents.length === 0) return res.status(400).json({ error: 'No valid user messages' });

  const sysText = systemPrompt || 'You are Co3er AI, a helpful assistant for developers.';

  // Try each model in order
  let lastError = '';
  for (const model of MODELS) {
    try {
      const { ok, status, data } = await callGemini(apiKey, model, contents, sysText);

      if (ok) {
        const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (reply) return res.status(200).json({ reply, model });
        lastError = 'Empty response from ' + model;
        continue;
      }

      const errMsg = data?.error?.message || ('HTTP ' + status);

      // Quota / rate limit — try next model
      if (status === 429 || errMsg.includes('quota') || errMsg.includes('RESOURCE_EXHAUSTED')) {
        lastError = 'Quota exceeded on ' + model;
        console.warn(`Quota exceeded on ${model}, trying next...`);
        continue;
      }

      // Other error — don't retry
      return res.status(502).json({ error: 'Gemini error: ' + errMsg });

    } catch (err) {
      lastError = err.message;
      continue;
    }
  }

  // All models exhausted
  return res.status(429).json({
    error: 'All Gemini models are currently rate-limited. Please wait a minute and try again. (' + lastError + ')'
  });
};
