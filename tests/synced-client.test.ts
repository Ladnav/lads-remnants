import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newShelter, randomSeed, resumeShelter } from '../src/server/game';
import { refillSeeds, shelterFromOrigin, stateHash, syncOps } from '../src/server/sync';
import { REAL_MS_PER_GAME_HOUR } from '../src/sim/shelter/core';
import type { ShelterState } from '../src/sim/shelter/types';

const H = REAL_MS_PER_GAME_HOUR;

/** O servidor de mentira: as mesmas regras da Edge Function, com o estado passando por JSON. */
class FakeRemote {
  saved: ShelterState | null = null;
  up = true;
  /** Hora do servidor (o relógio do aparelho pode estar errado). */
  now = () => this.serverNow ?? Date.now();
  serverNow: number | null = null;
  async call<T>(body: any): Promise<T> {
    if (!this.up) throw new Error('Sem internet.');
    const now = this.now();
    const saved = this.saved ? (JSON.parse(JSON.stringify(this.saved)) as ShelterState) : null;
    if (body.action !== 'sync') throw new Error('só sync');
    const state = saved ? resumeShelter(saved, now, 0) : (shelterFromOrigin(body.origin, now) ?? newShelter(now));
    const r = syncOps(state, body.device, body.ops, now, false);
    const match = !r.applied || stateHash(state) === body.hash;
    refillSeeds(state, randomSeed);
    this.saved = JSON.parse(JSON.stringify(state));
    return { state: JSON.parse(JSON.stringify(state)), value: { upTo: r.upTo, clockAhead: r.clockAhead, match } } as T;
  }
  beacon() {}
  account() {
    return { online: true, anonymous: true, email: null };
  }
  async linkEmail() {
    return '';
  }
  async enablePush() {
    return '';
  }
}

const store = new Map<string, string>();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  store.clear();
  vi.stubGlobal('window', { addEventListener() {} });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function client(remote: FakeRemote) {
  const { SyncedBackend } = await import('../src/net/synced');
  const b = new SyncedBackend(remote as never);
  const notes: string[] = [];
  b.onState((_s, note) => note && notes.push(note));
  return { b, notes };
}

describe('aparelho com fila offline', () => {
  it('joga um dia sem internet, reconecta e o servidor aceita', async () => {
    const remote = new FakeRemote();
    const { b, notes } = await client(remote);
    await b.load();
    await b.sync();
    expect(((b as any).state as ShelterState).seeds?.length).toBe(10);

    remote.up = false;
    await b.command({ type: 'build', recipe: 'workbench' });
    for (let i = 0; i < 48; i++) {
      vi.advanceTimersByTime(H / 2);
      b.advance(Date.now());
      b.seen();
      if (i === 10) await b.command({ type: 'task', id: 'lena', task: 'rest' });
      if (i === 20) {
        const r = await b.startRaid({ survivorId: 'marta', locationId: 'market' });
        expect(r.error).toBeUndefined();
        vi.advanceTimersByTime(3 * 60_000);
        await b.finishRaid(r.value!.id, [{ type: 'wait' }] as never);
      }
    }
    expect(b.account().pending).toBeGreaterThan(5);
    expect(b.account().reachable).toBe(false);

    // Fechou e abriu o jogo ainda sem internet: a fila continua guardada.
    await b.load();
    remote.up = true;
    await b.sync();
    expect(notes).toEqual([]);
    expect(b.account().pending).toBe(0);
    expect(remote.saved!.hour).toBeGreaterThan(20);
    expect(remote.saved!.seeds!.length).toBe(10);
    expect(remote.saved!.survivors.find((v) => v.id === 'marta')!.raidDay).toBeGreaterThan(0);
  });

  it('relógio adiantado: o que foi feito com a hora errada não vale', async () => {
    const remote = new FakeRemote();
    const { b, notes } = await client(remote);
    await b.load();
    await b.sync();
    const realNow = Date.now();
    remote.serverNow = realNow;
    remote.up = false;
    // O jogador adianta o relógio do aparelho em 10 horas para o tempo correr.
    vi.setSystemTime(realNow + 10 * H);
    b.advance(Date.now());
    await b.command({ type: 'ration', on: true });
    const localHour = ((b as any).state as ShelterState).hour;
    remote.up = true;
    await b.sync();
    expect(notes.some((n) => n.includes('adiantada'))).toBe(true);
    expect(remote.saved!.rationing).toBe(false);
    expect(remote.saved!.hour).toBeLessThan(localHour);
    expect(b.account().pending).toBe(0);
  });

  it('abrigo começado sem internet sobe igual para a conta', async () => {
    const remote = new FakeRemote();
    remote.up = false;
    const { b, notes } = await client(remote);
    await expect(b.load()).rejects.toThrow();
    b.startOffline();
    const createdHour = (await b.load()).hour;
    await b.command({ type: 'build', recipe: 'workbench' });
    vi.advanceTimersByTime(5 * H);
    b.advance(Date.now());
    b.seen();
    remote.up = true;
    await b.sync();
    expect(notes).toEqual([]);
    const sv = remote.saved!;
    expect(sv.project?.recipe === 'workbench' || sv.buildings.workbench === 1).toBe(true);
    expect(sv.hour).toBeGreaterThan(createdHour);
  });
});
