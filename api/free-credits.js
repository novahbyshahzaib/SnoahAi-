// SnoahAI — Selective Free Credits proxy
// POST /api/free-credits  { platform, model, messages, temperature?, top_p?, max_tokens?, stream?, device_id? }
// Lets visitors chat with a small curated set of FREE models on three platforms —
// OpenRouter, Groq, Gemini — using the OWNER's keys. Users never
// supply a key and never see one: the keys live only in Vercel server env vars
// (OPENROUTER_API_KEY, GROQ_API_KEY, GEMINI_API_KEY) and are
// read from process.env here, on the server, only.
//
// Security rules (do not weaken them):
// - NEVER read a key from the request body, query, or headers. Any x-api-key
//   header sent by a client is ignored entirely.
// - NEVER return a key, a fragment of a key, or any hint about which key is
//   missing. A platform whose key is not configured answers with the same
//   generic "not set up yet" message.
// - NEVER log keys. Logs carry platform/model/status only.
// - Platform and model are validated against the allow-lists below. Anything
//   else is rejected. The client dropdown is UI only; this list is the law.
// - All three providers are called through their OpenAI-compatible
//   /chat/completions endpoints, so one code path serves them all.
//
// Daily limit (20 free messages per user per device per day):
// - v4.14: the limit follows the DEVICE, not the browser profile or the
//   account. The client sends a stable device fingerprint (device_id) built
//   from device-level signals (screen, timezone, hardware, GPU), so clearing
//   browser storage, switching browsers, or deleting the account does NOT
//   reset the count on the same device — the server still recognises the
//   fingerprint and enforces 20/day + 10/minute + a short burst cap per
//   device, AND per IP as a second layer.
// - HONEST LIMITS: Vercel serverless functions are stateless and short-lived,
//   so the in-memory counters do NOT survive cold starts or scale across
//   instances — a fresh cold instance starts with empty counters, and a
//   determined user can spoof a fingerprint or change IP/VPN. This is a
//   strong deterrent against casual abuse (clear storage / new profile /
//   delete account), not a bulletproof guarantee. The hard backstops remain
//   the provider-side rate limits and spend caps on the owner's accounts.
//   A truly hard device limit would need accounts or a persistent database.
// - Abuse detection: many distinct device fingerprints from one IP in a day
//   (fingerprint rotation) blocks that IP; the same message sent 3+ times
//   in 5 minutes from one device is rejected as spam; inputs are validated
//   (roles, lengths, at least one user message). The server also returns an
//   x-free-remaining header so the client counter stays in sync with the
//   server instead of trusting local storage alone.
// - The frontend also keeps a per-day counter in localStorage (plus a cookie
//   and IndexedDB copy) and shows the remaining messages.
//
// v4.30 admin controls: the admin panel writes kill switches, limits and a
// blocklist to the Firestore doc admin_stats/settings, which is publicly
// readable, so this function reads it over REST with no auth and no secrets.
// The read is cached in memory for 60s, times out after 2.5s, and FAILS
// OPEN: any error, timeout or missing doc means defaults (nothing killed,
// 20/day, empty blocklist), so a Firestore hiccup can never break free
// credits. Settings contents are never logged.
//
// Free-model notes (checked 2026-11-27; free catalogues churn, so if a model
// stops working upstream, remove it from the allow-list below):
// - OpenRouter: only ":free" suffixed models are free. The live catalogue
//   currently lists 10; the old llama-3.3-70b-instruct:free / gemma-3-27b-it:free
//   are GONE. Default is nvidia/nemotron-3-ultra-550b-a55b:free (changed
//   2026-11-27 — the old default google/gemma-4-31b-it:free returned 429
//   rate-limited from OpenRouter on a live test that day). Free tier caps at
//   50 req/day unless $10 of credits was ever purchased.
// - Groq: the Llama chat models (llama-3.3-70b-versatile, llama-3.1-8b-instant)
//   were removed from the free tier on 2026-08-16. Free chat models now are
//   openai/gpt-oss-20b, openai/gpt-oss-120b and qwen/qwen3.8-27b.
// - Gemini: gemini-2.5-flash is on the free tier; called via Google's
//   OpenAI-compatible endpoint.
// - Mistral was REMOVED 2026-11-27 (owner's decision): both of his keys
//   authenticate, but the account has no API subscription, so chat returns
//   402 "You need a subscription". Do not re-add it without a billed key.

