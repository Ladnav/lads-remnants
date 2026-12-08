-- Save único que sincroniza: o estado oficial só muda com as ações do jogador. O relógio dos avisos
-- simula numa cópia e guarda aqui até onde já avisou, para não repetir.
alter table public.shelters add column if not exists notified_at timestamptz;
