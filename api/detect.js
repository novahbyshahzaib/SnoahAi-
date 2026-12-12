// SnoahAI — AI Detection proxy (v4.23)
// POST /api/detect  { action: 'start'|'status', ... }
// GET  /api/detect?device_id=...  -> { configured, remaining, weekly_limit }
//
// Lets ANY visitor check whether an image was made or edited by AI — no
// sign-in, no API key needed from the visitor. The check runs through
// TruthScan (truthscan.com, DeepAI's detection partner) using the OWNER's
// server-side key, which lives only in the Vercel env var TRUTHSCAN_API_KEY
// and is read from process.env here, on the server, only.
//
// TruthScan API contract (verified 2026-12-09 from TruthScan's own docs at
// truthscan.com/truthscan-ai-image-detection-api-documentation and
// truthscan.com/pricing — do not trust aggregator claims over these):
// - Free plan: $0/month, 25 results/month (images + PDF pages), full API
//   access, free forever, no credit card. API access IS included free.
// - Image detection is a 3-step flow on https://detect-image.truthscan.com:
//     1. GET /get-presigned-url?file_name=... (header: apikey) ->
//        { presigned_url, file_path, document_id }
//     2. PUT the file bytes to presigned_url (Content-Type matching the file,
//        header x-amz-acl: private). Success is HTTP 200 with an EMPTY body.
//     3. POST /detect (key in the JSON body, NOT a header) with
//        { key, url, generate_preview, generate_heatmap,
//          generate_analysis_details } -> { id, status: 'pending' }
//        The url is built from the presigned upload (see buildFileUrl).
//     4. POST /query with { id } (NO key on this call) until status is done.
// - /query result: use final_result + final_label_confidence to display the
//   verdict — NEVER the raw `result` field (that is the Stage 1 AI score,
//   not confidence in the verdict). final_result is one of "AI Generated",
//   "Real", "Digitally Edited", "AI Edited". final_label_confidence is 0-100.
// - File limits: 1KB-10MB; JPG, JPEG, PNG, WebP, JFIF, HEIC, HEIF, AVIF,
//   BMP, TIFF, TIF, GIF, SVG, PDF (PDF: only the first image is checked).
// - GET /check-user-credits (header: apikey) -> { credits } — the monthly
//   balance. For external integrations only the credits field is populated.
// - Errors: 400 validation, 403 invalid key OR not enough credits,
//   422 invalid body, 429 rate limit, 500 server error.
// - Rate limit: 250 weighted requests/min per key (/detect = 1, presigned
//   and credits = 0.2, /query = not limited).
//
// Why start + status instead of one blocking call: Vercel Hobby functions
// time out at 10s, and detection can take a few seconds plus the heatmap /
// detailed analysis finish asynchronously. So the client starts a job,
// then polls status (same async pattern as video generation in
// api/unified.js). A detection is counted against the weekly limit when
// /detect accepts the job (that is when TruthScan consumes a credit).
//
// Weekly limit (2 detections per week per device):
// - Same device-fingerprint + server-enforcement pattern as
//   api/free-credits.js: the client sends a stable device fingerprint
//   (device_id), the server enforces 2/week per device plus a per-IP weekly
//   backstop, a per-minute cap and a burst cap, and blocks fingerprint
//   rotation (many distinct device ids from one IP in a week).
// - HONEST LIMITS: same caveat as free-credits — in-memory counters do NOT
//   survive cold starts or scale across instances, and a determined user can
//   spoof a fingerprint or change IP/VPN. This stops casual abuse; the hard
//   backstops are TruthScan's own 25/month free-plan quota (checked before
//   every detection via /check-user-credits, and surfaced clearly when it
//   runs out) and the per-key rate limit.
//
// v4.30 admin controls: the admin panel writes kill switches and limits to
// the Firestore doc admin_stats/settings, which is publicly readable, so
// this function reads it over REST with no auth and no secrets. The read
// is cached in memory for 60s, times out after 2.5s, and FAILS OPEN: any
// error, timeout or missing doc means defaults (detection on, 2/week), so
// a Firestore hiccup can never break AI detection. Settings contents are
// never logged. (The admin blocklist applies to free credits only, not
// to detection.)
//
// Other detectors (video, audio, text, PDF-as-document): TruthScan has
// separate hosts for them (detect-video / detect-audio / detect-text) with
// different billing, and the free plan's 25 results cover images + PDF pages
// only — video/audio/text are NOT verified as free. So v4.23 ships IMAGE
// detection only (PDFs ride the same image flow: first page checked). The
// proxy is structured so a new type is one branch in the start handler;
// the client shows Video / Audio / Text as "Coming soon" until they are
// verified and enabled. Do NOT enable them on the free plan without
// checking their credit cost first — one video check could eat the month.
//
// Security rules (do not weaken them):
// - NEVER read the key from the request body, query, or headers. Any
//   x-api-key header sent by a client is ignored entirely.
// - NEVER return the key, a fragment of it, or any hint about which key is
//   missing. A missing key answers with the same generic "not set up yet".
// - NEVER log the key. Logs carry type/status only.
// - Type and file are validated against the allow-lists below. The client
//   file picker is UI only; this list is the law.

