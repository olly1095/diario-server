// Conserva l'ultima foto dei progressi inviata dal TamaPoke.
// PUT con la chiave di scrittura (la sa solo il TamaPoke); GET con la chiave di
// lettura, che e' il suo SHA-256: chi legge non puo' scrivere.
const LUNGHEZZA = 649;
const SCADE = 180 * 86400; // sei mesi senza invii e la foto sparisce
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization',
  'Access-Control-Expose-Headers': 'X-Quando',
  'Access-Control-Max-Age': '86400',
  'Cache-Control': 'no-store',
};
const rispondi = (testo, status) => new Response(testo, { status, headers: CORS });

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return rispondi(null, 204);
    if (new URL(req.url).pathname !== '/foto') return rispondi('Diario TamaPoke', 200);
    const k = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '')?.[1];
    if (!k) return rispondi('Chiave mancante', 401);

    if (req.method === 'PUT') {
      if (Number(req.headers.get('Content-Length')) !== LUNGHEZZA) return rispondi('Dati non validi', 400);
      const corpo = await req.arrayBuffer();
      if (corpo.byteLength !== LUNGHEZZA) return rispondi('Dati non validi', 400);
      const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(k));
      const lettura = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
      await env.DIARIO.put(lettura, corpo, { metadata: { t: Date.now() }, expirationTtl: SCADE });
      return rispondi('ok', 200);
    }
    if (req.method === 'GET') {
      const { value, metadata } = await env.DIARIO.getWithMetadata(k, 'arrayBuffer');
      if (!value) return rispondi('Nessun dato', 404);
      return new Response(value, {
        headers: { ...CORS, 'Content-Type': 'application/octet-stream', 'X-Quando': String(metadata?.t || 0) },
      });
    }
    return rispondi('Metodo non ammesso', 405);
  },
};
