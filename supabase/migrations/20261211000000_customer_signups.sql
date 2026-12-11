-- Alur "Daftar dulu sebelum chat":
-- 1. Admin mengisi link daftar khusus per talent (talents.signup_url).
-- 2. Pelanggan klik "Daftar & Chat" di website -> bot order (t.me/<bot>?start=t_<talentId>).
-- 3. Bot memberi link daftar, lalu meminta ID akun yang dipakai daftar + SS bukti daftar.
-- 4. SS dikirim ke admin (bot order) dan ke talent (bot absen) dengan tombol Konfirmasi / Tolak.
-- 5. Setelah dikonfirmasi, pelanggan mendapat tombol chat ke talent dengan pesan otomatis berisi ID-nya.
-- Berlaku per talent: daftar untuk talent A tidak membuka chat ke talent B.

alter table public.talents add column if not exists signup_url text;

-- Link daftar hanya boleh diubah admin (talent tidak bisa mengganti lewat edit profil)
create or replace function public.talents_protect_columns()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if current_user not in ('authenticated', 'anon') or public.is_admin() then
    return new;
  end if;
  new.id             := old.id;
  new.likes_count    := old.likes_count;
  new.rating_average := old.rating_average;
  new.reviews_count  := old.reviews_count;
  new.id_verified_at := old.id_verified_at;
  new.verified       := old.verified;
  new.featured       := old.featured;
  new.age            := old.age;
  new.signup_url     := old.signup_url;
  return new;
end;
$$;

create table if not exists public.customer_signups (
  id                uuid primary key default gen_random_uuid(),
  talent_id         text not null references public.talents (id) on delete cascade,
  customer_chat_id  bigint not null,
  customer_username text,
  customer_name     text,
  registered_id     text,
  proof_path        text,
  status            text not null default 'awaiting_id'
                    check (status in ('awaiting_id', 'awaiting_proof', 'pending', 'approved', 'rejected')),
  reviewed_by       text check (reviewed_by in ('admin', 'talent')),
  reviewed_at       timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (talent_id, customer_chat_id)
);

create index if not exists customer_signups_chat_idx on public.customer_signups (customer_chat_id, updated_at desc);

drop trigger if exists customer_signups_touch on public.customer_signups;
create trigger customer_signups_touch
  before update on public.customer_signups
  for each row execute function public.touch_updated_at();

-- Hanya Edge Function (service role) yang mengakses tabel ini
alter table public.customer_signups enable row level security;

-- SS bukti daftar: bucket privat
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('signup-proofs', 'signup-proofs', false, 10485760, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Username bot order untuk tombol "Daftar & Chat" di website (bukan rahasia)
create or replace function public.order_bot_username()
returns text
language sql
stable
security definer
set search_path = public, private
as $$
  select value from private.app_config where key = 'order_bot_username';
$$;

grant execute on function public.order_bot_username() to anon, authenticated;

-- Ringkasan untuk Admin Studio: daftar pendaftaran pelanggan per talent
create or replace function public.admin_customer_signups(p_talent_id text default null)
returns table (
  id uuid, talent_id text, talent_name text, customer_username text, customer_name text,
  registered_id text, status text, reviewed_by text, reviewed_at timestamptz, created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.is_admin() then
    raise exception 'Hanya admin.';
  end if;
  return query
    select s.id, s.talent_id, t.name, s.customer_username, s.customer_name,
           s.registered_id, s.status, s.reviewed_by, s.reviewed_at, s.created_at
      from public.customer_signups s
      join public.talents t on t.id = s.talent_id
     where p_talent_id is null or s.talent_id = p_talent_id
     order by s.updated_at desc
     limit 200;
end;
$$;

revoke execute on function public.admin_customer_signups(text) from public, anon;
grant execute on function public.admin_customer_signups(text) to authenticated;
