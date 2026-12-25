/**
 * Minimal Home Assistant WebSocket client.
 * Protocol: https://developers.home-assistant.io/docs/api/websocket
 *
 * The app never talks to Home Assistant anywhere else: screens use AlarmService,
 * which uses this client. That keeps a future backend swap in one place.
 */

export type HassEntity = {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed: string;
  last_updated: string;
};

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'auth_failed';

type Pending = { resolve: (value: unknown) => void; reject: (err: Error) => void };
type StateListener = (entity: HassEntity) => void;

export class HomeAssistantClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private stateListeners = new Set<StateListener>();
  private statusListeners = new Set<(s: ConnectionStatus) => void>();
  private status: ConnectionStatus = 'disconnected';
  private stopped = false;
  private retryMs = 1000;

  constructor(private baseUrl: string, private accessToken: string) {}

  /** Opens the socket, authenticates, and keeps reconnecting until close() is called. */
  connect(): void {
    this.stopped = false;
    this.open();
  }

  close(): void {
    this.stopped = true;
    this.ws?.close();
    this.ws = null;
    this.setStatus('disconnected');
  }

  onStatus(listener: (s: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  /** Called for every entity state change pushed by Home Assistant. */
  onStateChanged(listener: StateListener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  getStates(): Promise<HassEntity[]> {
    return this.send({ type: 'get_states' }) as Promise<HassEntity[]>;
  }

  callService(
    domain: string,
    service: string,
    entityId: string,
    data: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.send({
      type: 'call_service',
      domain,
      service,
      service_data: data,
      target: { entity_id: entityId },
    });
  }

  private open(): void {
    this.setStatus('connecting');
    const url = this.baseUrl.replace(/^http/, 'ws').replace(/\/$/, '') + '/api/websocket';
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onmessage = (event) => this.handle(JSON.parse(String(event.data)));
    ws.onclose = () => {
      this.failPending(new Error('Connection closed'));
      if (this.stopped || this.status === 'auth_failed') return;
      this.setStatus('disconnected');
      setTimeout(() => this.open(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 30000);
    };
  }

  private handle(msg: any): void {
    switch (msg.type) {
      case 'auth_required':
        this.ws?.send(JSON.stringify({ type: 'auth', access_token: this.accessToken }));
        return;
      case 'auth_ok':
        this.retryMs = 1000;
        this.setStatus('connected');
        this.send({ type: 'subscribe_events', event_type: 'state_changed' }).catch(() => {});
        return;
      case 'auth_invalid':
        this.setStatus('auth_failed');
        this.ws?.close();
        return;
      case 'event': {
        const entity = msg.event?.data?.new_state as HassEntity | null;
        if (entity) this.stateListeners.forEach((l) => l(entity));
        return;
      }
      case 'result': {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.success) p.resolve(msg.result);
        else p.reject(new Error(msg.error?.message ?? 'Home Assistant error'));
        return;
      }
    }
  }

  private send(payload: Record<string, unknown>): Promise<unknown> {
    if (!this.ws || this.status !== 'connected') {
      return Promise.reject(new Error('Not connected to Home Assistant'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws!.send(JSON.stringify({ id, ...payload }));
    });
  }

  private failPending(err: Error): void {
    this.pending.forEach((p) => p.reject(err));
    this.pending.clear();
  }

  private setStatus(s: ConnectionStatus): void {
    this.status = s;
    this.statusListeners.forEach((l) => l(s));
  }
}
