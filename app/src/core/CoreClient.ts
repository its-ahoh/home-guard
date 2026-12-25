import { HistoryEntry, Snapshot, StateResponse } from '../alarm/types';

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'unauthorized';

export class CoreError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/**
 * Talks to the Home Guard core's local API (see core/src/api.ts).
 * The only file in the app that knows URLs and the wire format.
 */
export class CoreClient {
  private ws: WebSocket | null = null;
  private stopped = true;
  private retryMs = 1000;
  private statusListeners = new Set<(s: ConnectionStatus) => void>();
  private stateListeners = new Set<(s: Snapshot) => void>();
  private historyListeners = new Set<(h: HistoryEntry) => void>();

  constructor(private baseUrl: string, private token: string) {}

  getState(): Promise<StateResponse> {
    return this.request('GET', '/api/state');
  }

  arm(mode: string, countdownSeconds?: number, leaveSeconds?: number): Promise<StateResponse> {
    return this.request('POST', '/api/arm', { mode, countdownSeconds, leaveSeconds });
  }

  disarm(pin: string): Promise<StateResponse> {
    return this.request('POST', '/api/disarm', { pin });
  }

  history(limit = 100): Promise<HistoryEntry[]> {
    return this.request('GET', `/api/history?limit=${limit}`);
  }

  setPushToken(pushToken: string): Promise<void> {
    return this.request('POST', '/api/push-token', { pushToken });
  }

  onStatus(l: (s: ConnectionStatus) => void) { this.statusListeners.add(l); return () => { this.statusListeners.delete(l); }; }
  onState(l: (s: Snapshot) => void) { this.stateListeners.add(l); return () => { this.stateListeners.delete(l); }; }
  onHistory(l: (h: HistoryEntry) => void) { this.historyListeners.add(l); return () => { this.historyListeners.delete(l); }; }

  /** Live updates; reconnects with backoff until close(). */
  connect(): void {
    this.stopped = false;
    this.open();
  }

  close(): void {
    this.stopped = true;
    this.ws?.close();
    this.ws = null;
    this.emitStatus('disconnected');
  }

  private open(): void {
    this.emitStatus('connecting');
    const url = `${this.baseUrl.replace(/^http/, 'ws').replace(/\/$/, '')}/api/events?token=${encodeURIComponent(this.token)}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      this.retryMs = 1000;
      this.emitStatus('connected');
    };
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.type === 'state') this.stateListeners.forEach((l) => l(msg.snapshot));
      if (msg.type === 'history') this.historyListeners.forEach((l) => l(msg.entry));
    };
    ws.onclose = () => {
      if (this.stopped) return;
      this.emitStatus('disconnected');
      setTimeout(() => !this.stopped && this.open(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30000);
    };
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.baseUrl.replace(/\/$/, '') + path, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401) this.emitStatus('unauthorized');
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new CoreError(err.error ?? `Request failed (${res.status})`, res.status);
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  private emitStatus(s: ConnectionStatus): void {
    this.statusListeners.forEach((l) => l(s));
  }
}