const DAILY_LIMIT = 20; // per device (default; admin can override, v4.30)
const IP_DAILY_LIMIT = 100; // per IP — higher than the device limit, because
// several legit devices can share one IP (one household / one Wi-Fi). The
// device limit is the real enforcement; the IP limit is a backstop against
// bulk abuse from a single network.
const PER_MINUTE_LIMIT = 10; // per device
const IP_PER_MINUTE_LIMIT = 30; // per IP
const BURST_LIMIT = 4; // max requests in the short burst window, per device
const IP_BURST_LIMIT = 10; // per IP, same window
const BURST_WINDOW_MS = 10000; // 10s
const MAX_DEVICES_PER_IP_PER_DAY = 8; // fingerprint rotation abuse: >8 distinct device ids from one IP/day
const MAX_DUP_MSGS = 3; // same message 3x in 5 min from one device = spam
const DUP_WINDOW_MS = 5 * 60 * 1000;
const MAX_MESSAGES = 50;
// The app's own system prompt is ~45k chars (full feature/persona text) and
// grows with memory, library context and web-search results, so a 20k cap
// rejected EVERY main-chat send. 100k/message and 200k total still fit the
// free models' contexts (Gemini 1M, Nemotron 256k, GPT-OSS 128k tokens).
const MAX_MESSAGE_CHARS = 100000;
const MAX_TOTAL_CHARS = 200000;

const PLATFORMS = {
  openrouter: {
    env: 'OPENROUTER_API_KEY',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    models: [
      'google/gemma-4-31b-it:free',
      'google/gemma-4-26b-a4b-it:free',
      'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      'nvidia/nemotron-3.5-lightning:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
    ],
    headers: { 'HTTP-Referer': 'https://snoah-ai.vercel.app', 'X-Title': 'SnoahAI Free Credits' },
  },
  groq: {
    env: 'GROQ_API_KEY',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
    headers: {},
  },
  gemini: {
    env: 'GEMINI_API_KEY',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'],
    headers: {},
  },
};

// Best-effort usage stores. Map: key -> { day: 'YYYY-MM-DD', count: number, stamps: number[], msgHashes: [{hash, t}] }
// Live only as long as this function instance stays warm. See the header note.
const usageByDevice = new Map();
const usageByIp = new Map();
// Fingerprint-rotation abuse: Map ip -> { day, ids: Map deviceId -> firstSeenMs }
const devicesByIp = new Map();

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

// v4.14: a device id is a client-computed fingerprint hash. Accept only a
// short, safe token; anything else is treated as "no device id" (IP-only).
function validDeviceId(v) {
  return typeof v === 'string' && v.length >= 8 && v.length <= 128 && /^[A-Za-z0-9_-]+$/.test(v);
}

// v4.30: admin settings from the publicly readable Firestore doc
// admin_stats/settings, read over REST (no auth, no secrets). Cached in
// memory for 60s; FAILS OPEN to defaults on any error/404/timeout so the
// app never breaks because of the settings read. Contents never logged.
const ADMIN_SETTINGS_URL = 'https://firestore.googleapis.com/v1/projects/novah-pub/databases/(default)/documents/admin_stats/settings';
const ADMIN_SETTINGS_TTL_MS = 60000;
const ADMIN_SETTINGS_TIMEOUT_MS = 2500;
let adminSettingsCache = null;
let adminSettingsCacheAt = 0;
let adminSettingsInFlight = null;

