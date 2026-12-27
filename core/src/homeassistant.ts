import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

/**
 * not_configured: no address and token yet.   connecting: first try since start or a new setup.
 * disconnected: lost or unreachable, retrying. auth_failed: Home Assistant refused the token.
 */
export type HaStatus = 'not_configured' | 'connecting' | 'connected' | 'disconnected' | 'auth_failed';

export type HaState = {
  entity_id: string;
  state: string;
  attributes: { friendly_name?: string; device_class?: string; [key: string]: unknown };
};

export type HaAccess = { url: string; token: string };

export type HaTimings = { answerMs: number; pingMs: number; retryMs: number; maxRetryMs: number; authRetryMs: number };

const TIMINGS: HaTimings = { answerMs: 10_000, pingMs: 30_000, retryMs: 1_000, maxRetryMs: 30_000, authRetryMs: 300_000 };

/** Home Assistant took too long. It may still have done what was asked. */
export class NoAnswer extends Error {}

/** "homeassistant.local:8123" or any page address inside Home Assistant -> "http://homeassistant.local:8123". */
export function normalizeUrl(input: string): string {
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    throw new Error('That address is not valid. Example: http://homeassistant.local:8123');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The address must start with http:// or https://');
  return url.origin;
}

/**
 * Live connection to Home Assistant's WebSocket API, using a long-lived access token.
 * Reconnects by itself, and after every connect sends the full list of states again, so
 * a door that opened while the connection was down is still noticed.
 *
 * Events: 'status' (HaStatus), 'states' (HaState[], everything, on connect),
 *         'state' (entityId, HaState | null) on each change; null = the entity was removed.
 */
export class HomeAssistantClient extends EventEmitter {
  status: HaStatus = 'not_configured';
  /** Why the last try failed, for the setup screen. */
  lastError = '';
  private access: HaAccess | undefined;
  private ws: WebSocket | null = null;
  private timers = new Set<NodeJS.Timeout>();
  private timings: HaTimings;
  private retry: number;
  /** Sends a request over the current connection; unset while there is none. */
  private ask?: (body: object, limit: number) => Promise<unknown>;

  constructor(timings: Partial<HaTimings> = {}) {
    super();
    this.timings = { ...TIMINGS, ...timings };
    this.retry = this.timings.retryMs;
  }

  /** Starts, or switches to another address or token. */
  configure(access: HaAccess | undefined): void {
    this.close();
    this.access = access;
    this.retry = this.timings.retryMs;
    this.setStatus(access ? 'connecting' : 'not_configured');
    if (access) this.connect(access);
  }

  /** Asks Home Assistant something, or has it do something. */
  request(body: { type: string; [key: string]: unknown }, limit = this.timings.answerMs): Promise<any> {
    return this.ask ? this.ask(body, limit) : Promise.reject(new Error("Can't reach Home Assistant"));
  }

  /** Stops and does not reconnect. */
  close(): void {
    this.ask = undefined;
    this.timers.forEach(clearTimeout);
    this.timers.clear();
    const ws = this.ws;
    this.ws = null;
    ws?.terminate();
  }

  private connect(access: HaAccess): void {
    const ws = new WebSocket(access.url.replace(/^http/, 'ws') + '/api/websocket');
    this.ws = ws;
    let nextId = 1;
    let statesId = 0;
    let pingId = 0;
    const waiting = new Map<number, { resolve: (result: unknown) => void; reject: (err: Error) => void }>();

    const fail = (reason: string, status: HaStatus = 'disconnected') => {
      if (this.ws !== ws) return; // already replaced, closed or handled
      this.close();
      this.lastError = reason;
      const wait = status === 'auth_failed' ? this.timings.authRetryMs : this.retry;
      this.retry = Math.min(this.retry * 2, this.timings.maxRetryMs);
      this.after(wait, () => this.connect(access));
      this.setStatus(status); // last, so a listener can close() or configure()
    };

    const lateIds = new Set<number>();
    const ask = (body: object, limit: number) =>
      new Promise<unknown>((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          lateIds.add(id);
          done(() => reject(new NoAnswer('Home Assistant did not answer')));
        }, limit);
        const done = (finish: () => void) => {
          clearTimeout(timer);
          waiting.delete(id);
          finish();
        };
        waiting.set(id, { resolve: (result) => done(() => resolve(result)), reject: (err) => done(() => reject(err)) });
        ws.send(JSON.stringify({ id, ...body }));
      });

    // Covers everything up to the first list of states.
    let answer = this.after(this.timings.answerMs, () => fail('Home Assistant did not answer'));
    const schedulePing = () => {
      answer = this.after(this.timings.pingMs, () => {
        pingId = nextId++;
        ws.send(JSON.stringify({ id: pingId, type: 'ping' }));
        answer = this.after(this.timings.answerMs, () => fail('Home Assistant stopped answering'));
      });
    };

    ws.on('error', (err) => fail(`Can't reach Home Assistant (${(err as NodeJS.ErrnoException).code ?? err.message})`));
    ws.on('close', () => {
      waiting.forEach(({ reject }) => reject(new Error('Lost the connection to Home Assistant')));
      fail('Home Assistant closed the connection');
    });
    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      let msg: any;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return fail('That address does not look like Home Assistant');
      }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: access.token }));
      } else if (msg.type === 'auth_invalid') {
        fail('Home Assistant refused the token', 'auth_failed');
      } else if (msg.type === 'auth_ok') {
        // Subscribe before asking for the states, so no change falls in between.
        ws.send(JSON.stringify({ id: nextId++, type: 'subscribe_events', event_type: 'state_changed' }));
        statesId = nextId++;
        ws.send(JSON.stringify({ id: statesId, type: 'get_states' }));
      } else if (msg.type === 'result' && waiting.has(msg.id)) {
        const { resolve, reject } = waiting.get(msg.id)!;
        if (msg.success) resolve(msg.result);
        else reject(new Error(msg.error?.message ?? 'Home Assistant refused it'));
      } else if (msg.type === 'result' && lateIds.delete(msg.id)) {
        // too late, nobody waits for it any more
      } else if (msg.type === 'result' && !msg.success) {
        fail(`Home Assistant refused a request: ${msg.error?.message ?? 'unknown error'}`);
      } else if (msg.type === 'result' && msg.id === statesId) {
        this.cancel(answer);
        this.retry = this.timings.retryMs;
        this.lastError = '';
        this.emit('states', msg.result as HaState[]);
        schedulePing();
        this.ask = ask;
        this.setStatus('connected'); // last, so a listener can close()
      } else if (msg.type === 'pong' && msg.id === pingId) {
        this.cancel(answer);
        schedulePing();
      } else if (msg.type === 'event' && msg.event?.event_type === 'state_changed') {
        this.emit('state', msg.event.data.entity_id as string, msg.event.data.new_state as HaState | null);
      }
    });
  }

  private setStatus(status: HaStatus): void {
    if (status === this.status) return;
    this.status = status;
    this.emit('status', status);
  }

  private after(ms: number, fn: () => void): NodeJS.Timeout {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  private cancel(t: NodeJS.Timeout): void {
    clearTimeout(t);
    this.timers.delete(t);
  }
}

/** Connects once to check an address and token. Rejects with a message for the setup screen. */
export function checkAccess(access: HaAccess): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = new HomeAssistantClient();
    client.on('status', (status: HaStatus) => {
      if (status === 'connecting') return;
      client.close();
      if (status === 'connected') resolve();
      else reject(new Error(client.lastError));
    });
    client.configure(access);
  });
}
