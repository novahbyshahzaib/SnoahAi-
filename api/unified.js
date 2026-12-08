// SnoahAI — Unified AI Proxy
// Consolidates multiple OpenAI-compatible API providers into a single endpoint
// Providers: NVIDIA, xAI, HuggingFace, DeepInfra, Cohere, NanoGPT, DeepSeek, Moonshot Kimi, Zhipu GLM, Alibaba Qwen
// Image Generation: NVIDIA NIM, OpenAI DALL-E 3, Ideogram, Stability AI, Leonardo AI via ?provider=<id>&type=image
// Video Generation (async start/status/ping): Runway, Kling, Luma, fal.ai, CogVideoX, Pollinations via ?provider=<id>&type=video&action=start|status|ping
// v4.20: CogVideoX-Flash is FREE on Zhipu's pricing table (uses the Zhipu GLM key); Pollinations video (seedance/wan) is FREE via gen.pollinations.ai (no key needed). Neither has been tested with a real key yet — labelled free per the providers' pricing.
// Usage: /api/unified?provider=nvidia|xai|huggingface|deepinfra|cohere|nanogpt|deepseek|kimi|glm|qwen[&type=image|video]

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, x-api-secret');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const provider = req.query.provider;
  const type = req.query.type;
  const apiKey = req.headers['x-api-key'];

  if (!provider) {
    return res.status(400).json({ error: 'Missing provider parameter. Use ?provider=nvidia|xai|huggingface|deepinfra|cohere|nanogpt[&type=image]' });
  }

  if (!apiKey && !(type === 'video' && provider === 'pollinations')) {
    // v4.20: Pollinations video is free and needs no key — let it through without one.
    return res.status(401).json({ error: 'Missing API key. Add your API key in SnoahAI Settings.' });
  }

  const chatConfigs = {
    nvidia: { url: 'https://integrate.api.nvidia.com/v1/chat/completions', name: 'NVIDIA' },
    xai: { url: 'https://api.x.ai/v1/chat/completions', name: 'xAI' },
    huggingface: { url: 'https://router.huggingface.co/v1/chat/completions', name: 'HuggingFace' },
    deepinfra: { url: 'https://api.deepinfra.com/v1/openai/chat/completions', name: 'DeepInfra' },
    cohere: { url: 'https://api.cohere.com/compatibility/v1/chat/completions', name: 'Cohere' },
    nanogpt: { url: 'https://nano-gpt.com/api/v1/chat/completions', name: 'NanoGPT' },
    // v4.17: OpenAI-compatible chat providers (no provider-only fields forwarded — the
    // client only sends the standard chat-completions body, so nothing gets rejected).
    deepseek: { url: 'https://api.deepseek.com/v1/chat/completions', name: 'DeepSeek' },
    kimi: { url: 'https://api.moonshot.ai/v1/chat/completions', name: 'Moonshot Kimi' },
    glm: { url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions', name: 'Zhipu GLM' },
    qwen: { url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions', name: 'Alibaba Qwen' }
  };

  const imageConfigs = {
    nvidia: { url: 'https://integrate.api.nvidia.com/v1/images/generations', name: 'NVIDIA' }
  };

  if (type === 'image') {
    const IMAGE_PROVIDERS = ['nvidia', 'openai', 'ideogram', 'stability', 'leonardo'];
    if (!IMAGE_PROVIDERS.includes(provider)) {
      return res.status(400).json({ error: `Image generation not supported for ${provider}. Supported: ${IMAGE_PROVIDERS.join(', ')}` });
    }
    // v4.17 image providers (all proxied here so the browser never hits CORS):
    if (provider === 'openai' || provider === 'ideogram' || provider === 'stability' || provider === 'leonardo') {
      return handleImageProvider(provider, req, res, apiKey);
    }
    try {
      const body = req.body || {};
      const model = body.model || 'black-forest-labs/flux-schnell';
      const prompt = body.prompt || '';
      const sizeMap = { '1/1': '1024x1024', '16/9': '1344x768', '9/16': '768x1344', '4/3': '1152x896', '3/4': '896x1152' };
      const openAiBody = {
        model,
        prompt,
        n: 1,
        size: sizeMap[body.aspect_ratio] || '1024x1024',
        seed: body.seed != null ? body.seed : 0,
      };

      const openAiRes = await fetch('https://integrate.api.nvidia.com/v1/images/generations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': 'Bearer ' + apiKey,
        },
        body: JSON.stringify(openAiBody),
      });
      
      let data;
      if (openAiRes.ok) {
        data = await openAiRes.json();
        return res.status(openAiRes.status).json(data);
      }
      const openAiErrorText = await openAiRes.text().catch(() => '');

      // Fallback: NVIDIA native genai endpoint for models that are not exposed via OpenAI-compatible path
      const nativeModelPath = String(model)
        .replace(/flux-schnell/ig, 'flux.1-schnell')
        .replace(/flux-dev/ig, 'flux.1-dev')
        .replace(/flux\.1\.1-schnell/ig, 'flux.1-schnell')
        .replace(/flux\.1\.1-dev/ig, 'flux.1-dev');

      const isFlux = nativeModelPath.includes('flux');
      let fallbackBody;
      if (isFlux) {
          fallbackBody = {
              prompt,
              seed: body.seed != null ? body.seed : 0,
              steps: body.steps != null ? body.steps : 4,
              width: sizeMap[body.aspect_ratio] ? parseInt(sizeMap[body.aspect_ratio].split('x')[0]) : 1024,
              height: sizeMap[body.aspect_ratio] ? parseInt(sizeMap[body.aspect_ratio].split('x')[1]) : 1024,
          };
      } else {
          fallbackBody = {
              prompt,
              cfg_scale: body.cfg_scale != null ? body.cfg_scale : 5,
              aspect_ratio: body.aspect_ratio || '1/1',
              seed: body.seed != null ? body.seed : 0,
              steps: body.steps != null ? body.steps : 4,
              negative_prompt: body.negative_prompt || '',
          };
      }

      const nativeRes = await fetch(`https://ai.api.nvidia.com/v1/genai/${nativeModelPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': 'Bearer ' + apiKey,
        },
        body: JSON.stringify(fallbackBody),
      });

      const fallbackData = await nativeRes.json().catch((e) => { console.warn('Failed to parse native response:', e); return {}; });
      
      // Ensure frontend finds the base64 string
      if (fallbackData && fallbackData.artifacts && fallbackData.artifacts.length > 0) {
        if (fallbackData.artifacts[0].base64 && !fallbackData.artifacts[0].b64_json) {
           fallbackData.artifacts[0].b64_json = fallbackData.artifacts[0].base64;
        }
      }

      if (!nativeRes.ok) {
        const upstreamError = (fallbackData && (fallbackData.error || fallbackData.message || fallbackData.detail || fallbackData.title)) || openAiErrorText || 'NVIDIA upstream error';
        return res.status(nativeRes.status || openAiRes.status || 500).json({ error: upstreamError });
      }
      return res.status(nativeRes.status).json(fallbackData);
    } catch (error) {
      console.error(`NVIDIA image proxy error:`, error);
      return res.status(500).json({ error: `Image proxy error: ${error.message}` });
    }
  }

  if (type === 'video') {
    const VIDEO_PROVIDERS = ['runway', 'kling', 'luma', 'fal', 'cogvideox', 'pollinations'];
    if (!VIDEO_PROVIDERS.includes(provider)) {
      return res.status(400).json({ error: `Video generation not supported for ${provider}. Supported: ${VIDEO_PROVIDERS.join(', ')} (Gemini Omni Flash runs direct from the client on the Gemini key).` });
    }
    // v4.20: Pollinations video is free and needs no key — allow the call through without one.
    if (provider === 'pollinations' && !apiKey) {
      return handleVideoProvider(provider, req, res, '', req.headers['x-api-secret']);
    }
    return handleVideoProvider(provider, req, res, apiKey, req.headers['x-api-secret']);
  }

  const config = chatConfigs[provider];
  if (!config) {
    return res.status(400).json({ error: `Unknown provider: ${provider}. Valid providers: ${Object.keys(chatConfigs).join(', ')}` });
  }

  try {
    const response = await fetch(config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify(req.body),
    });

    if (req.body?.stream) {
      res.writeHead(response.status, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'Access-Control-Allow-Origin': '*' });
      const reader = response.body.getReader();
      try { while (true) { const { done, value } = await reader.read(); if (done) break; res.write(value); } } finally { res.end(); }
    } else {
      const data = await response.json();
      return res.status(response.status).json(data);
    }
  } catch (error) {
    console.error(`${config.name} proxy error:`, error);
    return res.status(500).json({ error: `Proxy error: ${error.message}` });
  }
}
// ── v4.17: image providers (DALL-E 3, Ideogram, Stability, Leonardo) ──────────
async function handleImageProvider(provider, req, res, apiKey) {
  const body = req.body || {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
  const action = req.query.action || 'generate';
  try {
    if (provider === 'openai') {
      // DALL-E 3 — OpenAI images API. Size must be one of the three DALL-E 3 sizes.
      const size = ['1024x1024', '1792x1024', '1024x1792'].includes(body.size) ? body.size : '1024x1024';
      const r = await fetch('https://api.openai.com/v1/images/generations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
        body: JSON.stringify({ model: 'dall-e-3', prompt, n: 1, size, quality: body.quality || 'standard' })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: (d.error && d.error.message) || d.message || 'OpenAI image error' });
      return res.status(200).json(d);
    }
    if (provider === 'ideogram') {
      // Ideogram v2 — Api-Key header (not Bearer), image_request envelope.
      const model = ['V_2', 'V_1', 'V_2_TURBO'].includes(body.model) ? body.model : 'V_2';
      const r = await fetch('https://api.ideogram.ai/v1/ideogram-v2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Api-Key': apiKey },
        body: JSON.stringify({ image_request: { model, prompt, aspect_ratio: body.aspect_ratio || 'ASPECT_1_1', magic_prompt_option: 'AUTO', style_type: 'GENERAL' } })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: d.message || d.error || 'Ideogram error' });
      return res.status(200).json(d);
    }
    if (provider === 'stability') {
      // Stability SD3 — multipart/form-data in, raw image bytes out; proxied as base64 JSON.
      const fd = new FormData();
      fd.append('prompt', prompt);
      fd.append('model', body.model || 'sd3.5-large');
      fd.append('output_format', 'png');
      if (body.aspect_ratio) fd.append('aspect_ratio', body.aspect_ratio);
      const r = await fetch('https://api.stability.ai/v2beta/stable-image/generate/sd3', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + apiKey, 'Accept': 'image/*' },
        body: fd
      });
      if (!r.ok) {
        const txt = await r.text().catch(() => '');
        let msg = txt;
        try { const j = JSON.parse(txt); msg = (j.errors && j.errors[0]) || j.message || txt; } catch (_) {}
        return res.status(r.status).json({ error: msg || 'Stability error' });
      }
      const buf = Buffer.from(await r.arrayBuffer());
      return res.status(200).json({ image_b64: buf.toString('base64'), mime: 'image/png' });
    }
    if (provider === 'leonardo') {
      // Leonardo is async: action=start creates a generation, action=status polls it.
      if (action === 'status') {
        const id = req.query.id;
        if (!id) return res.status(400).json({ error: 'Missing generation id' });
        const r = await fetch('https://cloud.leonardo.ai/api/rest/v1/generations/' + encodeURIComponent(id), {
          headers: { 'Authorization': 'Bearer ' + apiKey, 'Accept': 'application/json' }
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return res.status(r.status).json({ error: (d.error && d.error.message) || d.message || 'Leonardo status error' });
        const gen = d.generations_by_pk || d;
        const imgs = gen.generated_images || [];
        return res.status(200).json({ status: gen.status || 'PENDING', url: imgs.length ? imgs[0].url : null, raw: d });
      }
      const w = parseInt(body.width, 10) || 1024;
      const h = parseInt(body.height, 10) || 1024;
      const r = await fetch('https://cloud.leonardo.ai/api/rest/v1/generations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
        body: JSON.stringify({ prompt, modelId: body.modelId || '6bef9f1b-29cb-40c7-b9df-32b51c1f67d3', num_images: 1, width: w, height: h, alchemy: false, public: false })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: (d.error && d.error.message) || d.message || 'Leonardo error' });
      const genId = (d.sdGenerationJob && d.sdGenerationJob.generationId) || d.generationId;
      if (!genId) return res.status(502).json({ error: 'Leonardo did not return a generation id' });
      return res.status(200).json({ generationId: genId });
    }
    return res.status(400).json({ error: 'Unknown image provider: ' + provider });
  } catch (e) {
    console.error(provider + ' image proxy error:', e);
    return res.status(500).json({ error: 'Image proxy error: ' + e.message });
  }
}

// ── v4.17: video providers (async start → poll). Kling JWT is signed HERE on the
// server (HS256, kid = AccessKey) so the secret never has to be signed in the browser. ──
import crypto from 'node:crypto';

function klingJwt(accessKey, secretKey) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: accessKey })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ iss: accessKey, exp: now + 1800, nbf: now - 5 })).toString('base64url');
  const sig = crypto.createHmac('sha256', secretKey).update(header + '.' + payload).digest('base64url');
  return header + '.' + payload + '.' + sig;
}

async function handleVideoProvider(provider, req, res, apiKey, apiSecret) {
  const body = req.body || {};
  const action = req.query.action || 'start';
  try {
    if (provider === 'runway') {
      const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey, 'X-Runway-Version': '2024-11-06' };
      if (action === 'ping') {
        const r = await fetch('https://api.dev.runwayml.com/v1/tasks/00000000-0000-0000-0000-000000000000', { headers });
        return res.status(200).json({ ok: r.status !== 401 && r.status !== 403, status: r.status });
      }
      if (action === 'status') {
        const id = req.query.id;
        if (!id) return res.status(400).json({ error: 'Missing task id' });
        const r = await fetch('https://api.dev.runwayml.com/v1/tasks/' + encodeURIComponent(id), { headers });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return res.status(r.status).json({ error: d.message || 'Runway status error' });
        const out = Array.isArray(d.output) ? d.output : [];
        return res.status(200).json({ status: d.status || 'PENDING', url: out.length ? out[0] : null });
      }
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
      const dur = [5, 10].includes(parseInt(body.duration, 10)) ? parseInt(body.duration, 10) : 5;
      const r = await fetch('https://api.dev.runwayml.com/v1/text_to_video', {
        method: 'POST', headers,
        body: JSON.stringify({ model: 'gen4_turbo', promptText: prompt, ratio: body.ratio || '1280:720', duration: dur })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: d.message || (d.error && d.error.message) || 'Runway error' });
      if (!d.id) return res.status(502).json({ error: 'Runway did not return a task id' });
      return res.status(200).json({ taskId: d.id });
    }
    if (provider === 'kling') {
      if (!apiSecret) return res.status(400).json({ error: 'Kling needs both an Access Key and a Secret Key — add the secret in Settings → Video → Kling.' });
      const token = klingJwt(apiKey, apiSecret);
      const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
      if (action === 'ping') {
        const r = await fetch('https://api.klingai.com/v1/videos/text2video?pageNum=1&pageSize=1', { headers });
        return res.status(200).json({ ok: r.status !== 401 && r.status !== 403, status: r.status });
      }
      if (action === 'status') {
        const id = req.query.id;
        if (!id) return res.status(400).json({ error: 'Missing task id' });
        const r = await fetch('https://api.klingai.com/v1/videos/text2video/' + encodeURIComponent(id), { headers });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return res.status(r.status).json({ error: (d.message || (d.data && d.data.message)) || 'Kling status error' });
        const task = (d.data && d.data.task_info) || {};
        const vids = (task.task_result && task.task_result.videos) || [];
        return res.status(200).json({ status: task.task_status || 'submitted', url: vids.length ? vids[0].url : null });
      }
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
      // v4.20: image-to-video — Kling has a separate image2video endpoint.
      if (body.image) {
        const r = await fetch('https://api.klingai.com/v1/videos/image2video', {
          method: 'POST', headers,
          body: JSON.stringify({ model_name: body.model || 'kling-v2-1', image: body.image, prompt, duration: String([5, 10].includes(parseInt(body.duration, 10)) ? parseInt(body.duration, 10) : 5), aspect_ratio: body.aspect_ratio || '16:9', cfg_scale: 0.5 })
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return res.status(r.status).json({ error: (d.message || (d.data && d.data.message)) || 'Kling error' });
        const taskId = d.data && d.data.task_id;
        if (!taskId) return res.status(502).json({ error: 'Kling did not return a task id' });
        return res.status(200).json({ taskId });
      }
      const r = await fetch('https://api.klingai.com/v1/videos/text2video', {
        method: 'POST', headers,
        body: JSON.stringify({ model_name: body.model || 'kling-v2-1', prompt, duration: String([5, 10].includes(parseInt(body.duration, 10)) ? parseInt(body.duration, 10) : 5), aspect_ratio: body.aspect_ratio || '16:9', cfg_scale: 0.5 })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: (d.message || (d.data && d.data.message)) || 'Kling error' });
      const taskId = d.data && d.data.task_id;
      if (!taskId) return res.status(502).json({ error: 'Kling did not return a task id' });
      return res.status(200).json({ taskId });
    }
    if (provider === 'luma') {
      const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey };
      if (action === 'ping') {
        const r = await fetch('https://api.lumalabs.ai/dream-machine/v1/generations?limit=1', { headers });
        return res.status(200).json({ ok: r.status !== 401 && r.status !== 403, status: r.status });
      }
      if (action === 'status') {
        const id = req.query.id;
        if (!id) return res.status(400).json({ error: 'Missing generation id' });
        const r = await fetch('https://api.lumalabs.ai/dream-machine/v1/generations/' + encodeURIComponent(id), { headers });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return res.status(r.status).json({ error: d.detail || d.message || 'Luma status error' });
        return res.status(200).json({ status: d.state || 'queued', url: d.assets && d.assets.video ? d.assets.video : null });
      }
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
      const r = await fetch('https://api.lumalabs.ai/dream-machine/v1/generations', {
        method: 'POST', headers,
        body: JSON.stringify({ prompt, model: 'ray-2', aspect_ratio: body.aspect_ratio || '16:9', duration: (parseInt(body.duration, 10) >= 9 ? '9s' : '5s') })
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: d.detail || d.message || 'Luma error' });
      if (!d.id) return res.status(502).json({ error: 'Luma did not return a generation id' });
      return res.status(200).json({ taskId: d.id });
    }
    if (provider === 'fal') {
      // v4.19: fal.ai — pay-per-use (free credits work only on fal.ai's own
      // website, not through the API). Queue API: submit → poll status →
      // fetch result. Auth is the
      // literal word "Key" (NOT Bearer); the key is "<key_id>:<key_secret>".
      const FAL_MODELS = {
        'minimax-h3-max': 'minimax/h3-max/text-to-video',
        'kling-1.6': 'fal-ai/kling-video/v1.6/standard/text-to-video',
        'hunyuan': 'fal-ai/hunyuan-video',
        'ltx': 'fal-ai/ltx-video',
        'seedance-1.5-pro': 'fal-ai/bytedance/seedance/v1.5/pro/text-to-video'
      };
      const modelKey = FAL_MODELS[body.model] ? body.model : 'minimax-h3-max';
      const endpoint = FAL_MODELS[modelKey];
      const headers = { 'Content-Type': 'application/json', 'Authorization': 'Key ' + apiKey };
      const qbase = 'https://queue.fal.run/' + endpoint;
      if (action === 'ping') {
        // Auth-only check: a made-up request id → 404 means the key is accepted,
        // 401/403 means it is not. Never starts (or charges for) a render.
        const r = await fetch(qbase + '/requests/00000000-0000-0000-0000-000000000000/status', { headers });
        return res.status(200).json({ ok: r.status !== 401 && r.status !== 403, status: r.status });
      }
      if (action === 'status') {
        const id = req.query.id;
        if (!id) return res.status(400).json({ error: 'Missing request id' });
        const r = await fetch(qbase + '/requests/' + encodeURIComponent(id) + '/status', { headers });
        const d = await r.json().catch(() => ({}));
        const st = String(d.status || '').toUpperCase();
        if (r.status === 202 || st === 'IN_QUEUE' || st === 'IN_PROGRESS') {
          return res.status(200).json({ status: st || 'IN_PROGRESS' });
        }
        if (!r.ok) return res.status(r.status).json({ error: d.detail || d.message || d.error || 'fal.ai status error' });
        if (st === 'FAILED' || st === 'CANCELLED' || d.error) {
          const msg = (d.error && (d.error.message || d.error)) || d.detail || 'fal.ai generation failed';
          return res.status(502).json({ error: msg });
        }
        // 200 + COMPLETED: fetch the result to get the video URL. (COMPLETED
        // alone does not prove success — the result may still carry an error.)
        const rr = await fetch(qbase + '/requests/' + encodeURIComponent(id), { headers });
        const rd = await rr.json().catch(() => ({}));
        if (!rr.ok) return res.status(rr.status).json({ error: rd.detail || rd.message || rd.error || 'fal.ai result error' });
        if (rd.error) return res.status(502).json({ error: (rd.error.message || rd.error) || 'fal.ai generation failed' });
        const vid = (rd && rd.video) || (rd && rd.data && rd.data.video) || (rd && rd.output && rd.output.video) || null;
        const url = vid ? (typeof vid === 'string' ? vid : vid.url) : null;
        if (!url) return res.status(502).json({ error: 'fal.ai did not return a video URL' });
        return res.status(200).json({ status: 'COMPLETED', url });
      }
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
      // Hunyuan does not support 1:1 — fall back to 16:9 for it.
      let aspect = ['16:9', '9:16', '1:1'].includes(body.aspect_ratio) ? body.aspect_ratio : '16:9';
      if (modelKey === 'hunyuan' && aspect === '1:1') aspect = '16:9';
      const dur = [5, 10].includes(parseInt(body.duration, 10)) ? String(parseInt(body.duration, 10)) : '5';
      const input = { prompt, aspect_ratio: aspect };
      if (modelKey === 'kling-1.6' || modelKey === 'minimax-h3-max' || modelKey === 'seedance-1.5-pro') input.duration = dur;
      if (modelKey === 'kling-1.6') input.cfg_scale = 0.5;
      const r = await fetch(qbase, { method: 'POST', headers, body: JSON.stringify(input) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: d.detail || d.message || (d.error && d.error.message) || d.error || 'fal.ai error' });
      if (!d.request_id) return res.status(502).json({ error: 'fal.ai did not return a request id' });
      return res.status(200).json({ taskId: d.request_id });
    }
    if (provider === 'cogvideox') {
      // v4.20: Zhipu BigModel CogVideoX. cogvideox-flash is FREE on Zhipu's
      // official pricing table (standing free pricing, no card); cogvideox is
      // CogVideoX-3 (paid, ~¥1/video). Same Zhipu GLM key as the chat
      // platform — no extra key. Async: POST generations → GET generations/{id}.
      // Response: { id, task_status: 'SUCCESS'|'FAIL'|'PROCESSING',
      // video_result: [{ url, cover_image_url }] }. image_url does image-to-video
      // (URL or base64). NOT yet tested with a real key — labelled free per
      // Zhipu's pricing table.
      const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey };
      const zbase = 'https://open.bigmodel.cn/api/paas/v4/videos/generations';
      if (action === 'ping') {
        // Auth-only check: a made-up id → 404/400 means the key is accepted,
        // 401/403 means it is not. Never starts (or charges for) a render.
        const r = await fetch(zbase + '/00000000-0000-0000-0000-000000000000', { headers });
        return res.status(200).json({ ok: r.status !== 401 && r.status !== 403, status: r.status });
      }
      if (action === 'status') {
        const id = req.query.id;
        if (!id) return res.status(400).json({ error: 'Missing generation id' });
        const r = await fetch(zbase + '/' + encodeURIComponent(id), { headers });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) return res.status(r.status).json({ error: d.msg || d.message || d.error || 'CogVideoX status error' });
        const st = String(d.task_status || '').toUpperCase();
        if (st === 'FAIL' || st === 'FAILED') return res.status(502).json({ error: d.msg || 'CogVideoX generation failed' });
        const vids = Array.isArray(d.video_result) ? d.video_result : [];
        const url = vids.length ? (vids[0].url || null) : null;
        if (st === 'SUCCESS' || st === 'SUCCEED') {
          if (!url) return res.status(502).json({ error: 'CogVideoX did not return a video URL' });
          return res.status(200).json({ status: 'COMPLETED', url });
        }
        return res.status(200).json({ status: st || 'PROCESSING', url: url || null });
      }
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
      const model = ['cogvideox-flash', 'cogvideox'].includes(body.model) ? body.model : 'cogvideox-flash';
      const zbody = { model, prompt };
      if (body.image) zbody.image_url = body.image;
      const r = await fetch(zbase, { method: 'POST', headers, body: JSON.stringify(zbody) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(r.status).json({ error: d.msg || d.message || d.error || 'CogVideoX error' });
      const taskId = d.id || d.task_id || d.request_id;
      if (!taskId) return res.status(502).json({ error: 'CogVideoX did not return a generation id' });
      return res.status(200).json({ taskId });
    }
    if (provider === 'pollinations') {
      // v4.20: Pollinations video — FREE models (seedance, wan, grok-video)
      // via gen.pollinations.ai/video. No key needed; a Pollinations key (from
      // Settings → Image Generation) is used when set, for higher limits. The
      // video URL itself triggers generation when the <video> element loads
      // it, so start just builds the URL and status returns it as ready.
      // NOT yet tested with a real key — labelled free per Pollinations.
      const POLL_MODELS = ['seedance', 'wan', 'grok-video'];
      const modelKey = POLL_MODELS.includes(body.model) ? body.model : 'seedance';
      const pollKey = (apiKey || '').trim();
      if (action === 'ping') {
        const r = await fetch('https://gen.pollinations.ai/video/models');
        return res.status(200).json({ ok: r.status === 200, status: r.status });
      }
      const buildUrl = (prompt, image) => {
        let url = 'https://gen.pollinations.ai/video/' + encodeURIComponent(prompt) + '?model=' + encodeURIComponent(modelKey) + '&duration=' + ([5, 10].includes(parseInt(body.duration, 10)) ? parseInt(body.duration, 10) : 5) + '&aspectRatio=' + encodeURIComponent(body.aspect_ratio || '16:9') + '&nologo=true';
        if (image) url += '&image=' + encodeURIComponent(image);
        if (pollKey) url += '&key=' + encodeURIComponent(pollKey);
        return url;
      };
      if (action === 'status') {
        // The task id IS the video URL (built at start). Hand it back as ready.
        const url = req.query.id;
        if (!url) return res.status(400).json({ error: 'Missing video url' });
        return res.status(200).json({ status: 'COMPLETED', url });
      }
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return res.status(400).json({ error: 'Missing prompt' });
      return res.status(200).json({ taskId: buildUrl(prompt, body.image || null) });
    }
    return res.status(400).json({ error: 'Unknown video provider: ' + provider });
  } catch (e) {
    console.error(provider + ' video proxy error:', e);
    return res.status(500).json({ error: 'Video proxy error: ' + e.message });
  }
}