function defaultAdminSettings() {
  return { killSwitches: {}, limits: {}, blocklist: [] };
}

function fsMapFields(v) {
  return v && v.mapValue && v.mapValue.fields && typeof v.mapValue.fields === 'object'
    ? v.mapValue.fields
    : {};
}

function fsBool(v) {
  return Boolean(v && v.booleanValue === true);
}

function fsNumber(v) {
  if (!v || typeof v !== 'object') return undefined;
  const raw = v.integerValue !== undefined ? v.integerValue : v.doubleValue;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseAdminSettings(data) {
  const fields = data && typeof data === 'object' && data.fields && typeof data.fields === 'object'
    ? data.fields
    : {};
  const ks = fsMapFields(fields.killSwitches);
  const lim = fsMapFields(fields.limits);
  const rawBlock = fields.blocklist && fields.blocklist.arrayValue && Array.isArray(fields.blocklist.arrayValue.values)
    ? fields.blocklist.arrayValue.values
    : [];
  return {
    killSwitches: {
      freeCredits: fsBool(ks.freeCredits),
      aiDetection: fsBool(ks.aiDetection),
      video: fsBool(ks.video),
      voice: fsBool(ks.voice),
    },
    limits: {
      freePerDay: fsNumber(lim.freePerDay),
      detectionsPerWeek: fsNumber(lim.detectionsPerWeek),
    },
    blocklist: rawBlock
      .map((v) => (v && typeof v.stringValue === 'string' ? v.stringValue : null))
      .filter(Boolean)
      .slice(0, 1000),
  };
}

async function fetchAdminSettings() {
  if (adminSettingsCache && Date.now() - adminSettingsCacheAt < ADMIN_SETTINGS_TTL_MS) {
    return adminSettingsCache;
  }
  if (adminSettingsInFlight) return adminSettingsInFlight;
  adminSettingsInFlight = (async () => {
    let settings = defaultAdminSettings();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ADMIN_SETTINGS_TIMEOUT_MS);
    try {
      const r = await fetch(ADMIN_SETTINGS_URL, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: controller.signal,
      });
      if (r.ok) {
        settings = parseAdminSettings(await r.json().catch(() => ({})));
      } else if (r.status !== 404) {
        // 404 just means the admin has not saved settings yet: defaults.
        console.warn('Admin settings unavailable; using defaults.');
      }
    } catch (e) {
      console.warn('Admin settings unavailable; using defaults.');
    } finally {
      clearTimeout(timer);
    }
    adminSettingsCache = settings;
    adminSettingsCacheAt = Date.now();
    return settings;
  })();
  try {
    return await adminSettingsInFlight;
  } finally {
    adminSettingsInFlight = null;
  }
}

// v4.30: the admin-set daily limit, clamped to a sane range; anything
// missing or non-numeric falls back to the default 20.
function effectiveDailyLimit(settings) {
  const n = settings && settings.limits ? Number(settings.limits.freePerDay) : NaN;
  if (!Number.isFinite(n)) return DAILY_LIMIT;
  return Math.min(200, Math.max(1, Math.floor(n)));
}

// Keep the in-memory maps bounded: drop the oldest entries when they grow too large.
function pruneMap(map, maxSize) {
  if (map.size <= maxSize) return;
  let n = 0;
  for (const k of map.keys()) {
    map.delete(k);
    if (++n >= 1000) break;
  }
}

function dailyRec(map, key, today) {
  let rec = map.get(key);
  if (!rec || rec.day !== today) {
    rec = { day: today, count: 0, stamps: [], msgHashes: [] };
    map.set(key, rec);
    pruneMap(map, 5000);
  }
  return rec;
}

