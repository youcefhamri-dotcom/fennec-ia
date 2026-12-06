/**
 * Fennec IA DZ v3.2 — Cloudflare Worker Proxy (0 € / Sans Clé côté Public)
 * - Modèle imposé : gemini-3.5-flash-lite (zéro 404) + secours gemini-2.0-flash
 * - Timeouts stricts AbortSignal.timeout(8000) sur Gemini & Groq (Règle 17)
 * - Cache Edge Cloudflare 15 min + Quota journalier par IP
 */

const ALLOWED_ORIGINS = [
  'https://youcefhamri-dotcom.github.io',
  'http://localhost:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
];

const DAILY_IP_LIMIT = 25;
const memRateMap = new Map();

function getCorsHeaders(origin) {
  const allowed = (!origin || ALLOWED_ORIGINS.some(o => origin.startsWith(o)) || origin.endsWith('.pages.dev'))
    ? (origin || '*')
    : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Fennec-Client',
    'Content-Type': 'application/json; charset=utf-8'
  };
}

async function checkRateLimit(ip, env) {
  const today = new Date().toISOString().slice(0, 10);
  const key = `rl:${today}:${ip}`;

  if (env.FENNEC_KV) {
    const current = parseInt((await env.FENNEC_KV.get(key)) || '0', 10);
    if (current >= DAILY_IP_LIMIT) return { allowed: false, remaining: 0 };
    await env.FENNEC_KV.put(key, String(current + 1), { expirationTtl: 86400 });
    return { allowed: true, remaining: DAILY_IP_LIMIT - current - 1 };
  }

  const count = memRateMap.get(key) || 0;
  if (count >= DAILY_IP_LIMIT) return { allowed: false, remaining: 0 };
  memRateMap.set(key, count + 1);
  return { allowed: true, remaining: DAILY_IP_LIMIT - count - 1 };
}

async function hashPrompt(str) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const headers = getCorsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== 'POST') {
      return new Response(JSON.stringify({ status: 'ok', service: 'Fennec IA Proxy v3.2 DZ' }), { status: 200, headers });
    }

    try {
      const ip = request.headers.get('CF-Connecting-IP') || 'anonymous';
      const body = await request.json();
      const userText = String(body.userText || '').trim().slice(0, 1500);
      const systemPrompt = String(body.systemPrompt || '').trim().slice(0, 2500);
      const spokenMode = Boolean(body.spokenMode);
      const history = Array.isArray(body.history) ? body.history.slice(-6) : [];

      if (!userText) {
        return new Response(JSON.stringify({ error: 'Empty prompt' }), { status: 400, headers });
      }

      const cache = caches.default;
      const cacheId = await hashPrompt(`${systemPrompt.slice(0, 120)}|${userText}`);
      const cacheReq = new Request(`https://fennec-cache.internal/${cacheId}`, { method: 'GET' });

      if (history.length <= 1) {
        const cachedRes = await cache.match(cacheReq);
        if (cachedRes) {
          const cachedData = await cachedRes.json();
          return new Response(JSON.stringify({ ...cachedData, cached: true }), { status: 200, headers });
        }
      }

      const rl = await checkRateLimit(ip, env);
      if (!rl.allowed) {
        return new Response(JSON.stringify({
          answer: 'خويا العزيز، استعملت الحصة المجانية تاع اليوم (25 سؤال). تقدر تحط مفتاح Gemini API مجاني تاعك في زر ⚙️ الفوق باش تهدر بلا حدود، ولا ارجع غدوة مرحبا بيك! 🇩🇿🦊',
          rateLimited: true,
          remaining: 0
        }), { status: 200, headers });
      }

      const rawKeys = (env.GEMINI_KEYS || '').split(/[\n,;]+/).map(k => k.trim()).filter(Boolean);
      const shuffledKeys = rawKeys.sort(() => Math.random() - 0.5);
      const models = ['gemini-3.5-flash-lite', 'gemini-2.0-flash'];

      const contents = [
        ...history.map(m => ({
          role: m.role === 'bot' ? 'model' : 'user',
          parts: [{ text: String(m.text || '').slice(0, 800) }]
        })),
        { role: 'user', parts: [{ text: userText }] }
      ];

      const geminiPayload = {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        tools: [{ google_search: {} }],
        generationConfig: {
          temperature: 0.72,
          maxOutputTokens: spokenMode ? 420 : 900
        }
      };

      for (const key of shuffledKeys) {
        for (const model of models) {
          try {
            const res = await fetch(
              `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(8000),
                body: JSON.stringify(geminiPayload)
              }
            );
            if (!res.ok) continue;
            const data = await res.json();
            const answer = data?.candidates?.[0]?.content?.parts?.map(p => p.text).filter(Boolean).join('\n');
            if (answer) {
              const resultObj = { answer, model, remaining: rl.remaining };
              if (history.length <= 1) {
                ctx.waitUntil(cache.put(cacheReq, new Response(JSON.stringify(resultObj), {
                  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900' }
                })));
              }
              return new Response(JSON.stringify(resultObj), { status: 200, headers });
            }
          } catch (_) {}
        }
      }

      if (env.GROQ_API_KEY) {
        try {
          const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${env.GROQ_API_KEY}`
            },
            signal: AbortSignal.timeout(8000),
            body: JSON.stringify({
              model: 'llama-3.3-70b-versatile',
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userText }
              ],
              max_tokens: spokenMode ? 400 : 800,
              temperature: 0.7
            })
          });
          if (groqRes.ok) {
            const groqData = await groqRes.json();
            const answer = groqData?.choices?.[0]?.message?.content;
            if (answer) {
              return new Response(JSON.stringify({ answer, model: 'groq-fallback', remaining: rl.remaining }), { status: 200, headers });
            }
          }
        } catch (_) {}
      }

      return new Response(JSON.stringify({
        answer: 'سمحلي خويا، السيرفر راهو معمر بزاف هاد الدقيقة. عاود جرب بعد ثواني! 🦊'
      }), { status: 200, headers });

    } catch (err) {
      return new Response(JSON.stringify({ error: 'Proxy error', details: String(err.message || err) }), { status: 500, headers });
    }
  }
};
