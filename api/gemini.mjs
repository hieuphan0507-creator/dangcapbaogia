const ALLOWED_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-4-neon',
  'gemini-4-carbon',
]);

const DEFAULT_MODEL = 'gemini-4-hydrogen';

const FALLBACK_CHAINS = {
  'gemini-4-hydrogen': ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
  'gemini-3.8-flash': ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-hydrogen'],
  'gemini-3.5-flash-lite': ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4-hydrogen'],
  'gemini-4-neon': ['gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
  'gemini-4-carbon': ['gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
};

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 18000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildGenerationConfig(model, userConfig = {}) {
  const cfg = {
    temperature: 0.1,
    ...userConfig,
  };
  if (model.startsWith('gemini-4-')) {
    cfg.thinkingConfig = {
      thinkingLevel: userConfig?.thinkingConfig?.thinkingLevel || 'low',
    };
  } else {
    delete cfg.thinkingConfig;
  }
  return cfg;
}

async function callModel(model, contents, apiKey, userConfig) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents,
        generationConfig: buildGenerationConfig(model, userConfig),
      }),
      signal: controller.signal,
    });

    const text = await upstream.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return { status: upstream.status, ok: upstream.ok, data };
  } finally {
    clearTimeout(timer);
  }
}

export function GET() {
  return Response.json({
    configured: Boolean(process.env.GEMINI_API_KEY),
    defaultModel: DEFAULT_MODEL,
  });
}

export async function POST(request) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON request body' }, { status: 400 });
  }

  const clientKey = typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : '';
  const apiKey = clientKey || process.env.GEMINI_API_KEY || '';
  if (!apiKey) {
    return Response.json(
      { error: 'GEMINI_API_KEY is not configured on Vercel and no client key was provided.' },
      { status: 400 }
    );
  }

  const requestedModel = typeof payload?.model === 'string' ? payload.model.trim() : '';
  const primaryModel = ALLOWED_MODELS.has(requestedModel) ? requestedModel : DEFAULT_MODEL;
  const contents = payload?.contents;
  if (!Array.isArray(contents) || !contents.length) {
    return Response.json({ error: 'Missing contents array' }, { status: 400 });
  }

  const userConfig =
    payload?.generationConfig && typeof payload.generationConfig === 'object'
      ? payload.generationConfig
      : {};

  const chain = FALLBACK_CHAINS[primaryModel] || [primaryModel, 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
  const attempts = [];
  let lastResult = null;

  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    try {
      let res = await callModel(model, contents, apiKey, userConfig);
      attempts.push({ model, status: res.status });

      // Retry once quickly on transient high demand for the primary model before falling back
      if (!res.ok && RETRYABLE_STATUSES.has(res.status) && i === 0) {
        await sleep(500);
        res = await callModel(model, contents, apiKey, userConfig);
        attempts.push({ model, status: res.status, retry: true });
      }

      if (res.ok) {
        const body = res.data && typeof res.data === 'object' ? { ...res.data } : { data: res.data };
        body._meta = { modelUsed: model, requestedModel: primaryModel, attempts };
        return Response.json(body, {
          status: 200,
          headers: { 'X-Gemini-Model-Used': model },
        });
      }

      lastResult = res;
      if (!RETRYABLE_STATUSES.has(res.status) && res.status !== 404) {
        // Non-retryable error (e.g., invalid API key 400/401/403)
        return Response.json(res.data, { status: res.status });
      }
    } catch (err) {
      const isTimeout = err?.name === 'AbortError';
      attempts.push({ model, status: isTimeout ? 504 : 502, error: err?.message || 'Fetch failed' });
      lastResult = {
        status: isTimeout ? 504 : 502,
        data: { error: { message: isTimeout ? `Model ${model} timeout` : err?.message || 'Network error' } },
      };
    }
  }

  const finalStatus = lastResult?.status || 503;
  const finalBody =
    lastResult?.data && typeof lastResult.data === 'object'
      ? { ...lastResult.data, _meta: { attempts } }
      : { error: { message: 'All Gemini fallback models failed' }, _meta: { attempts } };

  return Response.json(finalBody, { status: finalStatus });
}