const TS_IMAGE_BASE = 'https://detect-image.truthscan.com';

// v4.23: weekly limit — 2 AI detections per week per device
// (default; admin can override, v4.30).
const WEEKLY_LIMIT = 2;
const IP_WEEKLY_LIMIT = 20; // per IP — higher, because several legit devices can share one IP.
const PER_MINUTE_LIMIT = 3; // per device
const IP_PER_MINUTE_LIMIT = 10; // per IP
const BURST_LIMIT = 2; // max starts in the short burst window, per device
const BURST_WINDOW_MS = 10000; // 10s
const MAX_DEVICES_PER_IP_PER_WEEK = 8; // fingerprint rotation abuse: >8 distinct device ids from one IP/week
const MAX_POLL_WAIT_MS = 3000; // status action: best-effort wait for heatmap/analysis extras
const UPSTREAM_TIMEOUT_MS = 8000; // per upstream call (Vercel Hobby functions cap at 10s)

// Vercel Hobby request bodies cap at ~4.5MB, so the client downscales images
// before sending (max 1600px, JPEG). The server still enforces its own cap
// so a raw upload can never blow the function limit. TruthScan itself allows
// 1KB-10MB, but the Vercel body cap binds first.
const MAX_FILE_BYTES = 3.5 * 1024 * 1024; // 3.5MB of decoded bytes
const MIN_FILE_BYTES = 1024; // TruthScan minimum: 1KB

// Extension -> required Content-Type. The file_name and content_type the
// client sends must agree with this map.
const IMAGE_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
};

// Best-effort usage stores. Map: key -> { week: 'YYYY-Www', count, stamps: number[] }
// Live only as long as this function instance stays warm. See the header note.
const usageByDevice = new Map();
const usageByIp = new Map();
// Fingerprint-rotation abuse: Map ip -> { week, ids: Map deviceId -> firstSeenMs }
const devicesByIp = new Map();

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

// ISO week key, e.g. "2026-W50" (weeks start Monday; week 1 has the first Thursday).
function weekKey() {
  const now = new Date();
  const day = (now.getUTCDay() + 6) % 7; // Mon=0
  const thursday = new Date(now);
  thursday.setUTCDate(now.getUTCDate() - day + 3);
  const year = thursday.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  const fday = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(4 - fday + 3);
  const week = 1 + Math.round((thursday - firstThursday) / (7 * 24 * 3600 * 1000));
  return year + '-W' + String(week).padStart(2, '0');
}

// A device id is a client-computed fingerprint hash. Accept only a short,
// safe token; anything else is treated as "no device id" (IP-only).
function validDeviceId(v) {
  return typeof v === 'string' && v.length >= 8 && v.length <= 128 && /^[A-Za-z0-9_-]+$/.test(v);
}

