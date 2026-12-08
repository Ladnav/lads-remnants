// Save único que sincroniza. O aparelho aplica cada ação na hora (mesmas regras do servidor) e guarda
// numa fila com a hora real em que foi feita. Quando há internet, a fila vai para o servidor, que parte
// do último estado que confirmou, refaz as ações em ordem e devolve o estado oficial.
import type { Action } from '../sim/raid/types';
import { advanceTo, createShelter, MAX_CATCHUP_HOURS } from '../sim/shelter/shelter';
import { REAL_MS_PER_GAME_HOUR } from '../sim/shelter/core';
import type { ShelterState } from '../sim/shelter/types';
import { abandonRaid, applyCommand, devSkip, finishRaid, startRaid, type RaidRequest, type ShelterCommand } from './game';

/** Uma ação da fila. `n` cresce a cada ação do aparelho; `at` é a hora real (ms) em que foi feita. */
export type SyncOp =
  | { n: number; at: number; k: 'open' }
  | { n: number; at: number; k: 'cmd'; cmd: ShelterCommand }
  | { n: number; at: number; k: 'raid'; req: RaidRequest }
  | { n: number; at: number; k: 'finish'; raidId: number; actions: Action[] }
  | { n: number; at: number; k: 'skip'; hours: number };

/** Quantas sementes de incursão o servidor deixa guardadas no aparelho. */
export const SEED_BOOK = 10;
/** Folga para relógios um pouco fora (ms). Acima disso, a ação está "no futuro" e é recusada. */
export const CLOCK_SLACK_MS = 2 * 60 * 1000;
/** Ações por sincronização; o aparelho manda em partes se tiver mais. */
export const MAX_SYNC_OPS = 400;

export const NO_SEEDS = 'Acabaram as incursões guardadas. Conecte à internet para sair de novo.';

export interface OpResult {
  error?: string;
  value?: unknown;
}

/**
 * Aplica uma ação da fila. Roda igual no aparelho e no servidor: o resultado só depende do estado,
 * da ação e da hora gravada nela.
 */
export function applyOp(s: ShelterState, device: string, op: SyncOp, allowDev = false): OpResult {
  s.synced ??= {};
  s.synced[device] = op.n;
  switch (op.k) {
    case 'open':
      // Abrir o jogo encerra uma incursão largada no meio e põe o relógio em dia.
      abandonRaid(s);
      advanceTo(s, op.at);
      return {};
    case 'cmd': {
      const r = applyCommand(s, op.cmd, op.at);
      return r.ok ? {} : { error: r.error };
    }
    case 'raid': {
      const seed = s.seeds?.[0];
      if (!seed) {
        advanceTo(s, op.at);
        return { error: NO_SEEDS };
      }
      const r = startRaid(s, op.req, seed, op.at);
      if (!r.ok) return { error: r.error };
      s.seeds!.shift();
      return { value: r.value };
    }
    case 'finish': {
      const r = finishRaid(s, Number(op.raidId), op.actions, op.at);
      return r.ok ? { value: r.value } : { error: r.error };
    }
    case 'skip':
      advanceTo(s, op.at);
      if (allowDev) devSkip(s, op.hours);
      return allowDev ? {} : { error: 'Ferramentas de teste desligadas.' };
    default:
      return { error: 'Ação desconhecida.' };
  }
}

const isOp = (op: unknown): op is SyncOp => {
  const o = op as SyncOp | null;
  return !!o && typeof o === 'object' && Number.isInteger(o.n) && o.n > 0 && Number.isFinite(o.at) && typeof o.k === 'string';
};

export interface SyncResult {
  /** Última ação deste aparelho que o servidor já decidiu (aplicada ou recusada). */
  upTo: number;
  /** Alguma ação veio com hora no futuro: o relógio do aparelho está adiantado. */
  clockAhead: boolean;
  applied: number;
  /** Para as métricas: aberturas, incursões e comandos que valeram. */
  events: { kind: string; data?: unknown }[];
}

