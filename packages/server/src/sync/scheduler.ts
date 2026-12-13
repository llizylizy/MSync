import { Cron } from 'croner';
import type { AccountStore } from '../accounts/store.js';
import type { PluginManager } from '../plugins/manager.js';
import type { SyncEngine, SyncRuleRecord } from './engine.js';

export class SyncScheduler {
  private readonly cronJobs = new Map<string, Cron>();
  private readonly lastAutoCheckAt = new Map<string, number>();
  private autoTimer: ReturnType<typeof setInterval> | null = null;
  private pollingAuto = false;

  constructor(
    private readonly syncEngine: SyncEngine,
    private readonly pluginManager: PluginManager,
    private readonly accountStore: AccountStore
  ) {}

  start(): void {
    this.reload();
    if (!this.autoTimer) {
      this.autoTimer = setInterval(() => {
        void this.tickAutoWatchers();
      }, 60_000);
    }
  }

  stop(): void {
    for (const job of this.cronJobs.values()) {
      job.stop();
    }
    this.cronJobs.clear();
    if (this.autoTimer) {
      clearInterval(this.autoTimer);
      this.autoTimer = null;
    }
  }

  reload(): void {
    for (const job of this.cronJobs.values()) {
      job.stop();
    }
    this.cronJobs.clear();

    const rules = this.syncEngine.listRules();
    for (const rule of rules) {
      if (!rule.enabled) continue;
      if (rule.scheduleMode === 'timer' && rule.cronExpression) {
        try {
          const job = new Cron(rule.cronExpression, () => {
            if (!this.syncEngine.isRuleRunning(rule.id) && !this.isRuleRateLimited(rule)) {
              void this.syncEngine.runSyncRule(rule.id, { trigger: 'timer' });
            }
          });
          this.cronJobs.set(rule.id, job);
        } catch (err) {
          console.error(`[scheduler] Invalid cron "${rule.cronExpression}" for rule ${rule.id}:`, err);
        }
      }
    }
  }

  getUpcomingRuns(): Array<{ ruleId: string; ruleName: string; mode: string; nextRunAt: string | null }> {
    const out: Array<{ ruleId: string; ruleName: string; mode: string; nextRunAt: string | null }> = [];
    for (const rule of this.syncEngine.listRules()) {
      if (!rule.enabled || rule.scheduleMode === 'manual') continue;
      if (rule.scheduleMode === 'timer') {
        const next = this.cronJobs.get(rule.id)?.nextRun();
        out.push({
          ruleId: rule.id,
          ruleName: rule.name,
          mode: 'timer',
          nextRunAt: next ? next.toISOString() : null,
        });
      } else if (rule.scheduleMode === 'auto') {
        const last = this.lastAutoCheckAt.get(rule.id) ?? Date.now();
        const next = new Date(last + rule.autoPollMinutes * 60_000);
        out.push({
          ruleId: rule.id,
          ruleName: rule.name,
          mode: 'auto',
          nextRunAt: next.toISOString(),
        });
      }
    }
    return out;
  }

  async tickAutoWatchers(): Promise<void> {
    if (this.pollingAuto) return;
    this.pollingAuto = true;
    try {
      const now = Date.now();
      const rules = this.syncEngine.listRules();
      for (const rule of rules) {
        if (!rule.enabled || rule.scheduleMode !== 'auto') continue;
        if (this.syncEngine.isRuleRunning(rule.id)) continue;
        if (this.isRuleRateLimited(rule)) continue;

        const lastCheck = this.lastAutoCheckAt.get(rule.id) ?? 0;
        if (now - lastCheck < rule.autoPollMinutes * 60_000) continue;
        this.lastAutoCheckAt.set(rule.id, now);

        try {
          const check = await this.hasRuleFingerprintChanged(rule);
          if (check.changed) {
            void this.syncEngine.runSyncRule(rule.id, {
              trigger: 'auto',
              knownFingerprints: { source: check.srcFp, dest: check.dstFp },
            });
          }
        } catch (err) {
          console.warn(`[scheduler] Auto-watch check failed for rule ${rule.name}:`, err);
        }
      }
    } finally {
      this.pollingAuto = false;
    }
  }

  private isRuleRateLimited(rule: SyncRuleRecord): boolean {
    const now = Date.now();
    try {
      const { account: srcAcct } = this.accountStore.getPluginAccountContext(rule.sourceAccountId);
      if (this.pluginManager.getPausedUntilMs(srcAcct.pluginId) > now) return true;
      const { account: dstAcct } = this.accountStore.getPluginAccountContext(rule.destAccountId);
      if (this.pluginManager.getPausedUntilMs(dstAcct.pluginId) > now) return true;
    } catch {
      return false;
    }
    return false;
  }

  private async hasRuleFingerprintChanged(
    rule: SyncRuleRecord
  ): Promise<{ changed: boolean; srcFp?: string; dstFp?: string }> {
    const { account: srcAcct, ctx: srcCtx } = this.accountStore.getPluginAccountContext(
      rule.sourceAccountId
    );
    if (!this.pluginManager.isEnabled(srcAcct.pluginId)) return { changed: false };
    const srcPlugin = this.pluginManager.getEnabledPlugin(srcAcct.pluginId);

    const srcFp = await srcPlugin.getPlaylistFingerprint(
      srcCtx,
      rule.sourceTargetId,
      rule.sourceTargetType === 'liked'
    );
    if (!rule.lastSourceFingerprint || srcFp !== rule.lastSourceFingerprint) {
      return { changed: true, srcFp };
    }

    if (rule.direction === 'two_way') {
      const { account: dstAcct, ctx: dstCtx } = this.accountStore.getPluginAccountContext(
        rule.destAccountId
      );
      if (!this.pluginManager.isEnabled(dstAcct.pluginId)) return { changed: false };
      const dstPlugin = this.pluginManager.getEnabledPlugin(dstAcct.pluginId);
      const dstFp = await dstPlugin.getPlaylistFingerprint(
        dstCtx,
        rule.destTargetId,
        rule.destTargetType === 'liked'
      );
      if (!rule.lastDestFingerprint || dstFp !== rule.lastDestFingerprint) {
        return { changed: true, srcFp, dstFp };
      }
      return { changed: false, srcFp, dstFp };
    }

    return { changed: false, srcFp };
  }
}
