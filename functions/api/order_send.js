const WEIGHT_GRAMS_PER_PCS = 334;
const MAX_QTY = 100;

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

function nowWIBParts() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return map;
}

function makeOrderId() {
  const p = nowWIBParts();
  const token = crypto.randomUUID().replace(/-/g, '').slice(0, 6).toUpperCase();
  return `ORD-${p.year}${p.month}${p.day}-${token}`;
}

function normalizeWaNumber(raw) {
  let digits = String(raw || '').replace(/\D+/g, '');
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  if (digits.startsWith('8')) digits = '62' + digits;
  return digits;
}

function formatRupiah(num) {
  return 'Rp' + Number(num || 0).toLocaleString('id-ID');
}

function escHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function clip(s, max) {
  return String(s || '').trim().slice(0, max);
}

export async function onRequestPost({ request, env }) {
  if (!isSameOrigin(request)) {
    return json({ ok: false, error: 'Akses ditolak.' }, 403);
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Data pesanan tidak valid.' }, 400);
  }

  // Honeypot anti-bot: jika kolom tersembunyi terisi, balas sukses palsu tanpa menyimpan
  if (clip(body.website, 100) !== '') {
    return json({
      ok: true,
      order_id: makeOrderId(),
      waktu_wib: '',
      subtotal: 0,
      ongkir_cost: 0,
      total_estimasi: 0,
      telegram_sent: false,
      po_synced: true
    }, 200);
  }

  const nama = clip(body.nama, 100);
  const waRaw = clip(body.wa, 25);
  const waNorm = normalizeWaNumber(waRaw);
  const qty = Math.floor(Number(body.qty || 0));
  const alamatLengkap = clip(body.alamat_lengkap, 300);
  const lokasiLabel = clip(body.lokasi_label, 180);
  const catatan = clip(body.catatan, 250);
  const metodeKirim = body.metode_kirim === 'ambil_sendiri' ? 'ambil_sendiri' : 'ekspedisi';
  const ongkirCost = metodeKirim === 'ambil_sendiri'
    ? 0
    : Math.max(0, Math.min(5000000, Math.round(Number(body.ongkir_cost || 0))));
  const ongkirLabel = metodeKirim === 'ambil_sendiri'
    ? 'Ambil Sendiri'
    : (clip(body.ongkir_label, 80) || 'Konfirmasi admin');

  if (!nama) return json({ ok: false, error: 'Nama wajib diisi.' }, 400);
  if (waNorm.length < 10 || waNorm.length > 15) return json({ ok: false, error: 'Nomor WhatsApp tidak valid.' }, 400);
  if (!Number.isFinite(qty) || qty < 1 || qty > MAX_QTY) {
    return json({ ok: false, error: `Jumlah pesanan harus antara 1 sampai ${MAX_QTY} pcs.` }, 400);
  }
  if (metodeKirim !== 'ambil_sendiri' && !alamatLengkap) {
    return json({ ok: false, error: 'Alamat lengkap wajib diisi untuk pengiriman.' }, 400);
  }

  // Hitung berat & harga di server (bukan percaya angka dari browser)
  const beratGram = qty * WEIGHT_GRAMS_PER_PCS;
  const serverUnitPrice = Math.max(0, Math.round(Number(env.UNIT_PRICE || 0)));
  const subtotal = serverUnitPrice > 0 ? qty * serverUnitPrice : 0;
  const totalEstimasi = subtotal > 0 ? subtotal + ongkirCost : ongkirCost;

  const orderId = makeOrderId();
  const p = nowWIBParts();
  const waktuWib = `20${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} WIB`;

  // 1) Kirim notifikasi Telegram (opsional jika secret terpasang)
  let telegramSent = false;
  let telegramError = '';
  const tgToken = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  const tgChatId = String(env.TELEGRAM_CHAT_ID || '').trim();

  if (tgToken && tgChatId) {
    const lines = [
      `<b>PESANAN KALENDER BARU</b>`,
      `Order ID: <code>${escHtml(orderId)}</code>`,
      `Waktu: ${escHtml(waktuWib)}`,
      ``,
      `Nama: <b>${escHtml(nama)}</b>`,
      `WhatsApp: <a href="https://wa.me/${waNorm}">${escHtml(waRaw)}</a>`,
      `Jumlah: <b>${qty} pcs</b> (~${beratGram.toLocaleString('id-ID')} gr)`,
      `Metode: ${metodeKirim === 'ambil_sendiri' ? 'Ambil Sendiri' : 'Kirim Ekspedisi'}`,
    ];

    if (metodeKirim !== 'ambil_sendiri') {
      if (lokasiLabel) lines.push(`Area: ${escHtml(lokasiLabel)}`);
      lines.push(`Alamat: ${escHtml(alamatLengkap)}`);
      lines.push(`Estimasi Ongkir: <b>${ongkirCost > 0 ? formatRupiah(ongkirCost) : 'Konfirmasi Admin'}</b> (${escHtml(ongkirLabel)})`);
    }

    if (subtotal > 0) {
      lines.push(`Subtotal Kalender: ${formatRupiah(subtotal)}`);
      lines.push(`Total Estimasi: <b>${formatRupiah(totalEstimasi)}</b>`);
    }

    if (catatan) lines.push(`Catatan: ${escHtml(catatan)}`);

    const text = lines.join('\n').slice(0, 3900);

    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: tgChatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true
        })
      });
      if (tgRes.ok) {
        telegramSent = true;
      } else {
        const errData = await tgRes.json().catch(() => ({}));
        telegramError = errData?.description || `HTTP ${tgRes.status}`;
      }
    } catch (err) {
      telegramError = err?.message || 'Gagal kirim Telegram.';
    }
  }

  // 2) Sinkronisasi ke tab PO kalender-bvh
  let poSynced = false;
  let poError = '';
  const poUrl = String(env.PO_SYNC_URL || '').trim();
  const poSecret = String(env.PO_SYNC_SECRET || '').trim();

  if (poUrl && poSecret) {
    const noteParts = [
      `Order ${orderId}`,
      `WA ${waRaw}`,
      metodeKirim === 'ambil_sendiri' ? 'Ambil Sendiri' : `Kirim (${ongkirLabel})`,
      lokasiLabel ? `Area: ${lokasiLabel}` : '',
      alamatLengkap ? `Alamat: ${alamatLengkap}` : '',
      ongkirCost > 0 ? `Est. Ongkir ${formatRupiah(ongkirCost)}` : '',
      catatan ? `Catatan: ${catatan}` : ''
    ].filter(Boolean);

    try {
      const poRes = await fetch(poUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sync-Secret': poSecret
        },
        body: JSON.stringify({
          external_ref: orderId,
          source: 'web_po',
          nama,
          qty,
          payment_status: 'belum_lunas',
          catatan: noteParts.join(' • ').slice(0, 600)
        })
      });
      if (poRes.ok) {
        poSynced = true;
      } else {
        const errBody = await poRes.json().catch(() => ({}));
        poError = errBody?.error || `HTTP ${poRes.status}`;
      }
    } catch (err) {
      poError = err?.message || 'Gagal sinkron ke tab PO.';
    }
  }

  return json({
    ok: true,
    order_id: orderId,
    waktu_wib: waktuWib,
    berat_gram: beratGram,
    unit_price: serverUnitPrice,
    subtotal,
    ongkir_cost: ongkirCost,
    total_estimasi: totalEstimasi,
    telegram_sent: telegramSent,
    telegram_error: telegramError || undefined,
    po_synced: poSynced,
    po_error: poError || undefined
  }, 200);
}
