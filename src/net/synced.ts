import { randomSeed, type RaidRequest, type ShelterCommand } from '../server/game';
import { applyOp, needsOpen, NO_SEEDS, stateHash, type OpResult, type SyncOp } from '../server/sync';
import type { Action } from '../sim/raid/types';
import { advanceTo, createShelter, migrate } from '../sim/shelter/shelter';
import type { RaidOutcome } from '../sim/shelter/shelter';
import type { RaidTicket, ShelterState } from '../sim/shelter/types';
import type { Account, Backend, Reply } from './backend';
import type { SupabaseRemote } from './supabase';

const STORE_KEY = 'lads-remnants:sync:v1';
/** Ações por envio; o servidor aceita até 400. */
const BATCH = 300;

type Queued = SyncOp & { /** Impressão do estado logo depois desta ação. */ h: string };
type OpBody = SyncOp extends infer O ? (O extends SyncOp ? Omit<O, 'n' | 'at'> : never) : never;

interface Store {
  /** Identifica este aparelho na fila do servidor. */
  device: string;
  /** Número da última ação criada neste aparelho. */
  n: number;
  /** Último estado que o servidor confirmou. */
  base: ShelterState | null;
  /** Abrigo começado sem internet: o servidor recria igual a partir da semente e da hora. */
  origin: { seed: number; ms: number } | null;
  queue: Queued[];
}

interface SyncReply {
  state: ShelterState;
  value: { upTo: number; clockAhead: boolean; match: boolean };
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function readStore(): Store {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const st = JSON.parse(raw) as Store;
      if (st.device && Array.isArray(st.queue)) return st;
    }
  } catch {
    // Armazenamento bloqueado ou corrompido: começa do servidor.
  }
  const device = Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(16).padStart(2, '0')).join('');
  return { device, n: 0, base: null, origin: null, queue: [] };
}

/**
 * Um save só. O abrigo roda neste aparelho e cada ação entra numa fila com a hora em que foi feita;
 * com internet, a fila sobe e o servidor confere refazendo tudo. Sem internet dá para jogar dias.
 */
export class SyncedBackend implements Backend {
  readonly online = true;
  private store = readStore();
  private state: ShelterState | null = null;
  private syncing: Promise<void> | null = null;
  /** Pedido que chegou com outro envio no caminho: roda logo depois dele (uma vez só). */
  private again: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private reachable = false;
  private listener: (s: ShelterState, note?: string) => void = () => {};

  constructor(private remote: SupabaseRemote) {
    window.addEventListener('online', () => void this.sync());
    // De vez em quando, mesmo parado: traz o que mudou em outro aparelho e sobe o que faltou.
    setInterval(() => {
      if (!this.state?.activeRaid) void this.sync();
    }, 3 * 60 * 1000);
  }

