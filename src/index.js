// Conserva l'ultima foto dei progressi inviata dal TamaPoke e le istantanee.
// PUT con la chiave di scrittura (la sa solo il TamaPoke); GET con la chiave di
// lettura, che e' il suo SHA-256: chi legge non puo' scrivere.
const LUNGHEZZE = [649, 887, 943]; // progressi, + strumenti, + viaggi
const MAX_JPEG = 400000;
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

const chiaveLettura = async (k) => {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(k));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

// /ricordi                  GET: elenco    /ricordi/<id>-<ora>  GET: JPEG, PUT: dal TamaPoke
async function ricordi(req, env, k, nome) {
  if (req.method === 'PUT' && nome) {
    const n = Number(req.headers.get('Content-Length'));
    const d = /^(\d{1,4}),(\d{1,3}),(\d{1,10})$/.exec(req.headers.get('X-Dati') || '');
    if (!d || !(n > 100 && n <= MAX_JPEG)) return rispondi('Dati non validi', 400);
    const corpo = await req.arrayBuffer();
    const b = new Uint8Array(corpo);
    if (b.length > MAX_JPEG || b[0] !== 0xff || b[1] !== 0xd8) return rispondi('Dati non validi', 400);
    const t = Date.now() - Number(d[3]) * 1000;
    await env.DIARIO.put(`${await chiaveLettura(k)}:${nome}`, corpo, {
      metadata: { sp: Number(d[1]), lv: Number(d[2]), t }, expirationTtl: SCADE,
    });
    return rispondi('ok', 201);
  }
  if (req.method !== 'GET') return rispondi('Metodo non ammesso', 405);
  if (!nome) {
    const { keys } = await env.DIARIO.list({ prefix: `${k}:` });
    return new Response(JSON.stringify(keys.map((x) => ({ k: x.name.slice(65), ...x.metadata }))), {
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }
  const v = await env.DIARIO.get(`${k}:${nome}`, 'arrayBuffer');
  return v ? new Response(v, { headers: { ...CORS, 'Content-Type': 'image/jpeg' } }) : rispondi('Nessun dato', 404);
}

// Storico della batteria, un punto a ogni invio: [ora, carica %, 1 se col cavo].
// La carica c'e' dal firmware 1.67.9 (byte 91 dello stato, bit 7 del byte 1).
const PUNTI = 300;
async function segnaBatteria(env, lettura, corpo) {
  const b = new Uint8Array(corpo);
  const v = /^1\.67\.(\d+)$/.exec(new TextDecoder().decode(b.slice(84, 91)).replace(/\0.*$/s, ''));
  if (!v || Number(v[1]) < 9 || b[91] > 100) return;
  const chiave = `b:${lettura}`;
  const l = (await env.DIARIO.get(chiave, 'json')) || [];
  l.push([Date.now(), b[91], b[1] & 128 ? 1 : 0]);
  await env.DIARIO.put(chiave, JSON.stringify(l.slice(-PUNTI)), { expirationTtl: SCADE });
}

// Aggiornamenti del TamaPoke: stessi file pubblicati sul sito, serviti da qui
// perche' la scheda raggiunge di sicuro questo server. Nessuna chiave: sono pubblici.
const SITO = 'https://olly1095.github.io/Diario-tamapoke/installa/ota/';
async function aggiornamenti(req, nome) {
  if (req.method !== 'GET') return rispondi('Metodo non ammesso', 405);
  const v = /^app-([0-9.]{1,11})\.bin$/.exec(nome);
  if (!v && nome !== 'ota.txt') return rispondi('Nessun dato', 404);
  // L'elenco va letto sempre fresco: una copia in cache nasconderebbe la versione nuova.
  const r = await fetch(SITO + (v ? `v${v[1]}/` : '') + nome + (v ? '' : `?t=${Date.now()}`),
    { headers: { 'Accept-Encoding': 'identity' }, ...(v ? {} : { cf: { cacheTtl: 0 } }) });
  if (!r.ok) return rispondi('Nessun dato', 502);
  if (!v) return new Response(await r.arrayBuffer(), { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store, no-transform' } });
  // La scheda vuole la lunghezza esatta, mai una risposta a blocchi. A monte il file
  // puo' arrivare compresso e senza lunghezza: lo si legge tutto (circa 6 MB) e poi
  // si risponde, cosi' la misura e' sempre quella vera.
  const corpo = await r.arrayBuffer();
  if (new Uint8Array(corpo, 0, 1)[0] !== 0xe9) return rispondi('File non valido', 502);
  return new Response(corpo, {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(corpo.byteLength), 'Cache-Control': 'no-transform' },
  });
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return rispondi(null, 204);
    const via = new URL(req.url).pathname;
    const ric = /^\/ricordi(?:\/(\d{1,5}-\d{1,10}))?$/.exec(via);
    const agg = /^\/ota\/([\w.-]{1,40})$/.exec(via);
    if (agg) return aggiornamenti(req, agg[1]);
    if (via !== '/foto' && via !== '/batteria' && !ric) return rispondi('Diario TamaPoke', 200);
    const k = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '')?.[1];
    if (!k) return rispondi('Chiave mancante', 401);

    if (ric) return ricordi(req, env, k, ric[1]);
    if (via === '/batteria') {
      if (req.method !== 'GET') return rispondi('Metodo non ammesso', 405);
      return new Response((await env.DIARIO.get(`b:${k}`)) || '[]', { headers: { ...CORS, 'Content-Type': 'application/json' } });
    }
    if (req.method === 'PUT') {
      if (!LUNGHEZZE.includes(Number(req.headers.get('Content-Length')))) return rispondi('Dati non validi', 400);
      const corpo = await req.arrayBuffer();
      if (!LUNGHEZZE.includes(corpo.byteLength)) return rispondi('Dati non validi', 400);
      const lettura = await chiaveLettura(k);
      await env.DIARIO.put(lettura, corpo, { metadata: { t: Date.now() }, expirationTtl: SCADE });
      await segnaBatteria(env, lettura, corpo).catch(() => {}); // mai bloccare i progressi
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
