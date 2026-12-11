// Edge Function: webhook bot ORDER untuk pelanggan ("Daftar dulu sebelum chat").
// Pelanggan datang dari tombol "Daftar & Chat" di website: t.me/<bot>?start=t_<talentId>
//  1. Bot memberi link daftar khusus talent itu (talents.signup_url, diatur admin).
//  2. Pelanggan mengirim ID akun yang dipakai daftar, lalu SS bukti daftar.
//  3. SS diteruskan ke admin (bot ini) & talent (bot absen) dengan tombol Konfirmasi / Tolak.
//  4. Setelah dikonfirmasi, pelanggan mendapat tombol chat ke talent + pesan otomatis berisi ID-nya.
// Secrets: TELEGRAM_ORDER_BOT_TOKEN, TELEGRAM_ADMIN_CHAT_ID, NOTIFY_WEBHOOK_SECRET (secret_token webhook)
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  ADMIN_IDS,
  ORDER_TOKEN,
  PROOF_BUCKET,
  type Signup,
  esc,
  markReviewed,
  reviewSignup,
  sendApprovedToCustomer,
  sendForReview,
  tgCall,
} from '../_shared/signups.ts';

const secret = Deno.env.get('NOTIFY_WEBHOOK_SECRET') ?? '';
const SITE_URL = (Deno.env.get('PUBLIC_SITE_URL') || 'https://paradoxnight.org').replace(/\/+$/, '');

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const reply = (chatId: number, text: string, extra: Record<string, unknown> = {}) =>
  tgCall(ORDER_TOKEN, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

type From = { id: number; username?: string; first_name?: string; last_name?: string };
const fullName = (f: From) => [f.first_name, f.last_name].filter(Boolean).join(' ').trim() || null;
const isAdmin = (...ids: (number | undefined)[]) => ids.some((id) => id != null && ADMIN_IDS.includes(String(id)));
const isHttpUrl = (u: unknown) => /^https?:\/\/\S+$/i.test(String(u ?? '').trim());

let botUsername = '';
async function getBotUsername() {
  if (!botUsername) {
    const me = await tgCall(ORDER_TOKEN, 'getMe', {});
    botUsername = me?.result?.username ?? '';
  }
  return botUsername;
}

async function publicTalent(id: string) {
  const { data } = await db
    .from('talents')
    .select('id, name, signup_url, telegram_username, is_active, id_verified_at')
    .eq('id', id)
    .maybeSingle();
  if (!data || data.is_active === false || !data.id_verified_at) return null;
  return data;
}

// Pendaftaran yang sedang diisi pelanggan ini (menunggu ID / SS)
async function activeSignup(chatId: number): Promise<Signup | null> {
  const { data } = await db
    .from('customer_signups')
    .select('*')
    .eq('customer_chat_id', chatId)
    .in('status', ['awaiting_id', 'awaiting_proof'])
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data as Signup | null;
}

const signupIntro = (name: string, url: string) => ({
  text:
    `Halo! Untuk chat dengan kak <b>${esc(name)}</b>, kamu wajib daftar dulu.\n\n` +
    '1️⃣ Tekan tombol <b>🔗 Daftar sekarang</b> di bawah\n' +
    '2️⃣ Setelah daftar, kirim <b>ID akun</b> yang kamu pakai daftar ke chat ini\n' +
    '3️⃣ Kirim <b>SS (screenshot) bukti daftar</b>\n\n' +
    `Setelah dicek admin / kak ${esc(name)}, kamu langsung bisa chat.`,
  extra: { reply_markup: { inline_keyboard: [[{ text: '🔗 Daftar sekarang', url }]] } },
});

async function handleStart(chatId: number, from: From, param: string) {
  if (!param.startsWith('t_')) {
    if (isAdmin(chatId, from.id)) {
      await reply(chatId, '👋 Halo admin! Bukti daftar pelanggan akan masuk ke chat ini lengkap dengan tombol Konfirmasi / Tolak.');
      return;
    }
    await reply(
      chatId,
      `Halo! Pilih talent di website PARADOX, lalu tekan tombol <b>Daftar &amp; Chat</b> di profilnya.\n\n${esc(SITE_URL)}`
    );
    return;
  }

  const talent = await publicTalent(param.slice(2));
  if (!talent) {
    await reply(chatId, 'Profil talent ini tidak ditemukan atau sedang tidak aktif. Pilih talent lain di website PARADOX.');
    return;
  }
  if (!isHttpUrl(talent.signup_url)) {
    await reply(chatId, `Pendaftaran untuk kak <b>${esc(talent.name)}</b> belum dibuka. Coba lagi nanti atau pilih talent lain.`);
    return;
  }

  const { data: existing } = await db
    .from('customer_signups')
    .select('*')
    .eq('talent_id', talent.id)
    .eq('customer_chat_id', chatId)
    .maybeSingle();

  if (existing?.status === 'approved') {
    await sendApprovedToCustomer(db, existing as Signup, talent.name, talent.telegram_username, existing.reviewed_by);
    return;
  }
  if (existing?.status === 'pending') {
    await reply(chatId, `⏳ Bukti daftar kamu untuk kak <b>${esc(talent.name)}</b> masih menunggu konfirmasi. Mohon ditunggu ya.`);
    return;
  }

  const row = {
    talent_id: talent.id,
    customer_chat_id: chatId,
    customer_username: from.username ?? null,
    customer_name: fullName(from),
    registered_id: null,
    proof_path: null,
    status: 'awaiting_id',
    reviewed_by: null,
    reviewed_at: null,
  };
  await db.from('customer_signups').upsert(row, { onConflict: 'talent_id,customer_chat_id' });

  const intro = signupIntro(talent.name, String(talent.signup_url).trim());
  await reply(chatId, intro.text, intro.extra);
}

async function handleText(chatId: number, text: string) {
  const s = await activeSignup(chatId);
  if (!s) {
    await reply(chatId, `Pilih talent di website PARADOX, lalu tekan <b>Daftar &amp; Chat</b> di profilnya.\n\n${esc(SITE_URL)}`);
    return;
  }
  if (s.status === 'awaiting_proof') {
    await reply(chatId, '📸 Sekarang kirim <b>SS bukti daftar</b> dalam bentuk foto ya.\n\nSalah ketik ID? Kirim ID yang benar lagi, nanti diganti.', {});
    // ID boleh diganti selama SS belum dikirim
    const id = text.trim().slice(0, 64);
    if (id && !id.startsWith('/')) await db.from('customer_signups').update({ registered_id: id }).eq('id', s.id);
    return;
  }
  const id = text.trim().slice(0, 64);
  if (!id || id.startsWith('/')) {
    await reply(chatId, 'Kirim <b>ID akun</b> yang kamu pakai saat daftar.');
    return;
  }
  await db.from('customer_signups').update({ registered_id: id, status: 'awaiting_proof' }).eq('id', s.id);
  await reply(chatId, `👍 ID <code>${esc(id)}</code> tersimpan.\n\n📸 Sekarang kirim <b>SS (screenshot) bukti daftar</b> dalam bentuk foto.`);
}

// deno-lint-ignore no-explicit-any
async function handlePhoto(chatId: number, from: From, msg: any) {
  const s = await activeSignup(chatId);
  if (!s) {
    await reply(chatId, `Pilih talent di website PARADOX dulu, lalu tekan <b>Daftar &amp; Chat</b> di profilnya.\n\n${esc(SITE_URL)}`);
    return;
  }
  if (s.status === 'awaiting_id' || !s.registered_id) {
    await reply(chatId, 'Kirim <b>ID akun</b> yang kamu pakai daftar dulu (berupa teks), baru setelah itu SS-nya.');
    return;
  }

  let fileId: string | undefined;
  let mime = 'image/jpeg';
  if (Array.isArray(msg.photo) && msg.photo.length) {
    fileId = msg.photo[msg.photo.length - 1].file_id;
  } else if (msg.document && /^image\/(jpeg|png|webp)$/.test(msg.document.mime_type ?? '')) {
    fileId = msg.document.file_id;
    mime = msg.document.mime_type;
  }
  if (!fileId) {
    await reply(chatId, 'Kirim SS dalam bentuk <b>foto</b> (JPG / PNG).');
    return;
  }

  const f = await tgCall(ORDER_TOKEN, 'getFile', { file_id: fileId });
  if (!f?.ok) {
    await reply(chatId, 'Gagal mengambil foto. Coba kirim ulang ya.');
    return;
  }
  const res = await fetch(`https://api.telegram.org/file/bot${ORDER_TOKEN}/${f.result.file_path}`);
  if (!res.ok) {
    await reply(chatId, 'Gagal mengambil foto. Coba kirim ulang ya.');
    return;
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
  const path = `${s.talent_id}/${s.id}-${Date.now()}.${ext}`;
  const up = await db.storage.from(PROOF_BUCKET).upload(path, bytes, { contentType: mime, upsert: true });
  if (up.error) {
    await reply(chatId, 'Gagal menyimpan foto. Coba kirim ulang ya.');
    return;
  }

  const { data: updated } = await db
    .from('customer_signups')
    .update({
      proof_path: path,
      status: 'pending',
      customer_username: from.username ?? s.customer_username,
      customer_name: fullName(from) ?? s.customer_name,
    })
    .eq('id', s.id)
    .select('*')
    .single();

  const { data: talent } = await db.from('talents').select('name').eq('id', s.talent_id).maybeSingle();
  await reply(
    chatId,
    `✅ Bukti daftar terkirim!\n\nAdmin / kak <b>${esc(talent?.name ?? 'talent')}</b> akan mengeceknya. Kamu akan dapat kabar di sini begitu dikonfirmasi.`
  );
  await sendForReview(db, updated as Signup, talent?.name ?? 'talent', await getBotUsername());
}

// deno-lint-ignore no-explicit-any
async function handleCallback(cq: any) {
  const data = String(cq.data ?? '');
  const chatId = cq.message?.chat?.id;
  const answer = (text: string) => tgCall(ORDER_TOKEN, 'answerCallbackQuery', { callback_query_id: cq.id, text });

  if (data.startsWith('sa:') || data.startsWith('sr:')) {
    if (!isAdmin(chatId, cq.from?.id)) {
      await answer('Hanya admin yang bisa mengonfirmasi.');
      return;
    }
    const r = await reviewSignup(db, data.slice(3), data.startsWith('sa:'), 'admin');
    await answer(r.message);
    if (cq.message) await markReviewed(ORDER_TOKEN, cq.message, r.ok ? `${r.message} oleh admin` : r.message);
    return;
  }

  if (data.startsWith('retry:')) {
    const { data: s } = await db
      .from('customer_signups')
      .select('id, talent_id, status')
      .eq('id', data.slice(6))
      .eq('customer_chat_id', chatId)
      .maybeSingle();
    if (!s || s.status !== 'rejected') {
      await answer('Tidak bisa diulang.');
      return;
    }
    await db
      .from('customer_signups')
      .update({ status: 'awaiting_id', registered_id: null, proof_path: null, reviewed_by: null, reviewed_at: null })
      .eq('id', s.id);
    const talent = await publicTalent(s.talent_id);
    await answer('Silakan kirim ulang');
    if (talent && isHttpUrl(talent.signup_url)) {
      const intro = signupIntro(talent.name, String(talent.signup_url).trim());
      await reply(chatId, intro.text, intro.extra);
    } else {
      await reply(chatId, 'Kirim <b>ID akun</b> yang kamu pakai daftar.');
    }
    return;
  }

  await answer('');
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('ok');
  if (!secret || req.headers.get('x-telegram-bot-api-secret-token') !== secret) {
    return new Response('Unauthorized', { status: 401 });
  }
  if (!ORDER_TOKEN) return new Response('ok');

  try {
    const update = await req.json();

    if (update.callback_query) {
      await handleCallback(update.callback_query);
      return new Response('ok');
    }

    const msg = update.message;
    if (!msg?.chat || msg.chat.type !== 'private' || !msg.from) return new Response('ok');
    const chatId: number = msg.chat.id;
    const from: From = msg.from;

    if (typeof msg.text === 'string') {
      const text = msg.text.trim();
      if (text.startsWith('/start')) {
        await handleStart(chatId, from, text.split(/\s+/)[1] ?? '');
      } else if (text.startsWith('/')) {
        await reply(chatId, `Pilih talent di website PARADOX, lalu tekan <b>Daftar &amp; Chat</b> di profilnya.\n\n${esc(SITE_URL)}`);
      } else {
        await handleText(chatId, text);
      }
    } else if (msg.photo || msg.document) {
      await handlePhoto(chatId, from, msg);
    }
  } catch (e) {
    console.error('order-bot error', e);
  }
  return new Response('ok');
});
