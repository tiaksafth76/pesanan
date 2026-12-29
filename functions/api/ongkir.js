const RAJAONGKIR_BASE = 'https://rajaongkir.komerce.id/api/v1';
const WEIGHT_GRAMS_PER_PCS = 334;
const MAX_QTY = 100;
const ALLOWED_COURIERS = new Set(['jnt', 'pos']);

const SEARCH_CACHE_TTL = 60 * 60 * 24 * 30; // 30 hari
const COST_CACHE_TTL = 60 * 60 * 24; // 24 jam

function jsonRes(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function isSameOrigin(request) {
  const reqOrigin = new URL(request.url).origin;
  const origin = request.headers.get('Origin');
  if (origin) {
    try {
      return new URL(origin).origin === reqOrigin;
    } catch {
      return false;
    }
  }
  const referer = request.headers.get('Referer');
  if (referer) {
    try {
      return new URL(referer).origin === reqOrigin;
    } catch {
      return false;
    }
  }
  return false;
}

function normalizeQuery(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function sanitizeCouriers(raw) {
  const parts = String(raw || 'jnt:pos')
    .toLowerCase()
    .split(':')
    .map((c) => c.trim())
    .filter((c) => ALLOWED_COURIERS.has(c));
  const unique = [...new Set(parts)].sort();
  return unique.length > 0 ? unique.join(':') : 'jnt:pos';
}

async function readEdgeCache(cacheKeyUrl) {
  try {
    const cache = caches.default;
    const hit = await cache.match(new Request(cacheKeyUrl, { method: 'GET' }));
    if (!hit) return null;
    return await hit.json();
  } catch {
    return null;
  }
}

function writeEdgeCache(context, cacheKeyUrl, data, ttlSeconds) {
  try {
    const cache = caches.default;
    const req = new Request(cacheKeyUrl, { method: 'GET' });
    const res = new Response(JSON.stringify(data), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${ttlSeconds}`,
      },
    });
    const task = cache.put(req, res).catch(() => {});
    if (typeof context.waitUntil === 'function') {
      context.waitUntil(task);
    }
  } catch {
    // Abaikan jika edge cache tidak tersedia di lingkungan lokal
  }
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!isSameOrigin(request)) {
    return jsonRes({ ok: false, error: 'Akses ditolak.' }, 403);
  }

  const apiKey = String(env.RAJAONGKIR_API_KEY || '').trim();
  if (!apiKey) {
    return jsonRes({ ok: false, configured: false, error: 'API RajaOngkir belum dikonfigurasi.' }, 503);
  }

  const url = new URL(request.url);
  const q = normalizeQuery(url.searchParams.get('q'));
  if (q.length < 3) {
    return jsonRes({ ok: false, error: 'Masukkan minimal 3 huruf nama kecamatan/kota.' }, 400);
  }

  const cacheKeyUrl = `${url.origin}/__cache/ro-search-v1?q=${encodeURIComponent(q)}`;
  const cached = await readEdgeCache(cacheKeyUrl);
  if (cached && cached.ok) {
    return jsonRes({ ...cached, cached: true }, 200, { 'X-Cache': 'HIT' });
  }

  try {
    const endpoint = `${RAJAONGKIR_BASE}/destination/domestic-destination?search=${encodeURIComponent(q)}&limit=8&offset=0`;
    const resp = await fetch(endpoint, {
      method: 'GET',
      headers: {
        key: apiKey,
        Accept: 'application/json',
      },
    });

    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = payload?.meta?.message || 'Gagal mencari lokasi tujuan.';
      return jsonRes({ ok: false, error: msg }, resp.status >= 400 ? resp.status : 502);
    }

    const list = Array.isArray(payload?.data) ? payload.data : [];
    const data = list.slice(0, 8).map((item) => ({
      id: item.id,
      label: String(item.label || ''),
      zip_code: String(item.zip_code || ''),
    }));

    const result = { ok: true, configured: true, data };
    if (data.length > 0) {
      writeEdgeCache(context, cacheKeyUrl, result, SEARCH_CACHE_TTL);
    }
    return jsonRes({ ...result, cached: false }, 200, { 'X-Cache': 'MISS' });
  } catch {
    return jsonRes({ ok: false, error: 'Koneksi ke layanan ongkir sedang bermasalah.' }, 502);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!isSameOrigin(request)) {
    return jsonRes({ ok: false, error: 'Akses ditolak.' }, 403);
  }

  const apiKey = String(env.RAJAONGKIR_API_KEY || '').trim();
  const originId = String(env.RAJAONGKIR_ORIGIN_ID || '73038').trim();
  if (!apiKey) {
    return jsonRes({ ok: false, error: 'API RajaOngkir belum dikonfigurasi.' }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonRes({ ok: false, error: 'Format permintaan tidak valid.' }, 400);
  }

  const destinationId = String(body?.destination_id || '').trim();
  if (!/^\d+$/.test(destinationId)) {
    return jsonRes({ ok: false, error: 'Pilih tujuan dari daftar pencarian terlebih dahulu.' }, 400);
  }

  const qty = Math.floor(Number(body?.qty));
  if (!Number.isFinite(qty) || qty < 1 || qty > MAX_QTY) {
    return jsonRes({ ok: false, error: `Jumlah pesanan harus antara 1 sampai ${MAX_QTY} pcs.` }, 400);
  }

  const courier = sanitizeCouriers(body?.courier);
  const weight = qty * WEIGHT_GRAMS_PER_PCS;

  const url = new URL(request.url);
  const cacheKeyUrl = `${url.origin}/__cache/ro-cost-v1?o=${encodeURIComponent(originId)}&d=${encodeURIComponent(destinationId)}&w=${weight}&c=${encodeURIComponent(courier)}`;
  const cached = await readEdgeCache(cacheKeyUrl);
  if (cached && cached.ok) {
    return jsonRes({ ...cached, cached: true }, 200, { 'X-Cache': 'HIT' });
  }

  try {
    const form = new URLSearchParams();
    form.set('origin', originId);
    form.set('destination', destinationId);
    form.set('weight', String(weight));
    form.set('courier', courier);

    const resp = await fetch(`${RAJAONGKIR_BASE}/calculate/domestic-cost`, {
      method: 'POST',
      headers: {
        key: apiKey,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: form.toString(),
    });

    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = payload?.meta?.message || 'Gagal menghitung ongkos kirim.';
      return jsonRes({ ok: false, error: msg }, resp.status >= 400 ? resp.status : 502);
    }

    const rawList = Array.isArray(payload?.data) ? payload.data : [];
    const filtered = rawList
      .filter((item) => ALLOWED_COURIERS.has(String(item.code || '').toLowerCase()))
      .map((item) => ({
        name: String(item.name || item.code || '').trim(),
        code: String(item.code || '').toLowerCase().trim(),
        service: String(item.service || '').trim(),
        description: String(item.description || '').trim(),
        cost: Number(item.cost) || 0,
        etd: String(item.etd || '').trim(),
      }))
      .sort((a, b) => a.cost - b.cost);

    const result = {
      ok: true,
      origin_id: originId,
      destination_id: destinationId,
      weight_gram: weight,
      courier,
      data: filtered,
    };

    if (filtered.length > 0) {
      writeEdgeCache(context, cacheKeyUrl, result, COST_CACHE_TTL);
    }
    return jsonRes({ ...result, cached: false }, 200, { 'X-Cache': 'MISS' });
  } catch {
    return jsonRes({ ok: false, error: 'Gagal terhubung ke layanan hitung ongkir.' }, 502);
  }
}
