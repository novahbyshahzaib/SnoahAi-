// SnoahAI — Browser Agent Proxy
// Deployed as a Vercel serverless function at /api/browser
// Fetches the full content of a URL via Jina AI Reader and returns clean Markdown.
// Also supports DuckDuckGo search when ?q= is provided (via the DuckDuckGo
// Instant Answer API, with a Jina Reader + DuckDuckGo HTML fallback that works
// from Vercel datacenter IPs), and Gemini-grounded search when ?q= is provided
// with &grounded=1 (uses the server GEMINI_API_KEY with Google Search
// grounding — a higher-quality supplement when its quota allows).

// Parse the Markdown Jina Reader returns for a DuckDuckGo HTML results page
// (https://html.duckduckgo.com/html/?q=...). Results appear as:
//   ## [Title](https://duckduckgo.com/l/?uddg=<real-url>&rut=...)
//   [snippet text](https://duckduckgo.com/l/?uddg=...)
// The real destination URL is URL-encoded in the `uddg` query parameter.
// Returns [{ title, url, snippet }].
function parseDdgHtmlMarkdown(md) {
  const results = [];
  const blocks = String(md || '').split(/\n## \[/);
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i];
    const closeBracket = block.indexOf('](');
    if (closeBracket === -1) continue;
    const title = block.slice(0, closeBracket).trim();
    const closeParen = block.indexOf(')', closeBracket + 2);
    if (closeParen === -1) continue;
    let href = block.slice(closeBracket + 2, closeParen).trim();
    try {
      const u = new URL(href, 'https://duckduckgo.com');
      const uddg = u.searchParams.get('uddg');
      if (uddg) href = uddg;
    } catch {}
    if (!title || !href || href.includes('duckduckgo.com')) continue;
    // Snippet: the longest bracketed link text in this block that reads like
    // a sentence (not a bare domain or URL).
    let snippet = '';
    const linkRe = /\[([^\]]{40,600})\]\([^)]*\)/g;
    let m;
    while ((m = linkRe.exec(block)) !== null) {
      const txt = m[1].replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
      if (txt.length > snippet.length && /[a-zA-Z]/.test(txt) && !/^https?:\/\//.test(txt)) snippet = txt;
    }
    if (!snippet) {
      snippet = block
        .replace(/\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/[#*_|>`]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 300);
    }
    results.push({ title, url: href, snippet: snippet.slice(0, 500) });
    if (results.length >= 5) break;
  }
  return results;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const query = req.method === 'POST' ? req.body?.q : req.query?.q;
  const url   = req.method === 'POST' ? req.body?.url : req.query?.url;
  const grounded = req.method === 'POST' ? req.body?.grounded : req.query?.grounded;

  // ── Gemini-grounded search mode (server key, works from Vercel) ───────
  // ?q=QUERY&grounded=1 — calls Gemini with Google Search grounding using
  // the server GEMINI_API_KEY. Same-origin call from the browser, Google API
  // call server-side, so it works from Vercel IPs and from any browser.
  // Returns { results, text, sources, queries, provider }.
  if (query && (grounded === '1' || grounded === true || grounded === 'true')) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(503).json({ error: 'Grounded search is not set up yet.' });
    }
    try {
      const models = ['gemini-2.0-flash', 'gemini-2.5-flash'];
      let lastErr = null;
      for (const model of models) {
        try {
          const r = await fetch(
            'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + apiKey,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: query }] }],
                tools: [{ google_search: {} }],
              }),
              signal: AbortSignal.timeout(20000),
            }
          );
          if (!r.ok) {
            const errText = await r.text().catch(() => '');
            lastErr = new Error('Gemini grounding HTTP ' + r.status + (errText ? ': ' + errText.slice(0, 200) : ''));
            if (r.status === 400 || r.status === 401 || r.status === 403) break;
            continue;
          }
          const data = await r.json();
          const parts = data.candidates?.[0]?.content?.parts || [];
          const text = parts.map((p) => p.text || '').join('').trim();
          const meta = data.candidates?.[0]?.groundingMetadata || {};
          const srcMap = new Map();
          (meta.groundingChunks || []).forEach((ch) => {
            if (ch.web?.uri) srcMap.set(ch.web.uri, { uri: ch.web.uri, title: ch.web.title || ch.web.uri });
          });
          (meta.groundingAttributions || []).forEach((a) => {
            if (a.web?.uri) srcMap.set(a.web.uri, { uri: a.web.uri, title: a.web.title || a.web.uri });
          });
          const sources = Array.from(srcMap.values());
          const queries = meta.webSearchQueries || [query];
          if (!text && !sources.length) {
            lastErr = new Error('Gemini grounding returned no content');
            continue;
          }
          const results = sources.slice(0, 5).map((s) => ({
            title: s.title,
            url: s.uri,
            snippet: text ? text.slice(0, 300) : s.title,
          }));
          return res.status(200).json({ results, text, sources, queries, provider: 'Gemini grounding' });
        } catch (e) {
          lastErr = e;
          continue;
        }
      }
      throw lastErr || new Error('Grounded search failed');
    } catch (err) {
      console.error('Gemini grounding search error:', err);
      return res.status(500).json({ error: 'Grounded search failed: ' + err.message });
    }
  }

  // ── DuckDuckGo search mode ─────────────────────────────────────────────
  // ?q=QUERY — first tries the DuckDuckGo Instant Answer API (fast when it
  // works). From Vercel datacenter IPs it returns an empty body, so on any
  // failure it falls back to Jina Reader fetching the DuckDuckGo HTML results
  // page (r.jina.ai works from Vercel, and Jina — not Vercel — fetches DDG,
  // so DDG does not block it). Returns { results: [{title, url, snippet}] }.
  if (query) {
    // 1) DuckDuckGo Instant Answer API.
    try {
      const ddgUrl = 'https://api.duckduckgo.com/?q=' +
        encodeURIComponent(query) +
        '&format=json&no_html=1&skip_disambig=1&t=SnoahAI';

      const r = await fetch(ddgUrl, {
        headers: { 'User-Agent': 'SnoahAI/1.0 (+https://snoah.vercel.app)' },
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) {
        const d = await r.json();
        const results = [];
        if (d.AbstractText) {
          results.push({
            title: d.Heading || query,
            url: d.AbstractURL || 'https://duckduckgo.com/?q=' + encodeURIComponent(query),
            snippet: d.AbstractText,
          });
        }
        (d.RelatedTopics || []).slice(0, 6).forEach(t => {
          if (t.Text && t.FirstURL) {
            results.push({ title: t.Text.split(' - ')[0] || t.Text, url: t.FirstURL, snippet: t.Text });
          }
        });
        if (d.Answer && !results.some(x => x.snippet === d.Answer)) {
          results.unshift({ title: 'DuckDuckGo Answer', url: 'https://duckduckgo.com/?q=' + encodeURIComponent(query), snippet: d.Answer });
        }
        if (results.length) return res.status(200).json({ results: results.slice(0, 5) });
      }
    } catch (e) {
      console.warn('DuckDuckGo Instant Answer failed, trying Jina HTML fallback:', e.message);
    }

    // 2) Fallback: Jina Reader + DuckDuckGo HTML results page.
    try {
      const jinaUrl = 'https://r.jina.ai/https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
      const r = await fetch(jinaUrl, {
        headers: {
          'Accept': 'text/plain',
          'User-Agent': 'SnoahAI/1.0 (+https://snoah.vercel.app)',
          'X-Return-Format': 'markdown',
        },
        signal: AbortSignal.timeout(25000),
      });
      if (!r.ok) throw new Error('Jina reader HTTP ' + r.status);
      const md = await r.text();
      const results = parseDdgHtmlMarkdown(md);
      if (!results.length) throw new Error('DuckDuckGo search returned no results');
      return res.status(200).json({ results: results.slice(0, 5) });
    } catch (err) {
      console.error('DuckDuckGo search error:', err);
      return res.status(500).json({ error: 'DuckDuckGo search failed: ' + err.message });
    }
  }

  // ── URL browsing mode (Agentic Web Search) ─────────────────────────────
  if (!url) {
    return res.status(400).json({ error: 'Provide ?url=URL to browse a page or ?q=QUERY to search.' });
  }

  // Basic URL validation
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error('Invalid protocol');
  } catch {
    return res.status(400).json({ error: 'Invalid URL. Must start with http:// or https://' });
  }

  try {
    // Use Jina AI Reader — free, no API key, returns clean Markdown
    const jinaUrl = 'https://r.jina.ai/' + url;
    const r = await fetch(jinaUrl, {
      headers: {
        'Accept': 'text/plain',
        'User-Agent': 'SnoahAI/1.0 (+https://snoah.vercel.app)',
        'X-Return-Format': 'markdown',
      },
      signal: AbortSignal.timeout(25000),
    });

    if (!r.ok) throw new Error('Jina reader HTTP ' + r.status);

    let text = await r.text();

    // Trim to ~8000 chars to save tokens (roughly 2000 tokens)
    if (text.length > 8000) {
      text = text.substring(0, 8000) + '\n\n[Content truncated for token efficiency]';
    }

    return res.status(200).json({
      url,
      content: text,
      title: parsedUrl.hostname,
    });
  } catch (err) {
    console.error('Browser proxy error:', err);
    return res.status(500).json({ error: 'Could not fetch URL: ' + err.message });
  }
}
