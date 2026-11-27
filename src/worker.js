// Donetalist : API multi-événements (Cloudflare Workers + D1), sans dépendance.

const enc = new TextEncoder();
const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const token = () => b64url(crypto.getRandomValues(new Uint8Array(24))); // 192 bits
const sha = async (s) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const validDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
    },
  });
const fail = (status, error) => json({ error }, status);

const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const httpUrl = (v) => {
  const s = clean(v, 2000);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
};
const readJson = async (request) => {
  const t = await request.text();
  if (t.length > 20000) return null;
  try {
    const v = JSON.parse(t);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
};

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      return await route(request, env, u);
    } catch (e) {
      console.error(e);
      return fail(500, 'Erreur du serveur. Réessayez dans un instant.');
    }
  },
  // Tâche quotidienne (cron) : purge des données périmées.
  async scheduled(event, env) {
    await purge(env);
  },
};

// ---------- Limitation de débit (compteurs dans D1, IP stockée uniquement sous forme de hash) ----------
async function limited(request, env, name, max, windowSec) {
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const bucket = Math.floor(Date.now() / (windowSec * 1000));
  const r = await env.DB.prepare(
    `INSERT INTO rate_limits (key, n, expires_at) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n`
  )
    .bind(`${name}:${await sha(ip)}:${bucket}`, Date.now() + windowSec * 2000)
    .first();
  return r.n > max;
}
const tooMany = () => fail(429, 'Trop de tentatives en peu de temps. Patientez quelques minutes puis réessayez.');