// v4.14: quota is enforced per DEVICE first (the fingerprint follows the
// device across browsers/profiles), then per IP as a second layer.
function checkLimit(deviceId, ip, dailyLimit, ipDailyLimit) {
  const now = Date.now();
  const today = todayKey();
  if (deviceId) {
    const rec = dailyRec(usageByDevice, deviceId, today);
    rec.stamps = rec.stamps.filter((t) => now - t < 60000);
    if (rec.stamps.filter((t) => now - t < BURST_WINDOW_MS).length >= BURST_LIMIT) return 'burst';
    if (rec.stamps.length >= PER_MINUTE_LIMIT) return 'minute';
    if (rec.count >= dailyLimit) return 'daily';
  }
  const irec = dailyRec(usageByIp, ip, today);
  irec.stamps = irec.stamps.filter((t) => now - t < 60000);
  if (irec.stamps.filter((t) => now - t < BURST_WINDOW_MS).length >= IP_BURST_LIMIT) return 'burst';
  if (irec.stamps.length >= IP_PER_MINUTE_LIMIT) return 'minute';
  if (irec.count >= ipDailyLimit) return 'daily';
  return null;
}

// v4.14: fingerprint rotation — one IP presenting many distinct device ids
// in a day is trying to dodge the device limit. Block that IP for the day.
function checkRotationAbuse(deviceId, ip) {
  if (!deviceId) return null;
  const today = todayKey();
  let entry = devicesByIp.get(ip);
  if (!entry || entry.day !== today) {
    entry = { day: today, ids: new Map() };
    devicesByIp.set(ip, entry);
    pruneMap(devicesByIp, 5000);
  }
  if (!entry.ids.has(deviceId)) entry.ids.set(deviceId, Date.now());
  if (entry.ids.size > MAX_DEVICES_PER_IP_PER_DAY) return 'rotation';
  return null;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function normalizeUserText(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 500);
}

// v4.14: spam — the same message 3+ times in 5 minutes from one device.
function checkDuplicate(deviceId, userText) {
  if (!deviceId || !userText) return null;
  const now = Date.now();
  const rec = dailyRec(usageByDevice, deviceId, todayKey());
  const hash = fnv1a(normalizeUserText(userText));
  rec.msgHashes = (rec.msgHashes || []).filter((e) => now - e.t < DUP_WINDOW_MS);
  const same = rec.msgHashes.filter((e) => e.hash === hash).length;
  if (same >= MAX_DUP_MSGS - 1) return 'duplicate';
  rec.msgHashes.push({ hash, t: now });
  return null;
}

function countUse(deviceId, ip) {
  const now = Date.now();
  const today = todayKey();
  if (deviceId) {
    const rec = dailyRec(usageByDevice, deviceId, today);
    rec.count += 1;
    rec.stamps.push(now);
  }
  const irec = dailyRec(usageByIp, ip, today);
  irec.count += 1;
  irec.stamps.push(now);
}

// Remaining messages for the client counter. The counter is per device, so
// the device remaining is authoritative when a device id is present; the IP
// remaining is used only when there is no device id.
function remainingFor(deviceId, ip, dailyLimit, ipDailyLimit) {
  const today = todayKey();
  if (deviceId) {
    const rec = usageByDevice.get(deviceId);
    if (rec && rec.day === today) return Math.max(0, dailyLimit - rec.count);
    return dailyLimit;
  }
  const irec = usageByIp.get(ip);
  if (irec && irec.day === today) return Math.max(0, ipDailyLimit - irec.count);
  return ipDailyLimit;
}