// v4.30: admin settings from the publicly readable Firestore doc
// admin_stats/settings, read over REST (no auth, no secrets). Cached in
// memory for 60s; FAILS OPEN to defaults on any error/404/timeout so the
// app never breaks because of the settings read. Contents never logged.
// (Duplicated from api/free-credits.js — serverless files are standalone.
// The blocklist is parsed for schema consistency but does not apply here.)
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

// v4.30: the admin-set weekly limit, clamped to a sane range; anything
// missing or non-numeric falls back to the default 2.
function effectiveWeeklyLimit(settings) {
  const n = settings && settings.limits ? Number(settings.limits.detectionsPerWeek) : NaN;
  if (!Number.isFinite(n)) return WEEKLY_LIMIT;
  return Math.min(50, Math.max(1, Math.floor(n)));
}

function pruneMap(map, maxSize) {
  if (map.size <= maxSize) return;
  let n = 0;
  for (const k of map.keys()) {
    map.delete(k);
    if (++n >= 1000) break;
  }
}

function weekRec(map, key, week) {
  let rec = map.get(key);
  if (!rec || rec.week !== week) {
    rec = { week, count: 0, stamps: [] };
    map.set(key, rec);
    pruneMap(map, 5000);
  }
  return rec;
}

// Quota is enforced per DEVICE first (the fingerprint follows the device
// across browsers/profiles), then per IP as a second layer.
function checkLimit(deviceId, ip, weeklyLimit, ipWeeklyLimit) {
  const now = Date.now();
  const week = weekKey();
  if (deviceId) {
    const rec = weekRec(usageByDevice, deviceId, week);
    rec.stamps = rec.stamps.filter((t) => now - t < 60000);
    if (rec.stamps.filter((t) => now - t < BURST_WINDOW_MS).length >= BURST_LIMIT) return 'burst';
    if (rec.stamps.length >= PER_MINUTE_LIMIT) return 'minute';
    if (rec.count >= weeklyLimit) return 'weekly';
  }
  const irec = weekRec(usageByIp, ip, week);
  irec.stamps = irec.stamps.filter((t) => now - t < 60000);
  if (irec.stamps.filter((t) => now - t < BURST_WINDOW_MS).length >= BURST_LIMIT * 3) return 'burst';
  if (irec.stamps.length >= IP_PER_MINUTE_LIMIT) return 'minute';
  if (irec.count >= ipWeeklyLimit) return 'weekly';
  return null;
}

// Fingerprint rotation — one IP presenting many distinct device ids in a
// week is trying to dodge the device limit. Block that IP for the week.
function checkRotationAbuse(deviceId, ip) {
  if (!deviceId) return null;
  const week = weekKey();
  let entry = devicesByIp.get(ip);
  if (!entry || entry.week !== week) {
    entry = { week, ids: new Map() };
    devicesByIp.set(ip, entry);
    pruneMap(devicesByIp, 5000);
  }
  if (!entry.ids.has(deviceId)) entry.ids.set(deviceId, Date.now());
  if (entry.ids.size > MAX_DEVICES_PER_IP_PER_WEEK) return 'rotation';
  return null;
}

function countUse(deviceId, ip) {
  const now = Date.now();
  const week = weekKey();
  if (deviceId) {
    const rec = weekRec(usageByDevice, deviceId, week);
    rec.count += 1;
    rec.stamps.push(now);
  }
  const irec = weekRec(usageByIp, ip, week);
  irec.count += 1;
  irec.stamps.push(now);
}

