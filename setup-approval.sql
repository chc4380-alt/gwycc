-- 선생님 휴대폰 승인 알림에 필요한 표 2개. Supabase의 SQL Editor에서 한 번만 실행하면 됩니다.
-- 기존 표와 기록은 건드리지 않으며, 여러 번 실행해도 안전합니다.
create table if not exists public.staff_devices (
  id text primary key,
  name text not null,
  token_hash text not null,
  subscription jsonb,
  created_at timestamptz not null default now()
);
create table if not exists public.app_settings (
  key text primary key,
  value jsonb not null
);
-- 서버(service_role 키)만 읽고 쓸 수 있게 잠근다
alter table public.staff_devices enable row level security;
alter table public.app_settings enable row level security;
grant all on public.staff_devices, public.app_settings to service_role;
