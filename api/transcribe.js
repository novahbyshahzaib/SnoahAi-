// SnoahAI — voice-note transcription proxy (v4.25)
// POST /api/transcribe  { audio: <base64>, mime: 'audio/webm' } -> { text }
//
// Voice notes are transcribed on-device first (Web Speech API) while they
// are recorded. When that yields nothing (e.g. the browser's recogniser
// conflicts with the recorder's mic stream), this proxy is the fallback:
// it sends the clip to Groq Whisper (whisper-large-v3-turbo) using the
// OWNER's server-side GROQ_API_KEY, which lives only in the Vercel env var
// and is read from process.env here, on the server, only. The visitor
// never supplies a key and never sees one.
//
// Security rules (do not weaken them):
// - NEVER read the key from the request body, query, or headers. Any
//   x-api-key header sent by a client is ignored entirely.
// - NEVER return the key, a fragment of it, or any hint about which key is
//   missing. A missing key answers with the same generic "not set up yet".
// - NEVER log the key or the audio. Logs carry status only.
// - Audio is validated (base64, audio/* mime, max ~3MB) before forwarding.
//   The clip is sent to Groq and discarded; nothing is stored server-side.

const GROQ_AUDIO_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const MAX_AUDIO_B64 = 4000000; // ~3MB of audio bytes
const UPSTREAM_TIMEOUT_MS = 30000;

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
  if (!key) return sendJson(res, 503, { error: 'Transcription is not set up yet. Please check back soon.' });

  const body = req.body || {};
  const b64 = typeof body.audio === 'string' ? body.audio : '';
  const mime = typeof body.mime === 'string' && body.mime.indexOf('audio/') === 0 ? body.mime : 'audio/webm';
  if (!b64 || b64.length > MAX_AUDIO_B64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    return sendJson(res, 400, { error: 'Send a voice note recording (audio, under ~3MB).' });
  }

  let buffer;
  try {
    buffer = Buffer.from(b64, 'base64');
  } catch (e) {
    return sendJson(res, 400, { error: 'That recording could not be read.' });
  }
  if (!buffer.length) return sendJson(res, 400, { error: 'That recording is empty.' });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mime }), 'voice-note.webm');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'json');
    const upstream = await fetch(GROQ_AUDIO_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key },
      body: form,
      signal: controller.signal
    });
    if (!upstream.ok) {
      if (upstream.status === 401 || upstream.status === 403) {
        return sendJson(res, 503, { error: 'Transcription is not set up yet. Please check back soon.' });
      }
      return sendJson(res, 502, { error: 'Transcription failed — please try again.' });
    }
    const data = await upstream.json().catch(() => ({}));
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    return sendJson(res, 200, { text });
  } catch (e) {
    return sendJson(res, 502, { error: 'Transcription failed — please try again.' });
  } finally {
    clearTimeout(timer);
  }
};