// Remaining checks for the client counter. The device remaining is
// authoritative when a device id is present; the IP remaining is used only
// when there is no device id.
function remainingFor(deviceId, ip, weeklyLimit, ipWeeklyLimit) {
  const week = weekKey();
  if (deviceId) {
    const rec = usageByDevice.get(deviceId);
    if (rec && rec.week === week) return Math.max(0, weeklyLimit - rec.count);
    return weeklyLimit;
  }
  const irec = usageByIp.get(ip);
  if (irec && irec.week === week) return Math.max(0, ipWeeklyLimit - irec.count);
  return ipWeeklyLimit;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, opts, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// TruthScan's own docs say to build the /detect url from the presigned
// upload, and show it as https://ai-image-detector-prod.nyc3.digitaloceanspaces.com/<FILE_PATH>.
// The presigned URL itself is the ground truth for where the file landed
// (path-style: https://nyc3.digitaloceanspaces.com/<bucket>/<key>?...), so
// the primary form is the presigned URL with its query string stripped —
// that is provably the exact object just uploaded. If /detect rejects it,
// the caller retries once with the docs' literal form (virtual-hosted prod
// host + file_path).
function buildFileUrl(presignedUrl, filePath) {
  const primary = String(presignedUrl || '').split('?')[0];
  let docsForm = null;
  if (filePath) {
    docsForm = 'https://ai-image-detector-prod.nyc3.digitaloceanspaces.com/' + String(filePath).replace(/^\/+/, '');
  }
  return { primary, docsForm };
}

function safeUpstreamMessage(data, fallback) {
  if (Array.isArray(data) && data.length > 0) data = data[0];
  if (data && typeof data === 'object') {
    const err = data.error;
    if (typeof err === 'string' && err) return err.slice(0, 300);
    if (err && typeof err.message === 'string' && err.message) return err.message.slice(0, 300);
    if (typeof data.message === 'string' && data.message) return data.message.slice(0, 300);
  }
  return fallback;
}

// Is this TruthScan error the monthly quota running out? The docs name two
// 403 causes: "User verification failed" (bad key) and "Not enough credits".
function isCreditsError(status, message) {
  if (status !== 403) return false;
  const m = String(message || '').toLowerCase();
  return m.includes('credit') || m.includes('insufficient') || m.includes('not enough') || m.includes('quota') || m.includes('exceed');
}

// Monthly-quota guard: ask TruthScan for the remaining balance before
// spending a detection. The docs say only the `credits` field is populated
// for external integrations. If the call fails or the shape is unknown, do
// NOT block — /detect's own 403 is the definitive signal and is mapped to
// the quota message below. Returns true when the quota is certainly out.
async function truthscanQuotaExhausted(apiKey) {
  try {
    const r = await fetchWithTimeout(TS_IMAGE_BASE + '/check-user-credits', {
      method: 'GET',
      headers: { apikey: apiKey, accept: 'application/json' },
    }, 5000);
    if (!r.ok) return false;
    const d = await r.json().catch(() => ({}));
    const credits = d && typeof d.credits === 'number' ? d.credits : null;
    if (credits === null) return false;
    return credits <= 0;
  } catch (e) {
    return false;
  }
}

// Run the TruthScan image flow: presign -> PUT bytes -> /detect.
// Returns { id } on success, or throws an Error with a user-facing message.
async function truthscanStartImage(apiKey, fileName, contentType, bytes) {
  // 1. Presigned upload URL.
  const safeName = String(fileName).replace(/[^A-Za-z0-9._-]/g, '_').replace(/\s+/g, '_');
  let presign;
  try {
    const r = await fetchWithTimeout(
      TS_IMAGE_BASE + '/get-presigned-url?file_name=' + encodeURIComponent(safeName),
      { method: 'GET', headers: { apikey: apiKey, accept: 'application/json' } }
    );
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (r.status === 403) throw new Error('AI detection is not available right now. Please try again later.');
      throw new Error(safeUpstreamMessage(d, 'Could not prepare the image upload. Please try again.'));
    }
    presign = d;
  } catch (e) {
    if (e && e.message && !e.message.includes('fetch')) throw e;
    throw new Error('Could not reach the detection service. Please try again.');
  }
  if (!presign || !presign.presigned_url) {
    throw new Error('Could not prepare the image upload. Please try again.');
  }

  // 2. Upload the bytes to the presigned URL. Success is HTTP 200 with an
  // empty body — do not parse JSON from it.
  const put = await fetchWithTimeout(presign.presigned_url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType, 'x-amz-acl': 'private' },
    body: bytes,
  }).catch(() => null);
  if (!put || !put.ok) {
    throw new Error('The image upload failed. Please try again.');
  }

  // 3. Submit for detection. The key goes in the JSON body (not a header).
  const { primary, docsForm } = buildFileUrl(presign.presigned_url, presign.file_path);
  const detectBody = {
    key: apiKey,
    url: primary,
    generate_preview: true,
    generate_heatmap: true,
    generate_analysis_details: true,
  };
  let detectRes = await fetchWithTimeout(TS_IMAGE_BASE + '/detect', {
    method: 'POST',
    headers: { accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(detectBody),
  }).catch(() => null);
  let detectData = detectRes ? await detectRes.json().catch(() => ({})) : {};
  // If the primary URL form was rejected as a bad/missing file, retry once
  // with the docs' literal form (prod host + file_path).
  if ((!detectRes || !detectRes.ok) && docsForm && docsForm !== primary) {
    const msg = safeUpstreamMessage(detectData, '').toLowerCase();
    if (detectRes && detectRes.status === 400 && (msg.includes('url') || msg.includes('file') || msg.includes('upload'))) {
      detectRes = await fetchWithTimeout(TS_IMAGE_BASE + '/detect', {
        method: 'POST',
        headers: { accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...detectBody, url: docsForm }),
      }).catch(() => null);
      detectData = detectRes ? await detectRes.json().catch(() => ({})) : {};
    }
  }
  if (!detectRes) throw new Error('Could not reach the detection service. Please try again.');
  if (!detectRes.ok) {
    const msg = safeUpstreamMessage(detectData, '');
    if (isCreditsError(detectRes.status, msg)) {
      throw new Error('QUOTA_EXHAUSTED');
    }
    if (detectRes.status === 403) throw new Error('AI detection is not available right now. Please try again later.');
    if (detectRes.status === 429) throw new Error('The detection service is busy. Please wait a moment and try again.');
    throw new Error(msg || 'The detection service could not check this image. Please try again.');
  }
  if (!detectData || !detectData.id) {
    throw new Error('The detection service did not return a check id. Please try again.');
  }
  return { id: detectData.id };
}

