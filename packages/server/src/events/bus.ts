import { EventEmitter } from 'node:events';

export interface AppEvent {
  type: string;
  data: Record<string, unknown>;
  timestamp: string;
}

export class EventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  emit(type: string, data: Record<string, unknown> = {}): void {
    const event: AppEvent = {
      type,
      data,
      timestamp: new Date().toISOString(),
    };
    this.emitter.emit('event', event);
  }

  subscribe(listener: (event: AppEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => {
      this.emitter.off('event', listener);
    };
  }
}
