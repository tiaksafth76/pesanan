const RAJAONGKIR_BASE = 'https://rajaongkir.komerce.id/api/v1';
const WEIGHT_GRAMS_PER_PCS = 334;
const ALLOWED_COURIERS = 'jne:jnt:sicepat:pos:anteraja';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function isSameOrigin(request) {
  const reqOrigin = request.headers.get('Origin') || '';
  const referer = request.headers.get('Referer') || '';
  const urlOrigin = new URL(request.url).origin;

  if (reqOrigin) return reqOrigin === urlOrigin;
  if (referer) {
    try {
      return new URL(referer).origin === urlOrigin;
    } catch {
      return false;
    }
  }
  return true;
}

// GET /api/ongkir?search=purwokerto
export async function onRequestGet({ request, env }) {
  if (!isSameOrigin(request)) {
    return json({ ok: false, error: 'Akses ditolak.' }, 403);
  }

  const apiKey = String(env.RAJAONGKIR_API_KEY || '').trim();
  if (!apiKey) {
    return json({ ok: false, configured: false, error: 'RAJAONGKIR_API_KEY belum dipasang.' }, 200);
  }

  const url = new URL(request.url);
  const search = String(url.searchParams.get('search') || '').trim().slice(0, 60);
  if (search.length < 3) {
    return json({ ok: true, data: [] }, 200);
  }

  try {
    const endpoint = `${RAJAONGKIR_BASE}/destination/domestic-destination?search=${encodeURIComponent(search)}&limit=8&offset=0`;
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: { key: apiKey }
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return json({
        ok: false,
        error: body?.meta?.message || `Gagal cari lokasi (${res.status}).`,
        data: []
      }, 200);
    }

    const rows = Array.isArray(body?.data) ? body.data.map((item) => ({
      id: item.id,
      label: item.label || [item.subdistrict_name, item.district_name, item.city_name, item.province_name].filter(Boolean).join(', '),
      zip_code: item.zip_code || ''
    })) : [];

    return json({ ok: true, configured: true, data: rows }, 200);
  } catch (err) {
    return json({ ok: false, error: err?.message || 'Gagal menghubungi API ongkir.', data: [] }, 500);
  }
}

// POST /api/ongkir  { destination_id, qty }
export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) {
    return json({ ok: false, error: 'Akses ditolak.' }, 403);
  }

  const apiKey = String(env.RAJAONGKIR_API_KEY || '').trim();
  const originId = String(env.RAJAONGKIR_ORIGIN_ID || '').trim();

  if (!apiKey || !originId) {
    return json({
      ok: false,
      configured: false,
      error: 'RAJAONGKIR_API_KEY atau RAJAONGKIR_ORIGIN_ID belum dipasang.'
    }, 200);
  }

  let payload = {};
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: 'Format JSON tidak valid.' }, 400);
  }

  const destinationId = String(payload.destination_id || '').trim().replace(/\D+/g, '');
  const qty = Math.max(1, Math.min(100, Math.floor(Number(payload.qty || 1))));
  const weight = qty * WEIGHT_GRAMS_PER_PCS;

  if (!destinationId) {
    return json({ ok: false, error: 'Tujuan belum dipilih.' }, 400);
  }

  try {
    const form = new URLSearchParams();
    form.set('origin', originId);
    form.set('destination', destinationId);
    form.set('weight', String(weight));
    form.set('courier', ALLOWED_COURIERS);

    const res = await fetch(`${RAJAONGKIR_BASE}/calculate/domestic-cost`, {
      method: 'POST',
      headers: {
        key: apiKey,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: form.toString()
    });

    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return json({
        ok: false,
        error: body?.meta?.message || `Gagal hitung ongkir (${res.status}).`,
        data: []
      }, 200);
    }

    const services = Array.isArray(body?.data) ? body.data
      .map((s) => ({
        name: s.name || s.code || '',
        code: String(s.code || '').toUpperCase(),
        service: s.service || '',
        description: s.description || '',
        cost: Number(s.cost || 0),
        etd: s.etd || ''
      }))
      .filter((s) => s.cost > 0)
      .sort((a, b) => a.cost - b.cost) : [];

    return json({ ok: true, configured: true, weight_grams: weight, data: services }, 200);
  } catch (err) {
    return json({ ok: false, error: err?.message || 'Gagal menghitung ongkir.', data: [] }, 500);
  }
}