/**
 * O lado do servidor: refaz as ações que ainda não viu, em ordem. Ação repetida (resposta perdida no
 * caminho) é ignorada. Ação com hora no futuro é recusada junto com todas as seguintes, para que o
 * tempo de jogo nunca passe mais rápido que o tempo real.
 */
export function syncOps(s: ShelterState, device: string, ops: unknown[], nowMs: number, allowDev = false): SyncResult {
  s.synced ??= {};
  const seen = s.synced[device] ?? 0;
  const out: SyncResult = { upTo: seen, clockAhead: false, applied: 0, events: [] };
  let last = seen;
  for (const op of ops.slice(0, MAX_SYNC_OPS)) {
    if (!isOp(op) || op.n <= last) continue;
    if (op.at > nowMs + CLOCK_SLACK_MS) {
      out.clockAhead = true;
      // O resto da fila não vale: marca como decidido para não voltar.
      const lastSent = Math.max(...ops.filter(isOp).map((o) => o.n));
      s.synced[device] = Math.max(s.synced[device] ?? 0, lastSent);
      out.upTo = s.synced[device];
      return out;
    }
    const r = applyOp(s, device, op, allowDev);
    if (op.k === 'open') out.events.push({ kind: 'session' });
    else if (op.k === 'finish' && r.value) out.events.push({ kind: 'raid', data: r.value });
    else if (op.k === 'cmd' && !r.error && op.cmd?.type !== 'seen') out.events.push({ kind: 'cmd', data: { type: op.cmd?.type } });
    last = op.n;
    out.applied++;
  }
  out.upTo = Math.max(seen, last);
  return out;
}

/**
 * Abrigo começado sem internet: o servidor recria igual a partir da semente e da hora em que nasceu.
 * Só vale para quem ainda não tem abrigo no servidor, e com hora plausível (até 60 dias atrás).
 */
export function shelterFromOrigin(origin: unknown, nowMs: number): ShelterState | null {
  const o = origin as { seed?: unknown; ms?: unknown } | null;
  if (!o || typeof o !== 'object' || !Number.isInteger(o.seed) || !o.seed || typeof o.ms !== 'number' || !Number.isFinite(o.ms)) return null;
  if (o.ms > nowMs + CLOCK_SLACK_MS || o.ms < nowMs - 60 * 24 * 3600 * 1000) return null;
  return createShelter(o.seed as number, o.ms);
}

/** Repõe o talão de sementes (só o servidor, ou o modo 100% local, chama). */
export function refillSeeds(s: ShelterState, rand: () => number): void {
  s.seeds ??= [];
  while (s.seeds.length < SEED_BOOK) s.seeds.push(rand());
}

/** O relógio do aparelho pulou tanto que o abrigo perde o excesso: vira uma ação "abrir" na fila. */
export function needsOpen(s: ShelterState, nowMs: number): boolean {
  return nowMs - s.lastRealMs > MAX_CATCHUP_HOURS * REAL_MS_PER_GAME_HOUR;
}

/**
 * Impressão digital do estado: chaves em ordem (o banco reordena os campos do JSON) e números com
 * 6 casas, para comparar o estado do aparelho com o do servidor.
 */
export function stateHash(s: ShelterState): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const feed = (str: string) => {
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) ^ (h2 >>> 15);
    }
  };
  const walk = (v: unknown): void => {
    if (v === null || v === undefined) return feed('_');
    if (typeof v === 'number') return feed(Number.isInteger(v) ? String(v) : String(Math.round(v * 1e6) / 1e6));
    if (typeof v !== 'object') return feed(JSON.stringify(v));
    if (Array.isArray(v)) {
      feed('[');
      for (const x of v) {
        walk(x);
        feed(',');
      }
      return feed(']');
    }
    feed('{');
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o).sort()) {
      // Campo vazio e campo ausente contam igual (o JSON some com um, a migração cria o outro).
      if (o[k] === undefined || o[k] === null) continue;
      feed(k);
      feed(':');
      walk(o[k]);
      feed(',');
    }
    feed('}');
  };
  walk(s);
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}
