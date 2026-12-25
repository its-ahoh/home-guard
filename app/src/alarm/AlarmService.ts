import { CoreClient } from '../core/CoreClient';
import { ArmMode, HistoryEntry, Snapshot, StateResponse } from './types';

/**
 * What the screens use. The core owns every rule (PIN checks, countdown, which sensor
 * counts); this only reads state and sends commands.
 */
export class AlarmService {
  constructor(private client: CoreClient) {}

  load(): Promise<StateResponse> {
    return this.client.getState();
  }

  arm(mode: ArmMode, countdownSeconds?: number, leaveSeconds?: number): Promise<StateResponse> {
    return this.client.arm(mode, countdownSeconds, leaveSeconds);
  }

  disarm(pin: string): Promise<StateResponse> {
    return this.client.disarm(pin);
  }

  history(limit?: number): Promise<HistoryEntry[]> {
    return this.client.history(limit);
  }

  subscribe(onState: (s: Snapshot) => void, onHistory?: (h: HistoryEntry) => void): () => void {
    const a = this.client.onState(onState);
    const b = onHistory ? this.client.onHistory(onHistory) : () => {};
    return () => {
      a();
      b();
    };
  }
}
