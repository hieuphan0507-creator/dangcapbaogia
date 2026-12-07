const ALLOWED_MODELS = new Set([
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-3.5-flash-lite',
]);

const DEFAULT_MODEL = 'gemini-4-hydrogen';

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
  const model = ALLOWED_MODELS.has(requestedModel) ? requestedModel : DEFAULT_MODEL;
  const contents = payload?.contents;
  if (!Array.isArray(contents) || !contents.length) {
    return Response.json({ error: 'Missing contents array' }, { status: 400 });
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  try {
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({ contents }),
    });

    const text = await upstream.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }

    return Response.json(data, { status: upstream.status });
  } catch (err) {
    console.error('Gemini proxy error:', err);
    return Response.json(
      { error: err?.message || 'Failed to reach Gemini API' },
      { status: 502 }
    );
  }
}
