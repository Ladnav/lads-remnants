import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import type { Account } from './backend';

/**
 * Conexão com o Supabase: login (anônimo, com e-mail vinculado depois), chamadas à Edge Function
 * "game" e avisos. Quem decide o jogo é o SyncedBackend (net/synced.ts); aqui é só o transporte.
 */
export class SupabaseRemote {
  private sb: SupabaseClient;
  private session: Session | null = null;

  constructor(
    private url: string,
    private key: string,
  ) {
    this.sb = createClient(url, key);
    this.sb.auth.onAuthStateChange((_e, session) => (this.session = session));
  }

  private async ensureSession(): Promise<void> {
    if (this.session) return;
    const { data } = await this.sb.auth.getSession();
    this.session = data.session;
    if (this.session) return;
    const { data: anon, error } = await this.sb.auth.signInAnonymously();
    if (error) throw new Error(`Não foi possível entrar: ${error.message}`);
    this.session = anon.session;
  }

  /** Chama a função "game". Erro de rede ou do servidor vira exceção. */
  async call<T>(body: unknown, timeoutMs = 15000): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('Sem internet.');
    await this.ensureSession();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.url}/functions/v1/game`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', apikey: this.key, Authorization: `Bearer ${this.session!.access_token}` },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as T & { error?: string; state?: unknown };
      if (!res.ok || !json.state) throw new Error(json.error ?? `Servidor respondeu ${res.status}.`);
      return json;
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw new Error('O servidor demorou demais para responder.');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Envio ao fechar a aba: segue mesmo com a página indo embora, e a resposta é ignorada. */
  beacon(body: unknown): void {
    if (!this.session) return;
    const text = JSON.stringify(body);
    // O navegador limita o corpo de um envio "keepalive" a 64 KB.
    if (text.length > 60000) return;
    void fetch(`${this.url}/functions/v1/game`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', apikey: this.key, Authorization: `Bearer ${this.session.access_token}` },
      body: text,
    }).catch(() => {});
  }

  account(): Account {
    const u = this.session?.user;
    return { online: true, anonymous: u?.is_anonymous ?? true, email: u?.email ?? null };
  }

  async linkEmail(email: string): Promise<string> {
    try {
      await this.ensureSession();
    } catch {
      return 'Sem internet agora. Tente vincular quando a conexão voltar.';
    }
    const { error } = await this.sb.auth.updateUser({ email });
    if (error) return `Não deu: ${error.message}`;
    return `Enviamos um link de confirmação para ${email}. Depois de confirmar, o abrigo fica salvo nesse e-mail.`;
  }

  async enablePush(): Promise<string> {
    const key = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined;
    if (!key || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      return 'Este navegador não recebe avisos. No iPhone, instale o jogo pela opção "Adicionar à Tela de Início" e tente de novo.';
    }
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return 'Os avisos só funcionam na versão publicada do jogo.';
    if ((await Notification.requestPermission()) !== 'granted') return 'Sem permissão. Libere as notificações deste site nas configurações do navegador.';
    try {
      await this.ensureSession();
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      const j = sub.toJSON();
      const { error } = await this.sb
        .from('push_subscriptions')
        .upsert({ endpoint: j.endpoint, user_id: this.session!.user.id, p256dh: j.keys?.p256dh, auth: j.keys?.auth });
      if (error) return `Não deu para registrar o aviso: ${error.message}`;
    } catch (e) {
      return `Não deu para ligar os avisos: ${(e as Error).message}`;
    }
    return 'Avisos ligados neste aparelho. Você será chamado quando baterem na porta, numa emergência, numa perda ou quando a expedição voltar.';
  }
}
