// SnoahAI — server TTS proxy (v4.26)
// POST /api/voice-tts  { text: "..." } -> audio/wav
//
// Voice-conversation replies use the visitor's configured TTS platform
// first (ElevenLabs / OpenAI / Groq / Gemini, client-side with their own
// keys). When no platform is configured, this proxy is the next step: it
// speaks the text with Groq Orpheus TTS (canopylabs/orpheus-v1-english,
// voice "troy") using the OWNER's server-side GROQ_API_KEY, which lives
// only in the Vercel env var and is read from process.env here, on the
// server, only. The visitor never supplies a key and never sees one.
// Device Web Speech is only the last resort, so the reply never falls
// back to a Google TTS voice.
//
// This exists because Android Chrome's on-device voices are Google TTS
// voices — without a server voice, voice-conversation replies would sound
// like Google TTS on the owner's phone.
//
// NOTE (2026-12-11): Groq retired its PlayAI TTS model (playai-tts) — the
// model this proxy first shipped with. Groq's speech endpoint now offers
// only the Orpheus models, and Orpheus accepts at most 200 characters per
// request, so longer replies are split into <=200-char chunks, each
// synthesised separately, and the WAV audio is merged server-side.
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
const GROQ_TTS_MODEL = 'canopylabs/orpheus-v1-english';
const GROQ_TTS_VOICE = 'troy';
const MAX_TEXT = 1500;
const ORPHEUS_MAX_CHARS = 200;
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

// Split text into <=200-char pieces (Orpheus limit), breaking at sentence
// ends first, then commas/semicolons, then word boundaries. Short pieces
// are merged back together so a normal reply needs few upstream calls.
function splitForTts(text) {
  const pieces = [];
  const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
  for (const s of sentences) {
    let part = (s || '').trim();
    if (!part) continue;
    while (part.length > ORPHEUS_MAX_CHARS) {
      let cut = Math.max(part.lastIndexOf(',', ORPHEUS_MAX_CHARS), part.lastIndexOf(';', ORPHEUS_MAX_CHARS));
      if (cut < 40) cut = part.lastIndexOf(' ', ORPHEUS_MAX_CHARS);
      if (cut <= 0) cut = ORPHEUS_MAX_CHARS;
      pieces.push(part.slice(0, cut).trim());
      part = part.slice(cut).replace(/^[,;\s]+/, '').trim();
    }
    if (part) pieces.push(part);
  }
  const merged = [];
  for (const p of pieces) {
    const last = merged[merged.length - 1];
    if (last && (last.length + 1 + p.length) <= ORPHEUS_MAX_CHARS) merged[merged.length - 1] = last + ' ' + p;
    else merged.push(p);
  }
  return merged.filter(function (p) { return !!p; });
}

// Parse a WAV buffer into { fmt, data } where fmt describes the PCM
// format and data is the raw audio bytes. Returns null if unparseable.
function parseWav(buf) {
  if (!buf || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let fmt = null;
  let data = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        audioFormat: buf.readUInt16LE(off + 8),
        channels: buf.readUInt16LE(off + 10),
        sampleRate: buf.readUInt32LE(off + 12),
        byteRate: buf.readUInt32LE(off + 16),
        blockAlign: buf.readUInt16LE(off + 20),
        bitsPerSample: buf.readUInt16LE(off + 22)
      };
    } else if (id === 'data') {
      data = buf.slice(off + 8, off + 8 + size);
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data || !data.length) return null;
  return { fmt: fmt, data: data };
}

// Merge same-format WAV chunks into one WAV buffer.
function mergeWavs(chunks) {
  const parsed = chunks.map(parseWav).filter(Boolean);
  if (!parsed.length) return null;
  const base = parsed[0];
  const datas = [base.data];
  for (let i = 1; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.fmt.audioFormat !== base.fmt.audioFormat || p.fmt.channels !== base.fmt.channels ||
        p.fmt.sampleRate !== base.fmt.sampleRate || p.fmt.bitsPerSample !== base.fmt.bitsPerSample) continue;
    datas.push(p.data);
  }
  const pcm = Buffer.concat(datas);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(base.fmt.audioFormat, 20);
  header.writeUInt16LE(base.fmt.channels, 22);
  header.writeUInt32LE(base.fmt.sampleRate, 24);
  header.writeUInt32LE(base.fmt.byteRate, 28);
  header.writeUInt16LE(base.fmt.blockAlign, 32);
  header.writeUInt16LE(base.fmt.bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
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

  const chunks = splitForTts(text);
  const wavs = [];
  let firstFailStatus = null; // upstream HTTP status of the first failed chunk (status only — diagnostic, never the key or text)
  for (const chunk of chunks) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const upstream = await fetch(GROQ_TTS_URL, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: GROQ_TTS_MODEL, input: chunk, voice: GROQ_TTS_VOICE, response_format: 'wav' }),
        signal: controller.signal
      });
      if (!upstream.ok) {
        // Status only in the log — never the key or the text.
        console.error('[voice-tts] Groq speech failed, status ' + upstream.status);
        if (upstream.status === 401 || upstream.status === 403) {
          return sendJson(res, 503, { error: 'Voice replies are not set up yet. Please check back soon.' });
        }
        if (firstFailStatus === null) firstFailStatus = upstream.status;
        continue; // skip this chunk; the rest may still succeed
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.length) wavs.push(buf);
    } catch (e) {
      console.error('[voice-tts] Groq speech request error: ' + (e && e.name ? e.name : 'fetch'));
      continue;
    } finally {
      clearTimeout(timer);
    }
  }

  const merged = mergeWavs(wavs);
  if (!merged) {
    // The upstream status is returned so a caller can tell a key problem
    // (503) from an upstream rejection (e.g. model terms not accepted in
    // the Groq console) without exposing any upstream detail.
    const err = { error: 'Voice reply failed — please try again.' };
    if (firstFailStatus !== null) err.upstreamStatus = firstFailStatus;
    return sendJson(res, 502, err);
  }
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Content-Length', String(merged.length));
  return res.status(200).send(merged);
};