function clampNumber(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function safeUpstreamMessage(data, fallback) {
  // v4.16: some providers (Gemini's OpenAI-compatible endpoint) wrap the
  // error in an array: [{error: {...}}]. Unwrap it first.
  if (Array.isArray(data) && data.length > 0) data = data[0];
  if (data && typeof data === 'object') {
    const err = data.error;
    if (typeof err === 'string' && err) return err.slice(0, 300);
    if (err && typeof err.message === 'string' && err.message) return err.message.slice(0, 300);
    if (typeof data.message === 'string' && data.message) return data.message.slice(0, 300);
  }
  return fallback;
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join(' ');
      }
    }
  }
  return '';
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed. Use POST.' });

  const body = req.body || {};

  // v4.30: admin kill switch, blocklist and daily limit. Checked before
  // validation so a killed/blocked request is refused cheaply. Settings
  // fail open to defaults (see fetchAdminSettings).
  const settings = await fetchAdminSettings();
  if (settings.killSwitches.freeCredits) {
    return res.status(503).json({ error: 'Free credits are temporarily unavailable. Please try again later or use your own API key.' });
  }
  const ip = clientIp(req);
  const deviceId = validDeviceId(body.device_id) ? body.device_id : null;
  if ((deviceId && settings.blocklist.includes(deviceId)) || settings.blocklist.includes(ip)) {
    return res.status(403).json({ error: 'This device has been blocked from free credits by the admin.' });
  }
  const dailyLimit = effectiveDailyLimit(settings);
  const ipDailyLimit = Math.max(IP_DAILY_LIMIT, dailyLimit * 5);

  const platform = body.platform;
  const model = body.model;
  const messages = body.messages;

  const config = PLATFORMS[platform];
  if (!config) {
    return res.status(400).json({ error: 'Unknown platform. Valid platforms: openrouter, groq, gemini.' });
  }
  if (typeof model !== 'string' || !config.models.includes(model)) {
    return res.status(400).json({ error: 'That model is not available in Free Credits for this platform.' });
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
    return res.status(400).json({ error: 'Messages must be a non-empty list (max 50 messages).' });
  }
  let totalChars = 0;
  let userMsgCount = 0;
  for (const m of messages) {
    if (!m || typeof m !== 'object') return res.status(400).json({ error: 'Each message must have a role and content.' });
    if (m.role !== 'user' && m.role !== 'assistant' && m.role !== 'system') {
      return res.status(400).json({ error: 'Message roles must be user, assistant or system.' });
    }
    if (m.role === 'user') userMsgCount += 1;
    // v4.11: content may be an array of parts (image_url + text) when the user
    // attaches an image. Count only the TEXT parts toward the limit; image
    // parts are data URLs, not text. The old check rejected any non-string
    // content with the misleading "under 100,000 characters" error.
    let msgChars = 0;
    if (typeof m.content === 'string') {
      msgChars = m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part.text === 'string') msgChars += part.text.length;
      }
      if (m.content.length === 0) return res.status(400).json({ error: 'Each message must have a role and content.' });
    } else {
      return res.status(400).json({ error: 'Each message must have a role and content.' });
    }
    if (msgChars === 0 || msgChars > MAX_MESSAGE_CHARS) {
      return res.status(400).json({ error: 'Each message must be text under 100,000 characters.' });
    }
    totalChars += msgChars;
    if (totalChars > MAX_TOTAL_CHARS) {
      return res.status(400).json({ error: 'Conversation is too long. Start a new chat.' });
    }
  }
  // v4.14: a request must contain at least one user message, and the user
  // side of the conversation is capped so a payload cannot be stuffed.
  if (userMsgCount === 0) {
    return res.status(400).json({ error: 'Messages must include at least one user message.' });
  }
  if (userMsgCount > 20) {
    return res.status(400).json({ error: 'Too many user messages in one request. Start a new chat.' });
  }

  // Server-side key only. Never from the request, never logged, never returned.
  const apiKey = process.env[config.env];
  if (!apiKey) {
    return res.status(503).json({ error: 'This platform is not set up yet. Please try another platform.' });
  }

  // v4.14: device-level quota + abuse protection. (ip/deviceId and the
  // effective limits were resolved at the top of the handler, v4.30.)
  // v4.14: expose the remaining count on every response (including 429s) so
  // the client counter stays in sync with the server.
  res.setHeader('x-free-remaining', String(remainingFor(deviceId, ip, dailyLimit, ipDailyLimit)));
  const rotation = checkRotationAbuse(deviceId, ip);
  if (rotation === 'rotation') {
    return res.status(429).json({ error: 'Too many devices detected from this network. Please try again tomorrow.' });
  }
  const limitHit = checkLimit(deviceId, ip, dailyLimit, ipDailyLimit);
  if (limitHit === 'daily') {
    return res.status(429).json({ error: `You have used today's ${dailyLimit} free message${dailyLimit === 1 ? '' : 's'}. Please come back tomorrow.` });
  }
  if (limitHit === 'minute') {
    return res.status(429).json({ error: 'Too many requests — please wait a moment and try again.' });
  }
  if (limitHit === 'burst') {
    return res.status(429).json({ error: "You're sending messages very fast — please wait a few seconds and try again." });
  }
  const dup = checkDuplicate(deviceId, lastUserText(messages));
  if (dup === 'duplicate') {
    return res.status(429).json({ error: 'This looks like a repeated message. Please send a different question.' });
  }

  const upstreamBody = {
    model,
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
    temperature: clampNumber(body.temperature, 0.7, 0, 2),
    top_p: clampNumber(body.top_p, 1, 0, 1),
    max_tokens: Math.floor(clampNumber(body.max_tokens, 2048, 1, 4096)),
    stream: body.stream === true,
    // v4.13: forward the client's reasoning request so OpenRouter/Groq actually
    // return thinking (the client sets these when Thinking is ON; previously
    // they were dropped here, so free-mode reasoning models returned no
    // reasoning and the app wrongly reported that the model did not think).
    // v4.16: reasoning params are provider-specific — forwarding
    // include_reasoning to Gemini made Google reject the request with a 400
    // ("Unknown name include_reasoning"). OpenRouter gets include_reasoning +
    // reasoning {effort}; Groq gets reasoning_effort only; Gemini gets none.
    ...(platform === 'openrouter' && body.include_reasoning === true ? { include_reasoning: true } : {}),
    ...(platform === 'groq' && typeof body.reasoning_effort === 'string' ? { reasoning_effort: body.reasoning_effort } : {}),
    ...(platform === 'openrouter' && body.reasoning && typeof body.reasoning === 'object' ? { reasoning: body.reasoning } : {}),
  };

  countUse(deviceId, ip);
  // v4.14: tell the client how many free messages remain on the server, so
  // its counter stays in sync with the server instead of trusting local
  // storage alone (clearing storage no longer restores the count).
  const remaining = remainingFor(deviceId, ip, dailyLimit, ipDailyLimit);
  res.setHeader('x-free-remaining', String(remaining));

  try {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
        ...config.headers,
      },
      body: JSON.stringify(upstreamBody),
    });

    if (upstreamBody.stream) {
      // v4.16: never pipe an upstream error body into the SSE stream — a
      // 400 from the provider used to reach the client as raw JSON, which
      // the app then dumped into the chat. Return a clean JSON error instead.
      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        console.error(`Free Credits ${platform}/${model} upstream ${response.status}`);
        return res.status(response.status).json({ error: safeUpstreamMessage(errData, 'The AI platform returned an error. Please try again.') });
      }
      res.writeHead(response.status, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
        'x-free-remaining': String(remaining),
      });
      if (!response.body) return res.end();
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
      } finally {
        res.end();
      }
      return;
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error(`Free Credits ${platform}/${model} upstream ${response.status}`);
      return res.status(response.status).json({ error: safeUpstreamMessage(data, 'The AI platform returned an error. Please try again.') });
    }
    return res.status(200).json(data);
  } catch (error) {
    console.error(`Free Credits ${platform}/${model} proxy error:`, error.message);
    return res.status(500).json({ error: 'Could not reach the AI platform. Please try again.' });
  }
}
