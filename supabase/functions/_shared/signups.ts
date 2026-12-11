// Logika bersama alur "Daftar dulu sebelum chat" (dipakai order-bot & talent-bot).
// Semua Edge Function berbagi secrets yang sama, jadi modul ini bisa memakai token kedua bot.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

export const ORDER_TOKEN = Deno.env.get('TELEGRAM_ORDER_BOT_TOKEN') ?? '';
export const TALENT_TOKEN = Deno.env.get('TELEGRAM_TALENT_BOT_TOKEN') ?? '';
export const PROOF_BUCKET = 'signup-proofs';

export const ADMIN_IDS = (Deno.env.get('TELEGRAM_ADMIN_CHAT_ID') ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

export const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// deno-lint-ignore no-explicit-any
export async function tgCall(token: string, method: string, body: Record<string, unknown>): Promise<any> {
  if (!token) return { ok: false, description: 'token kosong' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await r.json();
  } catch (e) {
    return { ok: false, description: String(e) };
  }
}

export type Signup = {
  id: string;
  talent_id: string;
  customer_chat_id: number;
  customer_username: string | null;
  customer_name: string | null;
  registered_id: string | null;
  proof_path: string | null;
  status: string;
  reviewed_by: string | null;
};

const who = (s: Signup) =>
  `${esc(s.customer_name || 'Pelanggan')}${s.customer_username ? ` (@${esc(s.customer_username)})` : ' (tanpa username)'}`;

export const reviewButtons = (id: string) => ({
  inline_keyboard: [
    [
      { text: '✅ Konfirmasi', callback_data: `sa:${id}` },
      { text: '❌ Tolak', callback_data: `sr:${id}` },
    ],
  ],
});

async function signedProofUrl(db: SupabaseClient, path: string | null) {
  if (!path) return null;
  const { data } = await db.storage.from(PROOF_BUCKET).createSignedUrl(path, 60 * 60 * 24);
  return data?.signedUrl ?? null;
}

async function talentChatId(db: SupabaseClient, talentId: string): Promise<number | null> {
  const { data } = await db.from('talent_telegram_links').select('telegram_chat_id').eq('talent_id', talentId).maybeSingle();
  return data ? Number(data.telegram_chat_id) : null;
}

async function notifyAdminBot(event: string, data: Record<string, unknown>) {
  const base = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
  await fetch(`${base}/functions/v1/notify-admin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-secret': Deno.env.get('NOTIFY_WEBHOOK_SECRET') ?? '' },
    body: JSON.stringify({ event, data }),
  }).catch(() => undefined);
}

// SS baru masuk: kirim ke admin (lewat bot order) dan ke talent (lewat bot absen) untuk dikonfirmasi
export async function sendForReview(db: SupabaseClient, s: Signup, talentName: string, orderBotUsername: string) {
  const url = await signedProofUrl(db, s.proof_path);
  const caption =
    `📝 <b>Bukti daftar baru</b>\n\n` +
    `Talent: <b>${esc(talentName)}</b>\n` +
    `Pelanggan: ${who(s)}\n` +
    `ID terdaftar: <code>${esc(s.registered_id)}</code>\n\n` +
    'Cek SS-nya, lalu tekan Konfirmasi kalau benar sudah daftar.';

  const send = (token: string, chatId: string | number, text: string) =>
    url
      ? tgCall(token, 'sendPhoto', { chat_id: chatId, photo: url, caption: text, parse_mode: 'HTML', reply_markup: reviewButtons(s.id) })
      : tgCall(token, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', reply_markup: reviewButtons(s.id) });

  // Admin: lewat bot order (admin perlu menekan Start di bot order sekali)
  let adminFailed = ADMIN_IDS.length === 0;
  for (const id of ADMIN_IDS) {
    const r = await send(ORDER_TOKEN, id, caption);
    if (!r?.ok) adminFailed = true;
  }
  if (adminFailed) {
    await notifyAdminBot('signup_pending', {
      talent_name: talentName,
      customer: `${s.customer_name ?? ''}${s.customer_username ? ` @${s.customer_username}` : ''}`.trim(),
      registered_id: s.registered_id,
      proof_url: url,
      order_bot: orderBotUsername,
    });
  }

  // Talent: lewat bot absen (kalau sudah terhubung)
  const tChat = await talentChatId(db, s.talent_id);
  if (tChat) {
    await send(
      TALENT_TOKEN,
      tChat,
      caption.replace('📝 <b>Bukti daftar baru</b>', '📝 <b>Ada pelanggan yang daftar lewat link kamu</b>')
    );
  }
}

// Konfirmasi / tolak. Hanya status "pending" yang bisa diproses (yang duluan menekan yang berlaku).
export async function reviewSignup(
  db: SupabaseClient,
  id: string,
  approve: boolean,
  by: 'admin' | 'talent'
): Promise<{ ok: boolean; message: string; signup?: Signup; talentName?: string }> {
  const { data: updated } = await db
    .from('customer_signups')
    .update({ status: approve ? 'approved' : 'rejected', reviewed_by: by, reviewed_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', 'pending')
    .select('*')
    .maybeSingle();

  if (!updated) {
    const { data: cur } = await db.from('customer_signups').select('status, reviewed_by').eq('id', id).maybeSingle();
    if (!cur) return { ok: false, message: 'Data pendaftaran tidak ditemukan.' };
    const label = cur.status === 'approved' ? 'dikonfirmasi' : cur.status === 'rejected' ? 'ditolak' : 'belum lengkap';
    return { ok: false, message: `Sudah ${label}${cur.reviewed_by ? ` oleh ${cur.reviewed_by}` : ''}.` };
  }

  const s = updated as Signup;
  const { data: talent } = await db.from('talents').select('name, telegram_username').eq('id', s.talent_id).maybeSingle();
  const name = talent?.name ?? 'talent';

  if (approve) {
    await sendApprovedToCustomer(db, s, name, talent?.telegram_username ?? null, by);
    const tChat = await talentChatId(db, s.talent_id);
    if (tChat) {
      await tgCall(TALENT_TOKEN, 'sendMessage', {
        chat_id: tChat,
        parse_mode: 'HTML',
        text:
          `✅ Pelanggan ${who(s)} sudah dikonfirmasi ${by === 'talent' ? 'oleh kamu' : 'oleh admin'}.\n` +
          `ID terdaftar: <code>${esc(s.registered_id)}</code>\n\nDia akan chat kamu sebentar lagi.`,
      });
    }
  } else {
    await tgCall(ORDER_TOKEN, 'sendMessage', {
      chat_id: s.customer_chat_id,
      parse_mode: 'HTML',
      text:
        `❌ Bukti daftar kamu untuk kak <b>${esc(name)}</b> ditolak.\n\n` +
        'Pastikan kamu sudah daftar lewat link yang diberikan, lalu kirim ulang ID dan SS bukti daftarnya.',
      reply_markup: { inline_keyboard: [[{ text: '🔁 Kirim ulang', callback_data: `retry:${s.id}` }]] },
    });
  }
  return { ok: true, message: approve ? 'Dikonfirmasi ✅' : 'Ditolak ❌', signup: s, talentName: name };
}

// Pesan ke pelanggan setelah dikonfirmasi: SS-nya dikirim balik (untuk diteruskan) + tombol chat ke talent
export async function sendApprovedToCustomer(
  db: SupabaseClient,
  s: Signup,
  talentName: string,
  talentUsername: string | null,
  by: string | null
) {
  const username = String(talentUsername ?? '').replace(/^@/, '').trim();
  if (!username) {
    await tgCall(ORDER_TOKEN, 'sendMessage', {
      chat_id: s.customer_chat_id,
      parse_mode: 'HTML',
      text: `✅ Pendaftaran kamu untuk kak <b>${esc(talentName)}</b> sudah dikonfirmasi.\nAdmin PARADOX akan segera menghubungkan kamu dengan talent.`,
    });
    return;
  }

  const url = await signedProofUrl(db, s.proof_path);
  if (url) {
    await tgCall(ORDER_TOKEN, 'sendPhoto', {
      chat_id: s.customer_chat_id,
      photo: url,
      caption: `📎 Bukti daftar kamu. Teruskan (forward) foto ini ke kak ${talentName} setelah mengirim pesan.`,
    });
  }

  const message =
    `Halo kak ${talentName}, aku sudah daftar lewat PARADOX ✅\n` +
    `ID terdaftar: ${s.registered_id ?? '-'}\n` +
    `Bukti SS sudah dikonfirmasi${by === 'talent' ? ' kakak' : ' admin'}, aku kirim SS-nya ya 👇`;

  await tgCall(ORDER_TOKEN, 'sendMessage', {
    chat_id: s.customer_chat_id,
    parse_mode: 'HTML',
    text:
      `✅ <b>Pendaftaran dikonfirmasi!</b>\n\n` +
      `Sekarang kamu bisa chat kak <b>${esc(talentName)}</b>. Tekan tombol di bawah: pesan berisi ID kamu sudah disiapkan, tinggal kirim, ` +
      'lalu teruskan foto bukti daftar di atas.',
    reply_markup: {
      inline_keyboard: [[{ text: `💬 Chat kak ${talentName}`, url: `https://t.me/${username}?text=${encodeURIComponent(message)}` }]],
    },
  });
}

// Setelah konfirmasi / tolak: ubah keterangan pesan dan hapus tombolnya
export async function markReviewed(token: string, msg: { chat: { id: number }; message_id: number; caption?: string; text?: string }, label: string) {
  const isPhoto = msg.caption !== undefined;
  const base = esc(isPhoto ? msg.caption : msg.text);
  await tgCall(token, isPhoto ? 'editMessageCaption' : 'editMessageText', {
    chat_id: msg.chat.id,
    message_id: msg.message_id,
    parse_mode: 'HTML',
    ...(isPhoto ? { caption: `${base}\n\n<b>${esc(label)}</b>` } : { text: `${base}\n\n<b>${esc(label)}</b>` }),
    reply_markup: { inline_keyboard: [] },
  });
}
