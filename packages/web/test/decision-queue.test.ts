import assert from 'node:assert/strict';
import test from 'node:test';
import {
  QuickDecisionQueue,
  type DecisionCompletion,
  type DecisionTask,
} from '../src/lib/decisionQueue.ts';
import type { Track } from '@msync/shared';

function sampleTrack(id: string): Track {
  return {
    externalId: id,
    platform: 'spotify',
    title: `Song ${id}`,
    artists: ['Artist'],
    album: 'Album',
    durationMs: 200000,
  };
}

test('QuickDecisionQueue executes tasks sequentially FIFO and tracks queued vs running states', async () => {
  const deferred = new Map<string, { resolve: (val: 'synced' | 'skipped') => void }>();
  const startedOrder: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const queue = new QuickDecisionQueue(async (task: DecisionTask) => {
    startedOrder.push(`${task.itemId}:${task.action}`);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await new Promise<'synced' | 'skipped'>((resolve) => {
        deferred.set(task.itemId, { resolve });
      });
    } finally {
      inFlight -= 1;
    }
  });

  const completions: DecisionCompletion[] = [];
  let drainCount = 0;
  queue.onComplete((evt) => completions.push(evt));
  queue.onDrain(() => {
    drainCount += 1;
  });

  assert.equal(
    queue.enqueue({
      itemId: 'item-1',
      action: 'match',
      previousStatus: 'uncertain',
      destTrack: sampleTrack('sp-1'),
      sourceTitle: 'Track 1',
    }),
    true
  );
  assert.equal(
    queue.enqueue({
      itemId: 'item-2',
      action: 'skip',
      previousStatus: 'unmatched',
      sourceTitle: 'Track 2',
    }),
    true
  );
  assert.equal(
    queue.enqueue({
      itemId: 'item-3',
      action: 'match',
      previousStatus: 'uncertain',
      destTrack: sampleTrack('sp-3'),
      sourceTitle: 'Track 3',
    }),
    true
  );

  // Wait a microtask so item-1 enters running state
  await Promise.resolve();
  const snap1 = queue.getSnapshot();
  assert.equal(snap1.pendingCount, 3);
  assert.deepEqual(snap1.byItemId['item-1'], { action: 'match', state: 'running' });
  assert.deepEqual(snap1.byItemId['item-2'], { action: 'skip', state: 'queued' });
  assert.deepEqual(snap1.byItemId['item-3'], { action: 'match', state: 'queued' });
  assert.deepEqual(startedOrder, ['item-1:match']);

  // Resolve item-1 -> item-2 starts
  deferred.get('item-1')!.resolve('synced');
  await new Promise((r) => setTimeout(r, 0));
  const snap2 = queue.getSnapshot();
  assert.equal(snap2.pendingCount, 2);
  assert.equal(snap2.byItemId['item-1'], undefined);
  assert.deepEqual(snap2.byItemId['item-2'], { action: 'skip', state: 'running' });
  assert.deepEqual(snap2.byItemId['item-3'], { action: 'match', state: 'queued' });

  // Resolve item-2 and item-3
  deferred.get('item-2')!.resolve('skipped');
  await new Promise((r) => setTimeout(r, 0));
  deferred.get('item-3')!.resolve('synced');
  await new Promise((r) => setTimeout(r, 0));

  const snapEnd = queue.getSnapshot();
  assert.equal(snapEnd.pendingCount, 0);
  assert.deepEqual(snapEnd.byItemId, {});
  assert.equal(maxInFlight, 1);
  assert.deepEqual(startedOrder, ['item-1:match', 'item-2:skip', 'item-3:match']);
  assert.equal(completions.length, 3);
  assert.equal(completions[0]?.ok, true);
  assert.equal(completions[0]?.status, 'synced');
  assert.equal(completions[1]?.status, 'skipped');
  assert.equal(drainCount, 1);
});

test('QuickDecisionQueue ignores duplicate clicks for pending items', async () => {
  let release!: () => void;
  const queue = new QuickDecisionQueue(
    () =>
      new Promise<'synced'>((resolve) => {
        release = () => resolve('synced');
      })
  );

  assert.equal(
    queue.enqueue({
      itemId: 'dup-1',
      action: 'match',
      previousStatus: 'uncertain',
      destTrack: sampleTrack('sp-1'),
      sourceTitle: 'Dup 1',
    }),
    true
  );
  assert.equal(
    queue.enqueue({
      itemId: 'dup-2',
      action: 'skip',
      previousStatus: 'unmatched',
      sourceTitle: 'Dup 2',
    }),
    true
  );

  // Duplicate on running item and on queued item must both be rejected
  assert.equal(
    queue.enqueue({
      itemId: 'dup-1',
      action: 'skip',
      previousStatus: 'uncertain',
      sourceTitle: 'Dup 1',
    }),
    false
  );
  assert.equal(
    queue.enqueue({
      itemId: 'dup-2',
      action: 'match',
      previousStatus: 'unmatched',
      destTrack: sampleTrack('sp-2'),
      sourceTitle: 'Dup 2',
    }),
    false
  );
  assert.equal(queue.getSnapshot().pendingCount, 2);

  release();
  await new Promise((r) => setTimeout(r, 0));
  release();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(queue.getSnapshot().pendingCount, 0);
});

test('QuickDecisionQueue isolates failures so subsequent queued tasks still run and failed item can be retried', async () => {
  let failNext = true;
  const queue = new QuickDecisionQueue(async (task) => {
    if (task.itemId === 'item-fail' && failNext) {
      throw new Error('429 rate limit');
    }
    return task.action === 'skip' ? 'skipped' : 'synced';
  });

  const completions: DecisionCompletion[] = [];
  queue.onComplete((evt) => completions.push(evt));

  queue.enqueue({
    itemId: 'item-fail',
    action: 'match',
    previousStatus: 'uncertain',
    destTrack: sampleTrack('sp-fail'),
    sourceTitle: 'Failing Track',
  });
  queue.enqueue({
    itemId: 'item-ok',
    action: 'skip',
    previousStatus: 'unmatched',
    sourceTitle: 'Next Track',
  });

  await new Promise((r) => setTimeout(r, 10));

  assert.equal(completions.length, 2);
  assert.equal(completions[0]?.ok, false);
  assert.ok(completions[0]?.error?.includes('Failing Track: 429 rate limit'));
  assert.equal(completions[1]?.ok, true);
  assert.equal(completions[1]?.status, 'skipped');
  assert.equal(queue.getSnapshot().byItemId['item-fail'], undefined);

  // Failed item can now be re-enqueued
  failNext = false;
  assert.equal(
    queue.enqueue({
      itemId: 'item-fail',
      action: 'match',
      previousStatus: 'uncertain',
      destTrack: sampleTrack('sp-fail'),
      sourceTitle: 'Failing Track',
    }),
    true
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(completions[2]?.ok, true);
  assert.equal(completions[2]?.status, 'synced');
});
