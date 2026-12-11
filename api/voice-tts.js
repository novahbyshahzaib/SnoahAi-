// SnoahAI — server TTS proxy (v4.26)
// POST /api/voice-tts  { text: "..." } -> audio/wav
//
// Voice-conversation replies use the visitor's configured TTS platform
// first (ElevenLabs / OpenAI / Groq / Gemini, client-side with their own
// keys). When no platform is configured, this proxy is the next step: it
// speaks the text with Groq PlayAI TTS (playai-tts, Arista-PlayAI) using
// the OWNER's server-side GROQ_API_KEY, which lives only in the Vercel env
// var and is read from process.env here, on the server, only. The visitor
// never supplies a key and never sees one. Device Web Speech is only the
// last resort, so the reply never falls back to a Google TTS voice.
//
// This exists because Android Chrome's on-device voices are Google TTS
// voices — without a server voice, voice-conversation replies would sound
// like Google TTS on the owner's phone.
//
// Security rules (do not weaken them):
// - NEVER read the key from the request body, query, or headers. Any
//   x-api-key header sent by a client is ignored entirely.
// - NEVER return the key, a fragment of it, or any hint about which key is
//   missing. A missing key answers with the same generic "not set up yet".
// - NEVER log the key or the text. Logs carry status only.
// - Text is validated (string, 1..1500 chars) before forwarding. A light
//   per-IP rate limit (in-memory) stops casual hammering; the audio is
//   returned to the caller and discarded, nothing is stored server-side.

const GROQ_TTS_URL = 'https://api.groq.com/openai/v1/audio/speech';
const MAX_TEXT = 1500;
const UPSTREAM_TIMEOUT_MS = 30000;

// Light per-IP rate limit: 30 requests per minute per IP (in-memory;
// resets on cold start, like the other server-side counters).
const _voiceTtsHits = new Map();
function _voiceTtsLimited(ip) {
  const now = Date.now();
  const list = (_voiceTtsHits.get(ip) || []).filter(function (t) { return now - t < 60000; });
  if (list.length >= 30) { _voiceTtsHits.set(ip, list); return true; }
  list.push(now);
  _voiceTtsHits.set(ip, list);
  return false;
}

function sendJson(res, status, obj) {
  res.setHeader('Content-Type', 'application/json');
  return res.status(status).json(obj);
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed. Use POST.' });

  const key = process.env.GROQ_API_KEY;
  if (!key) return sendJson(res, 503, { error: 'Voice replies are not set up yet. Please check back soon.' });

  const ip = (req.headers && (req.headers['x-forwarded-for'] || '')).split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'unknown';
  if (_voiceTtsLimited(ip)) return sendJson(res, 429, { error: 'Too many voice replies — please wait a moment and try again.' });

  const body = req.body || {};
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > MAX_TEXT) {
    return sendJson(res, 400, { error: 'Send text to speak (up to 1500 characters).' });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const upstream = await fetch(GROQ_TTS_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'playai-tts', input: text, voice: 'Arista-PlayAI', response_format: 'wav' }),
      signal: controller.signal
    });
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 403) {
        return sendJson(res, 503, { error: 'Voice replies are not set up yet. Please check back soon.' });
      }
      return sendJson(res, 502, { error: 'Voice reply failed — please try again.' });
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (!buf.length) return sendJson(res, 502, { error: 'Voice reply failed — please try again.' });
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', String(buf.length));
    return res.status(200).send(buf);
  } catch (e) {
    return sendJson(res, 502, { error: 'Voice reply failed — please try again.' });
  } finally {
    clearTimeout(timer);
  }
};