// ---------- Rétention : listes sans activité depuis 18 mois, réservations annulées > 30 jours ----------
async function purge(env) {
  const stale = new Date(Date.now() - 548 * 86400000).toISOString();
  const month = new Date(Date.now() - 30 * 86400000).toISOString();
  const oldLists = 'SELECT id FROM lists WHERE updated_at < ?1';
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM reservations WHERE gift_id IN (SELECT id FROM gifts WHERE list_id IN (${oldLists}))`).bind(stale),
    env.DB.prepare(`DELETE FROM gifts WHERE list_id IN (${oldLists})`).bind(stale),
    env.DB.prepare('DELETE FROM lists WHERE updated_at < ?1').bind(stale),
    env.DB.prepare('DELETE FROM reservations WHERE cancelled_at IS NOT NULL AND cancelled_at < ?1').bind(month),
    env.DB.prepare('DELETE FROM rate_limits WHERE expires_at < ?1').bind(Date.now()),
    env.DB.prepare('DELETE FROM gift_images WHERE list_id NOT IN (SELECT id FROM lists)'),
    // Photos envoyées mais jamais enregistrées dans un cadeau (depuis plus d'un jour).
    env.DB.prepare(
      "DELETE FROM gift_images WHERE created_at < ?1 AND ('/api/img/' || id) NOT IN (SELECT image_url FROM gifts WHERE image_url IS NOT NULL)"
    ).bind(new Date(Date.now() - 86400000).toISOString()),
  ]);
}

const touchList = (env, listId) =>
  env.DB.prepare('UPDATE lists SET updated_at = ?1 WHERE id = ?2').bind(now(), listId).run();

async function route(request, env, u) {
  const p = u.pathname;
  const m = request.method;
  let x;

  // ---- Public (visiteurs, sans compte) ----
  if (p === '/api/lists' && m === 'POST') return createList(request, env);
  if ((x = p.match(/^\/api\/lists\/([\w-]+)$/)) && m === 'GET') return publicList(env, x[1]);
  if ((x = p.match(/^\/api\/lists\/([\w-]+)\/gifts\/([\w-]+)\/reserve$/)) && m === 'POST')
    return reserve(request, env, x[1], x[2]);
  if (p === '/api/reservations/cancel' && m === 'POST') return cancelOwn(request, env);
  if ((x = p.match(/^\/api\/img\/([\w-]{36})$/)) && m === 'GET') return serveImage(env, x[1]);

  // ---- Récupération (réservée à l'administrateur du site, secret RECOVERY_KEY) ----
  if ((x = p.match(/^\/api\/recover\/([\w-]+)$/)) && m === 'GET') return recoverLink(request, env, x[1]);

  // ---- Administration (jeton dans l'en-tête X-Admin-Token) ----
  if (p.startsWith('/api/admin')) {
    const list = await adminList(request, env);
    if (!list) return fail(401, 'Lien d’administration invalide.');
    const reveal = u.searchParams.get('reveal') === '1';
    if (p === '/api/admin' && m === 'GET') return adminView(env, list, reveal);
    if (p === '/api/admin' && m === 'PATCH') return patchList(request, env, list);
    if (p === '/api/admin' && m === 'DELETE') return deleteList(env, list);
    if (p === '/api/admin/preview' && m === 'GET') return preview(request, env, u);
    if (p === '/api/admin/images' && m === 'POST') return uploadImage(request, env, list);
    if (p === '/api/admin/gifts' && m === 'POST') return saveGift(request, env, list, null);
    if ((x = p.match(/^\/api\/admin\/gifts\/([\w-]+)$/))) {
      if (m === 'PUT') return saveGift(request, env, list, x[1]);
      if (m === 'DELETE') return deleteGift(env, list, x[1]);
    }
    if ((x = p.match(/^\/api\/admin\/reservations\/([\w-]+)\/cancel$/)) && m === 'POST')
      return adminCancel(env, list, x[1], reveal);
  }
  return fail(404, 'Introuvable.');
}

// ---------- Aperçu d'un lien marchand (image, titre, prix) : gratuit, sans API tierce ----------
const decodeHtml = (t) =>
  t.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
const metaContent = (html, keys) => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const k = (tag.match(/(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i) || [])[1];
    if (k && keys.includes(k.toLowerCase())) {
      const c = (tag.match(/content\s*=\s*(?:"([^"]*)"|'([^']*)')/i) || [])[1] ?? (tag.match(/content\s*=\s*'([^']*)'/i) || [])[1];
      if (c) return decodeHtml(c.trim());
    }
  }
  return null;
};
const toPrice = (v) => {
  if (v === null || v === undefined) return null;
  let t = String(v).replace(/[^\d.,]/g, '');
  if (!t) return null;
  if (t.includes(',') && t.includes('.')) t = t.lastIndexOf(',') > t.lastIndexOf('.') ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  else t = t.replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) && n > 0 && n < 1e6 ? Math.round(n * 100) / 100 : null;
};
function fromJsonLd(html) {
  const out = {};
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data;
    try { data = JSON.parse(m[1]); } catch { continue; }
    const stack = [data];
    while (stack.length) {
      const n = stack.pop();
      if (Array.isArray(n)) { stack.push(...n); continue; }
      if (!n || typeof n !== 'object') continue;
      const type = [].concat(n['@type'] || []).join(',');
      if (/Product/i.test(type)) {
        out.title ||= typeof n.name === 'string' ? n.name : null;
        const img = [].concat(n.image || [])[0];
        out.image ||= typeof img === 'string' ? img : img?.url || null;
        for (const o of [].concat(n.offers || [])) {
          const pr = o?.price ?? o?.lowPrice ?? o?.priceSpecification?.price;
          out.price ||= toPrice(pr);
        }
      }
      for (const v of Object.values(n)) if (v && typeof v === 'object') stack.push(v);
    }
  }
  return out;
}
async function preview(request, env, u) {
  if (await limited(request, env, 'preview', 40, 600)) return tooMany();
  const target = httpUrl(u.searchParams.get('url'));
  if (!target) return fail(400, 'Lien invalide.');
  const host = new URL(target).hostname.toLowerCase();
  if (host === 'localhost' || !host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || host.endsWith('.local') || host.endsWith('.internal'))
    return fail(400, 'Lien non pris en charge.');
  let html = '';
  let finalUrl = target;
  try {
    const r = await fetch(target, {
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml',
        'accept-language': 'fr-FR,fr;q=0.9,en;q=0.6',
      },
    });
    finalUrl = r.url || target;
    const ct = r.headers.get('content-type') || '';
    if (!/html/i.test(ct)) return json({ found: false, reason: 'Ce lien ne mène pas à une page produit.' });
    // Lecture limitée (600 Ko) pour rester léger.
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let size = 0;
    while (size < 600000) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      html += dec.decode(value, { stream: true });
    }
    reader.cancel().catch(() => {});
  } catch {
    return json({ found: false, reason: 'Le site n’a pas répondu.' });
  }
  const ld = fromJsonLd(html);
  let image =
    metaContent(html, ['og:image', 'og:image:secure_url', 'twitter:image', 'twitter:image:src']) || ld.image ||
    (html.match(/data-old-hires\s*=\s*"(https?:[^"]+)"/i) || [])[1] ||
    (html.match(/"hiRes"\s*:\s*"(https?:[^"]+)"/i) || [])[1] || null;
  let title =
    metaContent(html, ['og:title', 'twitter:title']) || ld.title ||
    (html.match(/<span[^>]*id="productTitle"[^>]*>\s*([^<]+?)\s*<\/span>/i) || [])[1] ||
    (html.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1] || null;
  let price =
    toPrice(metaContent(html, ['product:price:amount', 'og:price:amount', 'price'])) || ld.price ||
    toPrice((html.match(/class="a-offscreen"[^>]*>\s*([^<]+?)\s*</i) || [])[1]);
  try { if (image) image = new URL(decodeHtml(image), finalUrl).href; } catch { image = null; }
  image = httpUrl(image);
  title = title ? decodeHtml(title).replace(/\s+/g, ' ').trim().slice(0, 120) : null;
  if (title && /^(amazon\.[a-z.]+\s*:|robot check|captcha)/i.test(title)) title = null;
  const found = !!(image || title || price);
  return json({
    found, image, title, price,
    reason: found ? null : 'Ce site ne permet pas la lecture automatique. Remplissez les champs à la main.',
  });
}

// ---------- Photos ajoutées par l'utilisateur (JPEG ≤ 150 Ko dans D1, gratuit) ----------
const IMG_PATH = /^\/api\/img\/([\w-]{36})$/;
async function uploadImage(request, env, l) {
  if (await limited(request, env, 'upload', 40, 3600)) return tooMany();
  const buf = new Uint8Array(await request.arrayBuffer());
  if (!buf.length || buf.length > 150000) return fail(400, 'Photo trop lourde (150 Ko maximum après réduction).');
  if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return fail(400, 'Format de photo non pris en charge.');
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM gift_images WHERE list_id = ?1').bind(l.id).first();
  if (n.n >= 80) return fail(400, 'Limite de photos atteinte pour cette liste.');
  let bin = '';
  for (let i = 0; i < buf.length; i += 8192) bin += String.fromCharCode(...buf.subarray(i, i + 8192));
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO gift_images (id, list_id, data, created_at) VALUES (?1, ?2, ?3, ?4)')
    .bind(id, l.id, btoa(bin), now()).run();
  return json({ url: `/api/img/${id}` });
}
async function serveImage(env, id) {
  const r = await env.DB.prepare('SELECT data FROM gift_images WHERE id = ?1').bind(id).first();
  if (!r) return new Response('Introuvable', { status: 404 });
  const bin = atob(r.data);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      'content-type': 'image/jpeg',
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}
const dropImages = (env, url) => {
  const m = typeof url === 'string' && url.match(IMG_PATH);
  return m ? env.DB.prepare('DELETE FROM gift_images WHERE id = ?1').bind(m[1]) : null;
};

// ---------- Listes ----------

// Récupération : le lien d'administration est aussi conservé chiffré (AES-GCM), déchiffrable
// uniquement avec le secret RECOVERY_KEY du Worker.
async function recoveryKey(env) {
  if (!env.RECOVERY_KEY) return null;
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(env.RECOVERY_KEY));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function sealAdmin(env, admin) {
  const key = await recoveryKey(env);
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(admin));
  return toB64(iv) + '.' + toB64(ct);
}
async function openAdmin(env, sealed) {
  const key = await recoveryKey(env);
  const [iv, ct] = sealed.split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, key, fromB64(ct));
  return new TextDecoder().decode(pt);
}

async function createList(request, env) {
  if (await limited(request, env, 'create', 5, 3600)) return tooMany();
  const b = await readJson(request);
  const event_type = clean(b?.event_type, 20) || 'christmas';
  const allowed = ['christmas', 'birthday', 'wedding', 'birth', 'baptism', 'custom'];
  if (!allowed.includes(event_type)) return fail(400, 'Type d’événement invalide.');
  const event_name = clean(b?.event_name, event_type === 'custom' ? 120 : 100);
  const event_second_name = clean(b?.event_second_name, 80);
  const event_date = event_type === 'christmas' ? null : (clean(b?.event_date, 10) || null);
  if (event_type !== 'christmas' && !event_name) return fail(400, 'Indiquez le nom de la personne ou de l’événement.');
  if (event_type === 'wedding' && !event_second_name) return fail(400, 'Indiquez les deux noms pour le mariage.');
  if (event_date && !validDate(event_date)) return fail(400, 'Date de l’événement invalide.');
  if (event_date && event_date < new Date(Date.now() - 86400000).toISOString().slice(0, 10)) return fail(400, 'La date de l’événement ne peut pas être passée.');
  const year = new Date().getFullYear();
  const title = event_type === 'christmas' ? `Noël ${year}` : event_type === 'birthday' ? `Anniversaire de ${event_name}` : event_type === 'wedding' ? `Mariage de ${event_name} et ${event_second_name}` : event_type === 'birth' ? `Naissance de ${event_name}` : event_type === 'baptism' ? `Baptême de ${event_name}` : event_name;
  if (!title) return fail(400, 'Donnez un nom à votre liste.');
  const share = token();
  const admin = token();
  const t = now();
  const sealed = await sealAdmin(env, admin);
  await env.DB.prepare(
    'INSERT INTO lists (id, title, event_type, event_name, event_second_name, event_date, share_token, admin_token_hash, admin_token_enc, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)'
  )
    .bind(crypto.randomUUID(), title, event_type, event_name || null, event_second_name || null, event_date, share, await sha(admin), sealed, t)
    .run();
  return json({ share_token: share, admin_token: admin }, 201);
}

async function loadGifts(env, listId) {
  const gifts = (
    await env.DB.prepare('SELECT * FROM gifts WHERE list_id = ?1 ORDER BY position, created_at').bind(listId).all()
  ).results;
  const res = (
    await env.DB.prepare(
      `SELECT r.id, r.gift_id, r.first_name, r.last_name, r.quantity
       FROM reservations r JOIN gifts g ON g.id = r.gift_id
       WHERE g.list_id = ?1 AND r.cancelled_at IS NULL ORDER BY r.created_at`
    )
      .bind(listId)
      .all()
  ).results;
  const byGift = new Map();
  for (const r of res) {
    if (!byGift.has(r.gift_id)) byGift.set(r.gift_id, []);
    byGift.get(r.gift_id).push(r);
  }
  return gifts.map((g) => {
    const rs = byGift.get(g.id) || [];
    return { ...g, _res: rs, reserved: rs.reduce((n, r) => n + r.quantity, 0) };
  });
}

const giftBase = (g) => ({
  id: g.id,
  name: g.name,
  description: g.description,
  recipient: g.recipient,
  image_url: g.image_url,
  shop_url: g.shop_url,
  price: g.price,
  quantity_wanted: g.quantity_wanted,
});

async function publicList(env, share) {
  const l = await env.DB.prepare('SELECT * FROM lists WHERE share_token = ?1').bind(share).first();
  if (!l) return fail(404, 'Cette liste est introuvable. Vérifiez le lien que vous avez reçu.');
  // Les noms ne sortent que si le mode surprise est désactivé ET que l'affichage est choisi.
  const showNames = !!l.show_reserver_names && !l.surprise_mode;
  const gifts = (await loadGifts(env, l.id)).map((g) => ({
    ...giftBase(g),
    reserved: g.reserved,
    reservations: g._res.map((r) => ({
      id: r.id,
      quantity: r.quantity,
      ...(showNames ? { name: `${r.first_name} ${r.last_name}` } : {}),
    })),
  }));
  return json({
    list: {
      title: l.title,
      welcome_message: l.welcome_message || '',
      event_type: l.event_type || 'christmas',
      event_name: l.event_name || '',
      event_second_name: l.event_second_name || '',
      event_date: l.event_date || null,
      open: l.status === 'open' && !(l.deadline && l.deadline < today()),
      closed: l.status !== 'open',
      deadline: l.deadline,
      hide_from_owner: !!l.hide_from_owner,
    },
    gifts,
  });
}

// ---------- Réservation (atomique) ----------
// Une seule requête SQL conditionnelle : la réservation n'est insérée que s'il reste
// assez d'exemplaires. D1 exécute les écritures une par une : deux visiteurs qui cliquent
// en même temps ne peuvent pas réserver le même exemplaire.
async function reserve(request, env, share, giftId) {
  if (await limited(request, env, 'reserve', 20, 600)) return tooMany();
  const b = await readJson(request);
  const first = clean(b?.first_name, 60);
  const last = clean(b?.last_name, 60);
  const qty = Number.isInteger(b?.quantity) ? b.quantity : 1;
  if (!first || !last) return fail(400, 'Indiquez votre prénom et votre nom.');
  if (qty < 1 || qty > 99) return fail(400, 'Nombre d’exemplaires invalide.');

  const cancelToken = token();
  const id = crypto.randomUUID();
  const r = await env.DB.prepare(
    `INSERT INTO reservations (id, gift_id, first_name, last_name, quantity, cancel_token_hash, created_at)
     SELECT ?1, g.id, ?2, ?3, ?4, ?5, ?6
     FROM gifts g JOIN lists l ON l.id = g.list_id
     WHERE g.id = ?7 AND l.share_token = ?8 AND l.status = 'open'
       AND (l.deadline IS NULL OR l.deadline >= ?9)
       AND ?4 + (SELECT COALESCE(SUM(x.quantity), 0) FROM reservations x
                 WHERE x.gift_id = g.id AND x.cancelled_at IS NULL) <= g.quantity_wanted`
  )
    .bind(id, first, last, qty, await sha(cancelToken), now(), giftId, share, today())
    .run();

  if (r.meta.changes === 1) {
    await env.DB.prepare('UPDATE lists SET updated_at = ?1 WHERE share_token = ?2').bind(now(), share).run();
    return json({ reservation_id: id, cancel_token: cancelToken }, 201);
  }

  const info = await env.DB.prepare(
    'SELECT l.status, l.deadline FROM gifts g JOIN lists l ON l.id = g.list_id WHERE g.id = ?1 AND l.share_token = ?2'
  )
    .bind(giftId, share)
    .first();
  if (!info) return fail(404, 'Cadeau introuvable.');
  if (info.status !== 'open' || (info.deadline && info.deadline < today()))
    return fail(409, 'Les réservations sont fermées pour cette liste.');
  return fail(409, 'Ce cadeau vient d’être réservé par quelqu’un d’autre. La liste a été actualisée.');
}

async function cancelOwn(request, env) {
  if (await limited(request, env, 'cancel', 20, 600)) return tooMany();
  const b = await readJson(request);
  const id = clean(b?.reservation_id, 80);
  const tok = clean(b?.cancel_token, 80);
  if (!id || !tok) return fail(400, 'Requête invalide.');
  const r = await env.DB.prepare(
    "UPDATE reservations SET cancelled_at = ?1, first_name = '', last_name = '' WHERE id = ?2 AND cancel_token_hash = ?3 AND cancelled_at IS NULL"
  )
    .bind(now(), id, await sha(tok))
    .run();
  return r.meta.changes === 1 ? json({ ok: true }) : fail(404, 'Cette réservation est déjà annulée ou introuvable.');
}

// ---------- Administration ----------

async function recoverLink(request, env, share) {
  const given = request.headers.get('x-recovery-key') || '';
  if (!env.RECOVERY_KEY || given !== env.RECOVERY_KEY) return fail(401, 'Accès refusé.');
  const l = await env.DB.prepare('SELECT title, admin_token_enc FROM lists WHERE share_token = ?1').bind(share).first();
  if (!l) return fail(404, 'Liste introuvable.');
  if (!l.admin_token_enc) return fail(404, 'Cette liste a été créée avant l’activation de la récupération.');
  return json({ title: l.title, admin_token: await openAdmin(env, l.admin_token_enc) });
}

async function adminList(request, env) {
  const t = request.headers.get('x-admin-token');
  if (!t || t.length > 80) return null;
  return env.DB.prepare('SELECT * FROM lists WHERE admin_token_hash = ?1').bind(await sha(t)).first();
}

async function adminView(env, l, reveal) {
  const all = await loadGifts(env, l.id);
  // Surprise totale : ni détail ni compteur ne quitte le serveur, même avec « reveal ».
  const hidden = !!l.hide_from_owner;
  if (hidden) reveal = false;
  const gifts = all.map((g) => ({
    ...giftBase(g),
    // Sans « reveal », aucun détail de réservation ne quitte le serveur : la surprise est préservée.
    ...(reveal
      ? {
          reserved: g.reserved,
          reservations: g._res.map((r) => ({ id: r.id, quantity: r.quantity, name: `${r.first_name} ${r.last_name}` })),
        }
      : {}),
  }));
  return json({
    list: {
      title: l.title,
      welcome_message: l.welcome_message || '',
      event_type: l.event_type || 'christmas',
      event_name: l.event_name || '',
      event_second_name: l.event_second_name || '',
      event_date: l.event_date || null,
      status: l.status,
      surprise_mode: !!l.surprise_mode,
      show_reserver_names: !!l.show_reserver_names,
      hide_from_owner: hidden,
      deadline: l.deadline,
      share_token: l.share_token,
    },
    summary: {
      units_wanted: all.reduce((n, g) => n + g.quantity_wanted, 0),
      units_reserved: hidden ? null : all.reduce((n, g) => n + Math.min(g.reserved, g.quantity_wanted), 0),
    },
    revealed: reveal,
    gifts,
  });
}

async function patchList(request, env, l) {
  const b = await readJson(request);
  if (!b) return fail(400, 'Requête invalide.');
  const sets = [];
  const vals = [];
  const add = (col, v) => {
    vals.push(v);
    sets.push(`${col} = ?${vals.length}`);
  };
  if ('title' in b) {
    const t = clean(b.title, 120);
    if (!t) return fail(400, 'Le nom de la liste ne peut pas être vide.');
    add('title', t);
  }
  if ('welcome_message' in b) add('welcome_message', clean(b.welcome_message, 500) || null);
  if ('event_name' in b) add('event_name', clean(b.event_name, 120) || null);
  if ('event_second_name' in b) add('event_second_name', clean(b.event_second_name, 80) || null);
  if ('event_date' in b) {
    if (b.event_date && !validDate(b.event_date)) return fail(400, 'Date de l’événement invalide.');
    add('event_date', b.event_date || null);
  }
  if ('surprise_mode' in b) add('surprise_mode', b.surprise_mode ? 1 : 0);
  if ('show_reserver_names' in b) add('show_reserver_names', b.show_reserver_names ? 1 : 0);
  if ('hide_from_owner' in b) add('hide_from_owner', b.hide_from_owner ? 1 : 0);
  if ('status' in b) {
    if (b.status !== 'open' && b.status !== 'closed') return fail(400, 'Statut invalide.');
    add('status', b.status);
  }
  if ('deadline' in b) {
    if (b.deadline && !/^\d{4}-\d{2}-\d{2}$/.test(b.deadline)) return fail(400, 'Date invalide.');
    add('deadline', b.deadline || null);
  }
  if (!sets.length) return fail(400, 'Rien à modifier.');
  add('updated_at', now());
  vals.push(l.id);
  await env.DB.prepare(`UPDATE lists SET ${sets.join(', ')} WHERE id = ?${vals.length}`).bind(...vals).run();
  return json({ ok: true });
}

function giftFields(b) {
  const name = clean(b?.name, 120);
  if (!name) return { error: 'Donnez un nom au cadeau.' };
  let price = null;
  if (b.price !== null && b.price !== undefined && b.price !== '') {
    price = Number(b.price);
    if (!Number.isFinite(price) || price < 0 || price > 1e6) return { error: 'Prix invalide.' };
  }
  const q = b.quantity_wanted === undefined ? 1 : Number(b.quantity_wanted);
  if (!Number.isInteger(q) || q < 1 || q > 99) return { error: 'Quantité invalide (1 à 99).' };
  return {
    name,
    description: clean(b.description, 500) || null,
    recipient: clean(b.recipient, 40) || null,
    image_url: IMG_PATH.test(clean(b.image_url, 100)) ? clean(b.image_url, 100) : httpUrl(b.image_url),
    shop_url: httpUrl(b.shop_url),
    price,
    quantity_wanted: q,
  };
}

async function saveGift(request, env, l, giftId) {
  const f = giftFields(await readJson(request));
  if (f.error) return fail(400, f.error);
  const mine = f.image_url && f.image_url.match(IMG_PATH);
  if (mine) {
    const ok = await env.DB.prepare('SELECT id FROM gift_images WHERE id = ?1 AND list_id = ?2').bind(mine[1], l.id).first();
    if (!ok) return fail(400, 'Photo introuvable : renvoyez-la.');
  }
  // Le champ « Pour qui » n'a de sens que pour Noël.
  const recipient = l.event_type === 'christmas' ? f.recipient : null;
  if (!giftId) {
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO gifts (id, list_id, name, description, image_url, shop_url, price, quantity_wanted, position, created_at, recipient)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8,
         (SELECT COALESCE(MAX(position), 0) + 1 FROM gifts WHERE list_id = ?2), ?9, ?10)`
    )
      .bind(id, l.id, f.name, f.description, f.image_url, f.shop_url, f.price, f.quantity_wanted, now(), recipient)
      .run();
    await touchList(env, l.id);
    return json({ id }, 201);
  }
  const booked = await env.DB.prepare(
    'SELECT COALESCE(SUM(quantity), 0) AS n FROM reservations WHERE gift_id = ?1 AND cancelled_at IS NULL'
  )
    .bind(giftId)
    .first();
  // En surprise totale, ce refus trahirait une réservation : on laisse passer.
  if (!l.hide_from_owner && booked && booked.n > f.quantity_wanted)
    return fail(409, 'Des exemplaires sont déjà réservés : la quantité ne peut pas passer en dessous.');
  const old = await env.DB.prepare('SELECT image_url FROM gifts WHERE id = ?1 AND list_id = ?2').bind(giftId, l.id).first();
  const r = await env.DB.prepare(
    `UPDATE gifts SET name = ?1, description = ?2, image_url = ?3, shop_url = ?4, price = ?5, quantity_wanted = ?6, recipient = ?9
     WHERE id = ?7 AND list_id = ?8`
  )
    .bind(f.name, f.description, f.image_url, f.shop_url, f.price, f.quantity_wanted, giftId, l.id, recipient)
    .run();
  if (r.meta.changes !== 1) return fail(404, 'Cadeau introuvable.');
  if (old?.image_url && old.image_url !== f.image_url) await dropImages(env, old.image_url)?.run();
  await touchList(env, l.id);
  return json({ ok: true });
}

