import { describe, expect, it } from 'vitest';
import { applyOp, CLOCK_SLACK_MS, NO_SEEDS, refillSeeds, stateHash, syncOps, type SyncOp } from '../src/server/sync';
import { advanceTo, createShelter } from '../src/sim/shelter/shelter';
import { REAL_MS_PER_GAME_HOUR } from '../src/sim/shelter/core';
import type { ShelterState } from '../src/sim/shelter/types';
import type { ShelterCommand } from '../src/server/game';

const H = REAL_MS_PER_GAME_HOUR;
const T0 = 1_800_000_000_000;

/** Como o banco devolve: JSON com as chaves em outra ordem. */
function viaDb(s: ShelterState): ShelterState {
  const shuffle = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(shuffle);
    if (v && typeof v === 'object') {
      const keys = Object.keys(v).sort().reverse();
      return Object.fromEntries(keys.map((k) => [k, shuffle((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return shuffle(JSON.parse(JSON.stringify(s))) as ShelterState;
}

function rng(seed: number) {
  let x = seed;
  return () => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0;
    return (x >>> 0) / 2 ** 32;
  };
}

/** Um aparelho jogando sem internet: relógio andando, comandos, olhadas e incursões. */
function playOffline(seed: number, hours: number) {
  const rand = rng(seed);
  const base = createShelter(seed, T0);
  refillSeeds(base, () => 1 + Math.floor(rand() * 1e9));
  const server = viaDb(base);
  const local = JSON.parse(JSON.stringify(base)) as ShelterState;
  const ops: SyncOp[] = [];
  let n = 0;
  let t = T0;
  let hash = '';
  // O aparelho guarda a impressão do estado logo depois de cada ação (é o que manda ao sincronizar).
  const push = (op: SyncOp) => {
    ops.push(op);
    applyOp(local, 'dev-a', op);
    hash = stateHash(local);
  };
  push({ n: ++n, at: t, k: 'open' });
  const cmds: ShelterCommand[] = [
    { type: 'build', recipe: 'workbench' },
    { type: 'task', id: 'iuri', task: 'scavenge' as never },
    { type: 'task', id: 'lena', task: 'rest' },
    { type: 'talk', id: 'marta' },
    { type: 'ration', on: true },
    { type: 'ration', on: false },
    { type: 'queue', recipe: 'rainCollector' },
  ];
  while (t < T0 + hours * H) {
    t += Math.floor(rand() * 50 * 60 * 1000);
    // O relógio da tela anda sozinho entre uma ação e outra.
    if (rand() < 0.7) advanceTo(local, t - Math.floor(rand() * 60_000));
    const roll = rand();
    if (roll < 0.4) push({ n: ++n, at: t, k: 'cmd', cmd: cmds[Math.floor(rand() * cmds.length)] });
    else if (roll < 0.6) push({ n: ++n, at: t, k: 'cmd', cmd: { type: 'seen' } });
    else if (roll < 0.7 && local.dilemmas.length) {
      const d = local.dilemmas[0];
      push({ n: ++n, at: t, k: 'cmd', cmd: { type: 'dilemma', id: d.id, option: d.options[0].id } });
    } else if (roll < 0.8) {
      const who = local.survivors.find((v) => v.status === 'home');
      if (!who) continue;
      push({ n: ++n, at: t, k: 'raid', req: { survivorId: who.id, locationId: 'market' } });
      const raid = local.activeRaid;
      if (raid) push({ n: ++n, at: t + 4 * 60_000, k: 'finish', raidId: raid.id, actions: [{ type: 'wait' }, { type: 'wait' }] as never });
    }
  }
  return { local, server, ops, end: t, hash: () => hash };
}

describe('save que sincroniza', () => {
  it('o servidor refaz a fila e chega no mesmo estado do aparelho', () => {
    for (const seed of [11, 202, 3003, 40004]) {
      const { local, server, ops, end, hash } = playOffline(seed, 24 * 6);
      const r = syncOps(server, 'dev-a', ops, end);
      expect(r.clockAhead).toBe(false);
      expect(r.applied).toBe(ops.length);
      expect(r.upTo).toBe(ops[ops.length - 1].n);
      expect(stateHash(server)).toBe(hash());
      expect(local.hour).toBeGreaterThanOrEqual(server.hour);
      expect(server.hour).toBeGreaterThan(24 * 5);
    }
  });

  it('a mesma fila mandada duas vezes vale uma vez só', () => {
    const { server, ops, end, hash } = playOffline(77, 48);
    syncOps(server, 'dev-a', ops, end);
    const again = syncOps(server, 'dev-a', ops, end + 1000);
    expect(again.applied).toBe(0);
    expect(stateHash(server)).toBe(hash());
  });

  it('ação com hora no futuro é recusada, com tudo o que vem depois', () => {
    const s = createShelter(5, T0);
    const now = T0 + 10 * H;
    const ops: SyncOp[] = [
      { n: 1, at: T0 + H, k: 'cmd', cmd: { type: 'build', recipe: 'workbench' } },
      { n: 2, at: now + CLOCK_SLACK_MS + 60_000, k: 'cmd', cmd: { type: 'ration', on: true } },
      { n: 3, at: now + 20 * H, k: 'cmd', cmd: { type: 'seen' } },
    ];
    const r = syncOps(s, 'dev-b', ops, now);
    expect(r.clockAhead).toBe(true);
    expect(r.applied).toBe(1);
    expect(r.upTo).toBe(3);
    expect(s.rationing).toBe(false);
    // Nunca anda mais horas de jogo do que o tempo real permitiu.
    expect(s.hour).toBeLessThanOrEqual(createShelter(5, T0).hour + 10);
  });

  it('incursão usa o talão e para quando ele acaba', () => {
    const s = createShelter(9, T0);
    const r0 = applyOp(s, 'd', { n: 1, at: T0, k: 'raid', req: { survivorId: 'marta', locationId: 'market' } });
    expect(r0.error).toBe(NO_SEEDS);
    s.seeds = [1234];
    const r1 = applyOp(s, 'd', { n: 2, at: T0 + 1000, k: 'raid', req: { survivorId: 'marta', locationId: 'market' } });
    expect(r1.error).toBeUndefined();
    expect(s.activeRaid?.seed).toBe(1234);
    expect(s.seeds).toEqual([]);
  });

  it('abrir o jogo depois de uma semana fora dá o mesmo resultado nos dois lados', () => {
    const s = createShelter(31, T0);
    const server = viaDb(s);
    const later = T0 + 24 * 9 * H;
    const op: SyncOp = { n: 1, at: later, k: 'open' };
    applyOp(s, 'd', op);
    syncOps(server, 'd', [op], later);
    expect(stateHash(server)).toBe(stateHash(s));
  });
});