// Normalise a /query response into the verdict the client displays.
// Per the docs: display final_result + final_label_confidence, never the
// raw `result` field (that is the Stage 1 AI score, not confidence).
function normalizeResult(q) {
  const d = (q && q.result_details) || {};
  const verdict = typeof d.final_result === 'string' && d.final_result ? d.final_result : null;
  const confidence = typeof d.final_label_confidence === 'number' ? d.final_label_confidence : null;
  const aiScore = typeof q.result === 'number' ? q.result : (typeof d.confidence === 'number' ? d.confidence : null);
  const analysis = d.analysis_results || null;
  const warnings = Array.isArray(d.warnings) ? d.warnings.map((w) => {
    if (!w || typeof w !== 'object') return null;
    if (w.type === 'watermark' && w.label) return 'Watermark detected: ' + String(w.label);
    if (w.type === 'blur_dark') return 'The image is blurred or dark, which can lower accuracy.';
    if (w.type === 'screen_recapture') return 'This looks like a photo of a screen, which can lower accuracy.';
    return w.label ? String(w.label) : null;
  }).filter(Boolean) : [];
  return {
    status: 'done',
    verdict,
    confidence,
    ai_score: aiScore,
    heatmap_url: d.heatmap_status === 'ready' && typeof d.heatmap_url === 'string' ? d.heatmap_url : null,
    preview_url: typeof q.preview_url === 'string' ? q.preview_url : null,
    key_indicators: analysis && Array.isArray(analysis.keyIndicators) ? analysis.keyIndicators.slice(0, 6) : [],
    reasoning: analysis && typeof analysis.detailedReasoning === 'string' ? analysis.detailedReasoning : null,
    warnings,
    // Extras still pending? The client shows the verdict now; extras are
    // best-effort and may arrive as null.
    extras_pending: d.analysis_results_status === 'pending' || d.heatmap_status === 'pending',
  };
}

