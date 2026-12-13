import { api, type SongItemView, type Track } from './api.ts';

export type DecisionAction = 'match' | 'skip';
export type DecisionTaskState = 'queued' | 'running';

export interface DecisionTask {
  itemId: string;
  action: DecisionAction;
  previousStatus: SongItemView['status'];
  destTrack?: Track;
  sourceTitle: string;
}

export interface QueuedDecisionInfo {
  action: DecisionAction;
  state: DecisionTaskState;
}

export interface DecisionQueueSnapshot {
  byItemId: Record<string, QueuedDecisionInfo>;
  pendingCount: number;
  lastError: string | null;
}

export interface DecisionCompletion {
  itemId: string;
  action: DecisionAction;
  previousStatus: SongItemView['status'];
  destTrack?: Track;
  ok: boolean;
  status?: SongItemView['status'];
  error?: string;
}

export type DecisionExecutor = (task: DecisionTask) => Promise<SongItemView['status']>;

async function defaultExecutor(task: DecisionTask): Promise<SongItemView['status']> {
  if (task.action === 'match') {
    if (!task.destTrack) {
      throw new Error('destTrack is required for match action');
    }
    const res = await api<{ status?: SongItemView['status'] }>(`/api/songs/${task.itemId}/approve`, {
      method: 'POST',
      body: JSON.stringify({ destTrack: task.destTrack, syncNow: true }),
    });
    return res.status ?? 'synced';
  }

  await api(`/api/songs/${task.itemId}/skip`, { method: 'POST' });
  return 'skipped';
}

/**
 * Sequential FIFO queue for Quick Decision actions (Match / Skip) so users can click
 * across multiple rows without blocking while server mutations remain serialized.
 */
export class QuickDecisionQueue {
  private readonly queue: DecisionTask[] = [];
  private running: DecisionTask | null = null;
  private processing = false;
  private lastError: string | null = null;
  private snapshot: DecisionQueueSnapshot = {
    byItemId: {},
    pendingCount: 0,
    lastError: null,
  };

  private readonly stateListeners = new Set<() => void>();
  private readonly completionListeners = new Set<(event: DecisionCompletion) => void>();
  private readonly drainListeners = new Set<() => void>();

  constructor(private readonly executor: DecisionExecutor = defaultExecutor) {}

  getSnapshot = (): DecisionQueueSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  };

  onComplete = (listener: (event: DecisionCompletion) => void): (() => void) => {
    this.completionListeners.add(listener);
    return () => {
      this.completionListeners.delete(listener);
    };
  };

  onDrain = (listener: () => void): (() => void) => {
    this.drainListeners.add(listener);
    return () => {
      this.drainListeners.delete(listener);
    };
  };

  clearError = (): void => {
    if (this.lastError === null) return;
    this.lastError = null;
    this.rebuildSnapshot();
    this.emitState();
  };

  enqueue(task: DecisionTask): boolean {
    if (
      this.running?.itemId === task.itemId ||
      this.queue.some((queued) => queued.itemId === task.itemId)
    ) {
      return false;
    }

    this.queue.push(task);
    this.rebuildSnapshot();
    this.emitState();
    void this.pump();
    return true;
  }

  private rebuildSnapshot(): void {
    const byItemId: Record<string, QueuedDecisionInfo> = {};
    if (this.running) {
      byItemId[this.running.itemId] = { action: this.running.action, state: 'running' };
    }
    for (const task of this.queue) {
      byItemId[task.itemId] = { action: task.action, state: 'queued' };
    }
    this.snapshot = {
      byItemId,
      pendingCount: (this.running ? 1 : 0) + this.queue.length,
      lastError: this.lastError,
    };
  }

  private emitState(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  private async pump(): Promise<void> {
    if (this.processing) return;
    this.processing = true;

    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        this.running = next;
        this.rebuildSnapshot();
        this.emitState();

        try {
          const status = await this.executor(next);
          this.running = null;
          this.rebuildSnapshot();
          this.emitState();
          for (const listener of this.completionListeners) {
            listener({
              itemId: next.itemId,
              action: next.action,
              previousStatus: next.previousStatus,
              destTrack: next.destTrack,
              ok: true,
              status,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = `${next.sourceTitle}: ${msg}`;
          this.running = null;
          this.rebuildSnapshot();
          this.emitState();
          for (const listener of this.completionListeners) {
            listener({
              itemId: next.itemId,
              action: next.action,
              previousStatus: next.previousStatus,
              destTrack: next.destTrack,
              ok: false,
              error: this.lastError,
            });
          }
        }
      }
    } finally {
      this.processing = false;
      if (this.queue.length > 0) {
        void this.pump();
      } else if (!this.running) {
        for (const listener of this.drainListeners) {
          listener();
        }
      }
    }
  }
}

export const quickDecisionQueue = new QuickDecisionQueue();
