// Edge Function "game": a autoridade do Lads Remnants.
// As regras vêm de src/server/game.ts, empacotadas em _game.js por `npm run build:edge`.
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  applyCommand,
  devSkip,
  finishRaid,
  isFinished,
  newShelter,
  openShelter,
  randomSeed,
  refillSeeds,
  resumeShelter,
  shelterFromOrigin,
  startRaid,
  stateHash,
  syncOps,
} from './_game.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});
const DEV_TOOLS = Deno.env.get('ALLOW_DEV_TOOLS') === 'true';

// deno-lint-ignore no-explicit-any
type State = any;

/** Dia de jogo e quantos seguem vivos, para as métricas. */
const snapshot = (s: State) => ({
  day: Math.floor((s?.hour ?? 0) / 24) + 1,
  alive: (s?.survivors ?? []).filter((v: { status: string }) => v.status === 'home' || v.status === 'away' || v.status === 'raid').length,
});

/** Registra um acontecimento para as métricas. Nunca derruba a jogada: se falhar, segue. */
async function track(userId: string, kind: string, s: State, data?: unknown): Promise<void> {
  try {
    await admin.from('play_events').insert({ user_id: userId, kind, ...snapshot(s), data: data ?? null });
  } catch {
    // Métrica perdida não importa.
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405);

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  const { data: auth } = await admin.auth.getUser(token);
  const user = auth?.user;
  if (!user) return json({ error: 'Não autenticado.' }, 401);

  // deno-lint-ignore no-explicit-any
  const body: any = await req.json().catch(() => ({}));

  // Lê → aplica → grava com checagem de versão; se outra aba gravou no meio, tenta de novo.
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: row, error: readErr } = await admin
      .from('shelters')
      .select('state, version')
      .eq('user_id', user.id)
      .maybeSingle();
    if (readErr) return json({ error: 'Falha ao ler o abrigo.' }, 500);

    const now = Date.now();
    const saved: State | null = row?.state ?? null;
    let state: State;
    let error: string | undefined;
    let value: unknown;
    // deno-lint-ignore no-explicit-any
    let events: { kind: string; data?: unknown }[] = [];

    switch (body.action) {
      case 'load':
        state = openShelter(saved, now, randomSeed());
        break;
      case 'reset':
        if (saved && !isFinished(resumeShelter(saved, now, 0))) return json({ error: 'A comunidade ainda está viva.' }, 400);
        state = newShelter(now);
        break;
      case 'command': {
        state = resumeShelter(saved, now, randomSeed());
        const r = applyCommand(state, body.cmd, now);
        if (!r.ok) error = r.error;
        break;
      }
      case 'startRaid': {
        state = resumeShelter(saved, now, randomSeed());
        const r = startRaid(state, body.req, randomSeed(), now);
        if (r.ok) value = r.value;
        else error = r.error;
        break;
      }
      case 'finishRaid': {
        state = resumeShelter(saved, now, randomSeed());
        const r = finishRaid(state, Number(body.raidId), body.actions, now);
        if (r.ok) value = r.value;
        else error = r.error;
        break;
      }
      case 'sync': {
        // Fila do aparelho: refaz as ações em ordem a partir do último estado confirmado.
        const device = typeof body.device === 'string' ? body.device.slice(0, 64) : '';
        if (!device) return json({ error: 'Aparelho sem identificação.' }, 400);
        const ops = Array.isArray(body.ops) ? body.ops : [];
        state = saved ? resumeShelter(saved, now, 0) : (shelterFromOrigin(body.origin, now) ?? newShelter(now));
        const r = syncOps(state, device, ops, now, DEV_TOOLS);
        const match = !r.applied || stateHash(state) === body.hash;
        refillSeeds(state, randomSeed);
        events = r.events;
        value = { upTo: r.upTo, clockAhead: r.clockAhead, match };
        break;
      }
      case 'skip':
        state = resumeShelter(saved, now, randomSeed());
        if (DEV_TOOLS) devSkip(state, Number(body.hours) || 0);
        else error = 'Ferramentas de teste desligadas neste servidor.';
        break;
      default:
        return json({ error: 'Ação desconhecida.' }, 400);
    }

    const fields = { state, hour: state.hour, updated_at: new Date().toISOString() };
    if (!row) {
      const { error: insErr } = await admin.from('shelters').insert({ user_id: user.id, ...fields, version: 1 });
      if (insErr) continue; // outra requisição criou primeiro: tenta de novo em cima dela
    } else {
      const { data: updated, error: updErr } = await admin
        .from('shelters')
        .update({ ...fields, version: row.version + 1 })
        .eq('user_id', user.id)
        .eq('version', row.version)
        .select('version');
      if (updErr) return json({ error: 'Falha ao salvar o abrigo.' }, 500);
      if (!updated?.length) continue;
    }
    // Métricas: abertura do jogo, incursões, fim da história e recomeço.
    const was = saved ? isFinished(resumeShelter(saved, now, 0)) : false;
    if (body.action === 'sync') {
      if (!saved) await track(user.id, 'first_session', state);
      const rows = events.map((e) => ({ user_id: user.id, kind: e.kind, ...snapshot(state), data: e.data ?? null }));
      if (rows.length) {
        try {
          await admin.from('play_events').insert(rows);
        } catch {
          // Métrica perdida não importa.
        }
      }
    }
    if (body.action === 'load') await track(user.id, saved ? 'session' : 'first_session', state);
    if (body.action === 'finishRaid' && value) await track(user.id, 'raid', state, value);
    if (body.action === 'reset') await track(user.id, 'reset', saved ?? state, { ended: saved?.ended ?? null });
    if (!was && isFinished(state)) await track(user.id, state.ended ? 'evacuated' : 'game_over', state, { saved: state.ended?.saved ?? null });
    if (body.action === 'command' && !error && body.cmd?.type && body.cmd.type !== 'seen') await track(user.id, 'cmd', state, { type: body.cmd.type });
    return json({ state, error, value });
  }
  return json({ error: 'O abrigo está ocupado. Tente de novo.' }, 409);
});