async function truthscanQuery(id) {
  const r = await fetchWithTimeout(TS_IMAGE_BASE + '/query', {
    method: 'POST',
    headers: { accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }),
  }).catch(() => null);
  if (!r) return null;
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return { error: safeUpstreamMessage(d, 'Could not read the detection result.') };
  return d;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const ip = clientIp(req);
  const apiKey = process.env.TRUTHSCAN_API_KEY || '';

  // v4.30: admin kill switch + weekly limit. Settings fail open to
  // defaults (see fetchAdminSettings).
  const settings = (req.method === 'GET' || req.method === 'POST')
    ? await fetchAdminSettings()
    : defaultAdminSettings();
  const weeklyLimit = effectiveWeeklyLimit(settings);
  const ipWeeklyLimit = Math.max(IP_WEEKLY_LIMIT, weeklyLimit * 10);
  const detectionDisabled = Boolean(settings.killSwitches.aiDetection);

  // GET: remaining checks + whether detection is configured. Costs nothing.
  if (req.method === 'GET') {
    const deviceId = validDeviceId(req.query.device_id) ? req.query.device_id : null;
    const remaining = remainingFor(deviceId, ip, weeklyLimit, ipWeeklyLimit);
    res.setHeader('x-detect-remaining', String(remaining));
    return res.status(200).json({
      configured: Boolean(apiKey),
      remaining,
      weekly_limit: weeklyLimit,
      disabled: detectionDisabled,
    });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed. Use POST.' });

  const body = req.body || {};
  const action = body.action;

  // ---- STATUS: poll an already-started job (no key needed on /query) ----
  if (action === 'status') {
    const id = body.id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]{8,128}$/.test(id)) {
      return res.status(400).json({ error: 'That check could not be found. Please start a new check.' });
    }
    const q = await truthscanQuery(id);
    if (!q) return res.status(502).json({ error: 'Could not reach the detection service. Please try again.' });
    if (q.error) return res.status(502).json({ error: q.error });
    if (q.status === 'failed') {
      return res.status(200).json({ status: 'failed', error: 'The detection service could not check this image. Please try a different image.' });
    }
    if (q.status !== 'done') {
      return res.status(200).json({ status: 'pending' });
    }
    // Core verdict is ready. Best-effort: wait briefly for the heatmap /
    // detailed analysis to finish so the client can show them too.
    let result = normalizeResult(q);
    const started = Date.now();
    while (result.extras_pending && Date.now() - started < MAX_POLL_WAIT_MS) {
      await sleep(1000);
      const q2 = await truthscanQuery(id);
      if (!q2 || q2.error || q2.status !== 'done') break;
      result = normalizeResult(q2);
    }
    if (!result.verdict) {
      return res.status(200).json({ status: 'failed', error: 'The detection service returned a result without a verdict. Please try a different image.' });
    }
    return res.status(200).json(result);
  }

  // ---- START: upload + submit a new image for detection ----
  if (action !== 'start') {
    return res.status(400).json({ error: 'Unknown action. Use action "start" or "status".' });
  }

  // v4.30: admin kill switch — refuse NEW detections while switched off.
  // Status polls for already-started jobs above still complete, so a user
  // who already spent a check is never stranded mid-result.
  if (detectionDisabled) {
    return res.status(503).json({ error: 'AI detection is temporarily unavailable. Please try again later.' });
  }

  // Server-side key only. Never from the request, never logged, never returned.
  if (!apiKey) {
    return res.status(503).json({ error: 'AI Detection is being set up. Please check back soon.' });
  }

  // Only image detection is live in v4.23. Video / audio / text are separate
  // TruthScan hosts with different billing and are NOT verified as free —
  // the client shows them as "Coming soon". The branch is here so a new
  // type is one verified addition, not a rewrite.
  const type = body.type || 'image';
  if (type !== 'image') {
    return res.status(400).json({ error: 'Only image checks are available right now. Video, audio and text checks are coming soon.' });
  }

  const fileName = typeof body.file_name === 'string' ? body.file_name : '';
  const contentType = typeof body.content_type === 'string' ? body.content_type : '';
  const data = typeof body.data === 'string' ? body.data : '';
  const ext = fileName.split('.').pop().toLowerCase();
  if (!fileName || !IMAGE_TYPES[ext] || IMAGE_TYPES[ext] !== contentType) {
    return res.status(400).json({ error: 'Please choose an image file (JPG, PNG, WebP, GIF, HEIC, AVIF, BMP, TIFF, SVG) or a PDF.' });
  }
  // Base64 -> bytes. Reject anything that would blow the function body cap
  // or TruthScan's own limits, with a clear message (never a silent fail).
  let bytes;
  try {
    bytes = Buffer.from(data, 'base64');
  } catch (e) {
    return res.status(400).json({ error: 'That file could not be read. Please try a different image.' });
  }
  if (!bytes || bytes.length < MIN_FILE_BYTES) {
    return res.status(400).json({ error: 'That image is too small to check (under 1 KB). Please use a larger image.' });
  }
  if (bytes.length > MAX_FILE_BYTES) {
    return res.status(400).json({ error: 'That image is too large. Please use an image under 3 MB.' });
  }

  const deviceId = validDeviceId(body.device_id) ? body.device_id : null;
  res.setHeader('x-detect-remaining', String(remainingFor(deviceId, ip, weeklyLimit, ipWeeklyLimit)));
  const rotation = checkRotationAbuse(deviceId, ip);
  if (rotation === 'rotation') {
    return res.status(429).json({ error: 'Too many devices detected from this network. Please try again next week.' });
  }
  const limitHit = checkLimit(deviceId, ip, weeklyLimit, ipWeeklyLimit);
  if (limitHit === 'weekly') {
    return res.status(429).json({ error: `You have used your ${weeklyLimit} AI check${weeklyLimit === 1 ? '' : 's'} for this week. Please come back next week.` });
  }
  if (limitHit === 'minute') {
    return res.status(429).json({ error: 'Too many checks — please wait a moment and try again.' });
  }
  if (limitHit === 'burst') {
    return res.status(429).json({ error: "You're checking very fast — please wait a few seconds and try again." });
  }

  // Monthly-quota guard: if TruthScan's free-plan balance is certainly out,
  // say so clearly instead of spending the user's weekly check on a check
  // that cannot run.
  if (await truthscanQuotaExhausted(apiKey)) {
    return res.status(429).json({ error: "This month's AI checks are used up. Please come back next month." });
  }

  let started;
  try {
    started = await truthscanStartImage(apiKey, fileName, contentType, bytes);
  } catch (e) {
    const msg = e && e.message ? e.message : 'Could not check this image. Please try again.';
    if (msg === 'QUOTA_EXHAUSTED') {
      return res.status(429).json({ error: "This month's AI checks are used up. Please come back next month." });
    }
    console.error('AI Detection start error:', msg.slice(0, 120));
    return res.status(502).json({ error: msg });
  }

  // /detect accepted the job — TruthScan consumes a credit here, so this is
  // when the weekly check is counted.
  countUse(deviceId, ip);
  const remaining = remainingFor(deviceId, ip, weeklyLimit, ipWeeklyLimit);
  res.setHeader('x-detect-remaining', String(remaining));
  return res.status(200).json({ status: 'pending', id: started.id, remaining });
}
