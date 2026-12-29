const RAJAONGKIR_BASE = 'https://rajaongkir.komerce.id/api/v1';
const WEIGHT_GRAMS_PER_PCS = 334;
const MAX_QTY = 100;
const ALLOWED_COURIERS = new Set(['jnt', 'pos']);

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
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

function sanitizeCouriers(raw) {
  const parts = String(raw || 'jnt:pos')
    .toLowerCase()
    .split(':')
    .map((c) => c.trim())
    .filter((c) => ALLOWED_COURIERS.has(c));
  const unique = [...new Set(parts)];
  return unique.length > 0 ? unique.join(':') : 'jnt:pos';
}

export async function onRequestGet({ request, env }) {
  if (!isSameOrigin(request)) {
    return jsonRes({ ok: false, error: 'Akses ditolak.' }, 403);
  }

  const apiKey = String(env.RAJAONGKIR_API_KEY || '').trim();
  if (!apiKey) {
    return jsonRes({ ok: false, configured: false, error: 'API RajaOngkir belum dikonfigurasi.' }, 503);
  }

  const url = new URL(request.url);
  const q = String(url.searchParams.get('q') || '').trim().slice(0, 80);
  if (q.length < 3) {
    return jsonRes({ ok: false, error: 'Masukkan minimal 3 huruf nama kecamatan/kota.' }, 400);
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

    return jsonRes({ ok: true, configured: true, data });
  } catch {
    return jsonRes({ ok: false, error: 'Koneksi ke layanan ongkir sedang bermasalah.' }, 502);
  }
}

export async function onRequestPost({ request, env }) {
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

    return jsonRes({
      ok: true,
      origin_id: originId,
      destination_id: destinationId,
      weight_gram: weight,
      courier,
      data: filtered,
    });
  } catch {
    return jsonRes({ ok: false, error: 'Gagal terhubung ke layanan hitung ongkir.' }, 502);
  }
}