async function deleteGift(env, l, giftId) {
  const own = await env.DB.prepare('SELECT id FROM gifts WHERE id = ?1 AND list_id = ?2').bind(giftId, l.id).first();
  if (!own) return fail(404, 'Cadeau introuvable.');
  const g = await env.DB.prepare('SELECT image_url FROM gifts WHERE id = ?1').bind(giftId).first();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM reservations WHERE gift_id = ?1').bind(giftId),
    env.DB.prepare('DELETE FROM gifts WHERE id = ?1').bind(giftId),
    dropImages(env, g?.image_url),
  ].filter(Boolean));
  return json({ ok: true });
}

async function adminCancel(env, l, reservationId, reveal) {
  // Annuler la réservation d'un autre suppose d'avoir levé le mode surprise.
  if (!reveal || l.hide_from_owner) return fail(403, 'Affichez d’abord les réservations pour pouvoir en annuler une.');
  const r = await env.DB.prepare(
    `UPDATE reservations SET cancelled_at = ?1, first_name = '', last_name = ''
     WHERE id = ?2 AND cancelled_at IS NULL
       AND gift_id IN (SELECT id FROM gifts WHERE list_id = ?3)`
  )
    .bind(now(), reservationId, l.id)
    .run();
  return r.meta.changes === 1 ? json({ ok: true }) : fail(404, 'Réservation introuvable.');
}

// Droit à l'effacement : le propriétaire supprime sa liste, ses cadeaux et toutes les réservations.
async function deleteList(env, l) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM reservations WHERE gift_id IN (SELECT id FROM gifts WHERE list_id = ?1)').bind(l.id),
    env.DB.prepare('DELETE FROM gifts WHERE list_id = ?1').bind(l.id),
    env.DB.prepare('DELETE FROM gift_images WHERE list_id = ?1').bind(l.id),
    env.DB.prepare('DELETE FROM lists WHERE id = ?1').bind(l.id),
  ]);
  return json({ ok: true });
}
