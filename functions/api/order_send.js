const WEIGHT_GRAMS_PER_PCS = 334;
const DEFAULT_UNIT_PRICE = 35000;
const PACKING_FEE_PER_BATCH = 2000;
const PACKING_BATCH_SIZE = 5;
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

function cleanText(val, maxLen) {
  return String(val || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (digits.startsWith('62')) return '0' + digits.slice(2);
  return digits;
}

function formatRp(num) {
  return 'Rp' + (Number(num) || 0).toLocaleString('id-ID');
}

function getJakartaParts() {
  const now = new Date();
  const fmtDate = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = {};
  for (const p of fmtDate.formatToParts(now)) {
    parts[p.type] = p.value;
  }
  return {
    yymmdd: `${parts.year}${parts.month}${parts.day}`,
    isoWib: `20${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} WIB`,
  };
}

function generateOrderId(yymmdd) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = '';
  for (let i = 0; i < bytes.length; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `ORD-${yymmdd}-${suffix}`;
}

export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) {
    return jsonRes({ ok: false, error: 'Akses ditolak.' }, 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonRes({ ok: false, error: 'Format data pesanan tidak valid.' }, 400);
  }

  // Honeypot anti-bot: jika terisi, balas sukses semu tanpa memproses
  if (String(body?.website || '').trim() !== '') {
    return jsonRes({ ok: true, ignored: true });
  }

  const name = cleanText(body?.name, 100);
  const phone = normalizePhone(body?.phone);
  const qty = Math.floor(Number(body?.qty));
  const method = body?.method === 'ambil' ? 'ambil' : 'kirim';
  const notes = cleanText(body?.notes, 300);

  if (name.length < 2) {
    return jsonRes({ ok: false, error: 'Nama penerima wajib diisi.' }, 400);
  }
  if (!/^0\d{8,14}$/.test(phone)) {
    return jsonRes({ ok: false, error: 'Nomor WhatsApp tidak valid.' }, 400);
  }
  if (!Number.isFinite(qty) || qty < 1 || qty > MAX_QTY) {
    return jsonRes({ ok: false, error: `Jumlah pesanan harus 1 sampai ${MAX_QTY} pcs.` }, 400);
  }

  let destinationId = '';
  let destinationLabel = '';
  let address = '';
  let courierCode = '';
  let courierName = '';
  let courierService = '';
  let courierEtd = '';
  let shippingCost = 0;

  if (method === 'kirim') {
    destinationId = cleanText(body?.destination_id, 20);
    destinationLabel = cleanText(body?.destination_label, 200);
    address = cleanText(body?.address, 400);
    courierCode = cleanText(body?.courier_code, 20).toLowerCase();
    courierName = cleanText(body?.courier_name, 60);
    courierService = cleanText(body?.courier_service, 60);
    courierEtd = cleanText(body?.courier_etd, 40);
    const parsedCost = Math.floor(Number(body?.shipping_cost));

    if (!/^\d+$/.test(destinationId) || !destinationLabel) {
      return jsonRes({ ok: false, error: 'Pilih kecamatan/kota tujuan terlebih dahulu.' }, 400);
    }
    if (address.length < 10) {
      return jsonRes({ ok: false, error: 'Alamat lengkap penerima wajib diisi jelas.' }, 400);
    }
    if (!ALLOWED_COURIERS.has(courierCode)) {
      return jsonRes({ ok: false, error: 'Ekspedisi yang diizinkan hanya J&T atau Pos Indonesia.' }, 400);
    }
    if (!Number.isFinite(parsedCost) || parsedCost < 0 || parsedCost > 10000000) {
      return jsonRes({ ok: false, error: 'Nominal ongkir tidak valid. Silakan cek ongkir ulang.' }, 400);
    }
    shippingCost = parsedCost;
  } else {
    courierName = 'Ambil di Pondok';
    courierService = 'AMBIL';
    destinationLabel = 'Ambil di Pondok (Pon.Pes Darussalam Purwokerto)';
  }

  const envPrice = Number(env.UNIT_PRICE);
  const unitPrice = Number.isFinite(envPrice) && envPrice > 0 ? Math.floor(envPrice) : DEFAULT_UNIT_PRICE;
  const weightGram = qty * WEIGHT_GRAMS_PER_PCS;
  const subtotal = qty * unitPrice;
  const packingFee = method === 'kirim'
    ? Math.ceil(qty / PACKING_BATCH_SIZE) * PACKING_FEE_PER_BATCH
    : 0;
  const total = subtotal + shippingCost + packingFee;

  const { yymmdd, isoWib } = getJakartaParts();
  const orderId = generateOrderId(yymmdd);

  const syncUrl = String(env.PO_SYNC_URL || '').trim();
  const syncSecret = String(env.PO_SYNC_SECRET || '').trim();

  if (!syncUrl || !syncSecret) {
    return jsonRes({
      ok: false,
      error: 'Koneksi sinkronisasi ke tab Order belum dikonfigurasi di server.',
    }, 503);
  }

  const metodeLabel = method === 'ambil'
    ? 'Ambil di Pondok'
    : `${courierName} ${courierService}`.trim();

  const fullAddress = method === 'kirim'
    ? `${address} (${destinationLabel})`
    : 'Ambil di Pondok (Pon.Pes Darussalam Purwokerto)';

  // Keterangan bersih tanpa awalan "Web Order"
  const baseKeterangan = method === 'ambil'
    ? `Ambil di Pondok`
    : `Kirim ke ${destinationLabel} (${address}) • ${metodeLabel} (${formatRp(shippingCost)}) • Packing ${formatRp(packingFee)}`;

  const autoNote = notes
    ? `${baseKeterangan} • Catatan: ${notes}`
    : baseKeterangan;

  const syncPayload = {
    external_ref: orderId,
    source: 'web_po',
    nama: name,
    kelompok: metodeLabel,
    no_wa: phone,
    whatsapp: phone,
    jumlah: qty,
    berat_gram: weightGram,
    harga_satuan: unitPrice,
    subtotal,
    ongkir: shippingCost,
    packing_fee: packingFee,
    total_bayar: total,
    metode: metodeLabel,
    kurir: metodeLabel,
    courier: metodeLabel,
    tujuan: destinationLabel,
    alamat: fullAddress,
    keterangan: autoNote,
    catatan: autoNote,
    note: autoNote,
    notes: autoNote,
    description: autoNote,
    status_bayar: 'belum_lunas',
    order_id: orderId,
    name,
    phone,
    qty,
    weight_gram: weightGram,
    unit_price: unitPrice,
    shipping_cost: shippingCost,
    total,
    method,
    destination_id: destinationId,
    destination_label: destinationLabel,
    address: method === 'kirim' ? address : 'Ambil di Pondok',
    courier_code: courierCode,
    courier_name: courierName,
    courier_service: courierService,
    courier_etd: courierEtd,
    created_at: isoWib,
  };

  try {
    const syncResp = await fetch(syncUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sync-Secret': syncSecret,
      },
      body: JSON.stringify(syncPayload),
    });

    const syncData = await syncResp.json().catch(() => ({}));
    if (!syncResp.ok || syncData?.ok === false) {
      return jsonRes({
        ok: false,
        error: syncData?.error || 'Pesanan gagal tersinkron ke sistem admin. Silakan coba lagi atau hubungi WA admin.',
      }, 502);
    }
  } catch {
    return jsonRes({
      ok: false,
      error: 'Gagal terhubung ke server admin untuk menyimpan pesanan. Silakan coba lagi.',
    }, 502);
  }

  // Notifikasi Telegram opsional (otomatis aktif jika secret diisi nanti)
  const tgToken = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const tgChatId = String(env.TELEGRAM_CHAT_ID || '').trim();
  if (tgToken && tgChatId) {
    const tgText = [
      `🧾 Pesanan Kalender 2027 Baru`,
      `ID: ${orderId}`,
      `Nama: ${name}`,
      `WA: ${phone}`,
      `Jumlah: ${qty} pcs (${weightGram} gr)`,
      `Metode: ${metodeLabel}`,
      method === 'kirim' ? `Tujuan: ${destinationLabel}` : '',
      method === 'kirim' ? `Alamat: ${address}` : '',
      method === 'kirim' ? `Packing: ${formatRp(packingFee)}` : '',
      `Total: ${formatRp(total)}`,
      notes ? `Catatan: ${notes}` : '',
      `Waktu: ${isoWib}`,
    ].filter(Boolean).join('\n');

    fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: tgChatId, text: tgText }),
    }).catch(() => {});
  }

  return jsonRes({
    ok: true,
    synced: true,
    order_id: orderId,
    name,
    phone,
    qty,
    weight_gram: weightGram,
    unit_price: unitPrice,
    subtotal,
    shipping_cost: shippingCost,
    packing_fee: packingFee,
    total,
    method,
    destination_id: destinationId,
    destination_label: destinationLabel,
    address: method === 'kirim' ? address : 'Ambil di Pondok',
    courier_code: courierCode,
    courier_name: courierName,
    courier_service: courierService,
    courier_etd: courierEtd,
    notes,
    created_at: isoWib,
  });
}