  private persist(): void {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(this.store));
    } catch {
      // Sem espaço ou bloqueado: segue, e a fila sobe na próxima conexão.
    }
  }

  /** Estado = último confirmado + as ações ainda não confirmadas, na hora em que foram feitas. */
  private rebuild(): ShelterState {
    const s = migrate(clone(this.store.base!));
    for (const op of this.store.queue) applyOp(s, this.store.device, op, true);
    return s;
  }

  private push(body: OpBody): OpResult {
    const op = { ...body, n: ++this.store.n, at: Date.now() } as SyncOp;
    const r = applyOp(this.state!, this.store.device, op, true);
    this.store.queue.push({ ...op, h: stateHash(this.state!) });
    this.persist();
    this.later();
    return r;
  }

  /** Sobe a fila logo depois de uma rajada de cliques, não a cada clique. */
  private later(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.state?.activeRaid) void this.sync();
    }, 1500);
  }

  private reply<T>(r: OpResult): Reply<T> {
    return { state: this.state!, error: r.error, value: r.value as T };
  }

  onState(cb: (s: ShelterState, note?: string) => void): void {
    this.listener = cb;
  }

  async load(): Promise<ShelterState> {
    if (!this.store.base) await this.sync(true);
    else this.state = this.rebuild();
    this.push({ k: 'open' });
    void this.sync();
    return this.state!;
  }

  startOffline(): void {
    const origin = { seed: randomSeed(), ms: Date.now() };
    this.store.origin = origin;
    this.store.base = createShelter(origin.seed, origin.ms);
    this.store.queue = [];
    this.state = this.rebuild();
    this.persist();
  }

  /**
   * Manda a fila (em partes, se for grande) e troca o estado pelo oficial, refazendo por cima as ações
   * que surgiram enquanto a resposta não vinha. `strict` propaga o erro (primeira abertura).
   */
  sync(strict = false): Promise<void> {
    if (this.syncing) {
      this.again ??= this.syncing
        .catch(() => {})
        .then(() => {
          this.again = null;
          return this.sync(strict);
        });
      return this.again;
    }
    this.syncing = (async () => {
      try {
        for (;;) {
          const batch = this.store.queue.slice(0, BATCH);
          const last = batch[batch.length - 1];
          const r = await this.remote.call<SyncReply>({
            action: 'sync',
            device: this.store.device,
            ops: batch.map(({ h: _h, ...op }) => op),
            hash: last?.h ?? null,
            origin: this.store.origin,
          });
          this.reachable = true;
          this.store.base = r.state;
          this.store.origin = null;
          this.store.queue = this.store.queue.filter((op) => op.n > r.value.upTo);
          const s = this.rebuild();
          this.state = s;
          this.advance(Date.now());
          this.persist();
          let note: string | undefined;
          if (r.value.clockAhead) note = 'A hora deste aparelho está adiantada. O que foi feito com a hora errada não valeu: acerte o relógio.';
          else if (batch.length && !r.value.match) note = 'O servidor não bateu com este aparelho e o abrigo voltou para a versão dele.';
          this.listener(this.state, note);
          if (!batch.length || !this.store.queue.length || r.value.upTo < last.n) break;
        }
      } catch (e) {
        this.reachable = false;
        if (strict) throw e;
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  async command(cmd: ShelterCommand): Promise<Reply> {
    return this.reply(this.push({ k: 'cmd', cmd }));
  }

  async startRaid(req: RaidRequest): Promise<Reply<RaidTicket>> {
    if (!this.state!.seeds?.length) await this.sync();
    if (!this.state!.seeds?.length) return { state: this.state!, error: NO_SEEDS };
    return this.reply(this.push({ k: 'raid', req }));
  }

  async finishRaid(raidId: number, actions: Action[]): Promise<Reply<RaidOutcome>> {
    return this.reply(this.push({ k: 'finish', raidId, actions }));
  }

  async skip(hours: number): Promise<Reply> {
    return this.reply(this.push({ k: 'skip', hours }));
  }

  async reset(): Promise<ShelterState> {
    await this.sync(true);
    const r = await this.remote.call<{ state: ShelterState }>({ action: 'reset' });
    this.store.base = r.state;
    this.store.queue = [];
    this.state = this.rebuild();
    this.persist();
    await this.sync();
    return this.state;
  }

  advance(nowMs: number): number {
    const s = this.state;
    if (!s) return 0;
    // Mais de uma semana parado com a aba aberta: o excesso se perde, e isso precisa entrar na fila.
    if (needsOpen(s, nowMs) && !s.activeRaid) {
      const before = s.hour;
      this.push({ k: 'open' });
      return this.state!.hour - before;
    }
    return advanceTo(s, nowMs);
  }

  seen(): void {
    const s = this.state;
    if (!s || s.activeRaid) return;
    const same = s.lastSeenHour === s.hour && s.seenResources && Object.keys(s.resources).every((k) => s.seenResources![k as keyof typeof s.resources] === s.resources[k as keyof typeof s.resources]);
    if (!same) this.push({ k: 'cmd', cmd: { type: 'seen' } });
  }

  account(): Account {
    return { ...this.remote.account(), pending: this.store.queue.length, reachable: this.reachable };
  }

  linkEmail(email: string): Promise<string> {
    return this.remote.linkEmail(email);
  }

  enablePush(): Promise<string> {
    return this.remote.enablePush();
  }

  leaving(): void {
    this.seen();
    this.persist();
    if (!this.store.queue.length) return;
    const batch = this.store.queue.slice(0, BATCH);
    this.remote.beacon({ action: 'sync', device: this.store.device, ops: batch.map(({ h: _h, ...op }) => op), hash: batch[batch.length - 1].h, origin: this.store.origin });
  }
}
