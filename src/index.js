// Conserva l'ultima foto dei progressi inviata dal TamaPoke e le istantanee.
// PUT con la chiave di scrittura (la sa solo il TamaPoke); GET con la chiave di
// lettura, che e' il suo SHA-256: chi legge non puo' scrivere.
const LUNGHEZZE = [649, 887, 943]; // progressi, + strumenti, + viaggi
const MAX_JPEG = 400000;
const SCADE = 180 * 86400; // sei mesi senza invii e la foto sparisce
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Diario',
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
// Appena pubblicata una versione, il sito puo' dare per minuti l'elenco vecchio. Ogni
// versione ha anche l'elenco nella SUA cartella, un indirizzo mai chiesto prima: si
// guarda li' se ne esiste una piu' nuova di quella annunciata.
async function piuNuovo(t) {
  const v = /^versao (\d+)\.(\d+)\.(\d+)$/m.exec(t);
  if (!v) return t;
  const n = Number(v[3]);
  const provate = await Promise.all([5, 4, 3, 2, 1].map(async (k) => {
    const ver = `${v[1]}.${v[2]}.${n + k}`;
    try {
      const r = await fetch(`${SITO}v${ver}/ota.txt`, { headers: { 'Accept-Encoding': 'identity' }, cf: { cacheTtl: 0 } });
      const x = r.ok ? await r.text() : '';
      return x.startsWith('TPOTA 1\n') && x.includes(`\nversao ${ver}\n`) && x.trimEnd().endsWith('fim') ? x : '';
    } catch { return ''; }
  }));
  return provate.find(Boolean) || t;
}
async function aggiornamenti(req, nome) {
  if (req.method !== 'GET') return rispondi('Metodo non ammesso', 405);
  const v = /^app-([0-9.]{1,11})\.bin$/.exec(nome);
  if (!v && nome !== 'ota.txt') return rispondi('Nessun dato', 404);
  // L'elenco va letto sempre fresco: una copia in cache nasconderebbe la versione nuova.
  const r = await fetch(SITO + (v ? `v${v[1]}/` : '') + nome + (v ? '' : `?t=${Date.now()}`),
    { headers: { 'Accept-Encoding': 'identity' }, ...(v ? {} : { cf: { cacheTtl: 0 } }) });
  if (!r.ok) return rispondi('Nessun dato', 502);
  if (!v) return new Response(await piuNuovo(await r.text()), { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store, no-transform' } });
  // La scheda vuole la lunghezza esatta, mai una risposta a blocchi. A monte il file
  // puo' arrivare compresso e senza lunghezza: lo si legge tutto (circa 6 MB) e poi
  // si risponde, cosi' la misura e' sempre quella vera.
  const corpo = await r.arrayBuffer();
  if (new Uint8Array(corpo, 0, 1)[0] !== 0xe9) return rispondi('File non valido', 502);
  return new Response(corpo, {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(corpo.byteLength), 'Cache-Control': 'no-transform' },
  });
}

// ---------- telecomando
// Un oggetto per TamaPoke tiene la coda dei comandi: la scheda la chiede ogni pochi
// secondi, l'app ci scrive. L'app usa una chiave a parte, nata sulla scheda dopo la
// conferma col dito: qui ne arriva solo l'impronta, e la decide sempre la scheda.
// Chi ha la sola chiave di lettura non puo' comandare niente.
const VITA = 45 * 60000; // un comando non ritirato in 45 minuti scade
const VIVO = [943, 1479]; // progressi, e da 1.67.13 anche la lotta in corso
export class Telecomando {
  constructor(stato) {
    this.m = stato.storage;
    this.app = 0; // ultima volta che l'app guardava
    stato.blockConcurrencyWhile(async () => {
      this.d = (await this.m.get('d')) || { h: '', id: 0, coda: [], esiti: [], visto: 0, ascolto: 0 };
      this.vivo = (await this.m.get('vivo')) || null;
      this.vt = (await this.m.get('vt')) || 0;
    });
    this.scritto = 0;
  }
  async salva() { this.scritto = Date.now(); await this.m.put('d', this.d); }
  esito(id, r) {
    const c = this.d.coda.find((x) => x.id === id);
    if (!c) return false;
    this.d.coda = this.d.coda.filter((x) => x !== c);
    this.d.esiti = [...this.d.esiti, { ...c, r, q: Date.now() }].slice(-20);
    return true;
  }
  scadi() {
    let via = false;
    for (const c of [...this.d.coda]) if (Date.now() - c.t > VITA) via = this.esito(c.id, 6) || via;
    return via;
  }
  async fetch(req) {
    const via = new URL(req.url).pathname, d = this.d, ora = Date.now();
    if (via === '/recupero') return Response.json(this.vivo ? { vt: this.vt, vivo: base64(this.vivo) } : {});
    let cambia = this.scadi();
    if (via === '/scheda') {
      const h = req.headers.get('X-Tel') || '';
      if (!/^[0-9a-f]{64}$/.test(h)) return rispondi('Dati non validi', 400);
      if (h !== d.h) { d.h = h; d.coda = []; d.esiti = []; cambia = true; }
      for (const x of (req.headers.get('X-Esiti') || '').split(',')) {
        const v = /^(\d{1,10}):(\d{1,2})$/.exec(x);
        if (v) cambia = this.esito(Number(v[1]), Number(v[2])) || cambia;
      }
      const ascolto = req.headers.get('X-Ascolto') === '1' ? 1 : 0;
      if (ascolto !== d.ascolto) { d.ascolto = ascolto; cambia = true; }
      d.visto = ora;
      const b = await req.arrayBuffer();
      if (VIVO.includes(b.byteLength)) {
        this.vivo = b; this.vt = ora;
        // dal vivo arriva piu' volte al secondo: sul disco basta ogni tanto
        if (ora - (this.vs || 0) > 20000) { this.vs = ora; await this.m.put({ vivo: b, vt: ora }); }
      }
      if (cambia || ora - this.scritto > 300000) await this.salva();
      const righe = d.coda.slice(0, 4).map((c) => `${c.id} ${c.tipo} ${c.arg}\n`).join('');
      return new Response(`1 ${ora - this.app < 9000 ? 1 : 0}\n${righe}`, { headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store, no-transform' } });
    }
    // da qui in poi: l'app
    if (!d.h) return rispondi('Il TamaPoke non si e\' ancora collegato', 409);
    if (req.headers.get('X-Impronta') !== d.h) return rispondi('Telecomando non abbinato', 403);
    this.app = ora;
    if (req.method === 'POST') {
      const c = await req.json().catch(() => null);
      const ok = (n, a) => Number.isInteger(n) && n >= 0 && n <= a;
      if (!c || !ok(c.tipo, 99) || !ok(c.arg, 65535)) return rispondi('Dati non validi', 400);
      if (d.coda.length >= 10) return rispondi('Troppi comandi in attesa', 429);
      d.id = Math.max(d.id + 1, Math.floor(ora / 1000));
      d.coda.push({ id: d.id, tipo: c.tipo, arg: c.arg, t: ora });
      cambia = true;
    } else if (req.method === 'DELETE') { d.coda = []; cambia = true; }
    if (cambia) await this.salva();
    let vivo = '';
    if (this.vivo) for (const x of new Uint8Array(this.vivo)) vivo += String.fromCharCode(x);
    return new Response(JSON.stringify({ ora, visto: d.visto, ascolto: d.ascolto, coda: d.coda, esiti: d.esiti, ultimo: d.id, vt: this.vt, vivo: btoa(vivo) }), {
      headers: { ...CORS, 'Content-Type': 'application/json' },
    });
  }
}

// Recupero dopo una cancellazione: ogni configurazione ha una chiave nuova, quindi i
// progressi di prima sono ancora qui sotto quella vecchia. Li rende, senza le chiavi, a
// chi ha gia' una chiave di lettura valida su questo server. Si spegne da solo.
const RECUPERO_FINO = Date.UTC(2026, 11, 30);
const base64 = (b) => { let s = ''; for (const x of new Uint8Array(b)) s += String.fromCharCode(x); return btoa(s); };
async function recupero(req, env, k) {
  if (Date.now() > RECUPERO_FINO) return rispondi('Recupero non attivo', 410);
  if (req.method !== 'GET') return rispondi('Metodo non ammesso', 405);
  if (!(await env.DIARIO.getWithMetadata(k, 'arrayBuffer')).value) return rispondi('Chiave non valida', 403);
  const { keys } = await env.DIARIO.list({ limit: 1000 });
  const nomi = keys.filter((x) => /^[0-9a-f]{64}$/.test(x.name)).sort((a, b) => (b.metadata?.t || 0) - (a.metadata?.t || 0)).slice(0, 12);
  const l = [];
  for (const x of nomi) {
    const v = await env.DIARIO.get(x.name, 'arrayBuffer');
    if (!v) continue;
    const o = { attuale: x.name === k, t: x.metadata?.t || 0, dati: base64(v) };
    try { // l'ultimo stato arrivato col telecomando, se c'e'
      const r = await env.TELECOMANDO.get(env.TELECOMANDO.idFromName(x.name)).fetch('https://t/recupero');
      if (r.ok) Object.assign(o, await r.json());
    } catch {}
    l.push(o);
  }
  return new Response(JSON.stringify(l), { headers: { ...CORS, 'Content-Type': 'application/json' } });
}

async function telecomando(req, env, k, via) {
  if (!env.TELECOMANDO) return rispondi('Telecomando non attivo sul server', 501);
  let diario, h = {};
  if (via === '/scheda') {
    if (req.method !== 'POST') return rispondi('Metodo non ammesso', 405);
    if (Number(req.headers.get('Content-Length') || 0) > 2000) return rispondi('Dati non validi', 400);
    diario = await chiaveLettura(k);
    for (const n of ['X-Tel', 'X-Esiti', 'X-Ascolto']) if (req.headers.get(n)) h[n] = req.headers.get(n);
  } else {
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) return rispondi('Metodo non ammesso', 405);
    if (Number(req.headers.get('Content-Length') || 0) > 200) return rispondi('Dati non validi', 400);
    diario = req.headers.get('X-Diario') || '';
    if (!/^[0-9a-f]{64}$/.test(diario)) return rispondi('Dati non validi', 400);
    h['X-Impronta'] = await chiaveLettura(k);
  }
  const corpo = req.method === 'POST' ? await req.arrayBuffer() : undefined;
  return env.TELECOMANDO.get(env.TELECOMANDO.idFromName(diario)).fetch('https://t' + via, { method: req.method, headers: h, body: corpo });
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return rispondi(null, 204);
    const via = new URL(req.url).pathname;
    const ric = /^\/ricordi(?:\/(\d{1,5}-\d{1,10}))?$/.exec(via);
    const agg = /^\/ota\/([\w.-]{1,40})$/.exec(via);
    if (agg) return aggiornamenti(req, agg[1]);
    if (via !== '/foto' && via !== '/batteria' && via !== '/scheda' && via !== '/telecomando' && via !== '/recupero' && !ric) return rispondi('Diario TamaPoke', 200);
    const k = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '')?.[1];
    if (!k) return rispondi('Chiave mancante', 401);

    if (via === '/scheda' || via === '/telecomando') return telecomando(req, env, k, via);
    if (via === '/recupero') return recupero(req, env, k);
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
