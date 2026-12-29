function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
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
  const rand = Math.floor(100 + Math.random() * 900);
  return `ORD-${p.year}${p.month}${p.day}-${rand}`;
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

export async function onRequestPost({ request, env }) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'Data pesanan tidak valid.' }, 400);
  }

  const nama = String(body.nama || '').trim();
  const waRaw = String(body.wa || '').trim();
  const waNorm = normalizeWaNumber(waRaw);
  const qty = Math.max(1, Math.floor(Number(body.qty || 0)));
  const alamatLengkap = String(body.alamat_lengkap || '').trim();
  const lokasiLabel = String(body.lokasi_label || '').trim();
  const catatan = String(body.catatan || '').trim();
  const beratGram = Math.max(0, Math.round(Number(body.berat_gram || 0)));
  const hargaSatuan = Math.max(0, Math.round(Number(body.harga_satuan || 0)));
  const ongkirCost = Math.max(0, Math.round(Number(body.ongkir_cost || 0)));
  const ongkirLabel = String(body.ongkir_label || '').trim() || 'Dikonfirmasi admin';
  const metodeKirim = String(body.metode_kirim || 'ekspedisi').trim();

  if (!nama) return json({ ok: false, error: 'Nama wajib diisi.' }, 400);
  if (waNorm.length < 10) return json({ ok: false, error: 'Nomor WhatsApp tidak valid.' }, 400);
  if (qty < 1 || qty > 500) return json({ ok: false, error: 'Jumlah pesanan tidak valid.' }, 400);
  if (metodeKirim !== 'ambil_sendiri' && !alamatLengkap) {
    return json({ ok: false, error: 'Alamat lengkap wajib diisi untuk pengiriman.' }, 400);
  }

  const orderId = makeOrderId();
  const p = nowWIBParts();
  const waktuWib = `20${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} WIB`;
  const subtotal = hargaSatuan > 0 ? qty * hargaSatuan : 0;
  const totalEstimasi = subtotal > 0 ? subtotal + ongkirCost : ongkirCost;

  // 1) Kirim notifikasi Telegram (jika secret terpasang)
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
      `Jumlah: <b>${qty} pcs</b>` + (beratGram > 0 ? ` (~${beratGram.toLocaleString('id-ID')} gr)` : ''),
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

    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: tgChatId,
          text: lines.join('\n'),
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

  // 2) Sinkronisasi ke tab PO kalender-bvh (jika PO_SYNC_URL & PO_SYNC_SECRET terpasang)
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
          catatan: noteParts.join(' • ')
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
    subtotal,
    ongkir_cost: ongkirCost,
    total_estimasi: totalEstimasi,
    telegram_sent: telegramSent,
    telegram_error: telegramError || undefined,
    po_synced: poSynced,
    po_error: poError || undefined
  }, 200);
}
