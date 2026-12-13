import type { NotificationEventType } from '@msync/shared';

export interface NotificationPayload {
  event: NotificationEventType;
  title: string;
  summary: string;
  details?: Record<string, string | number>;
  timestamp: string;
}

export interface NotificationChannelDriver {
  readonly type: string;
  readonly displayName: string;
  send(config: Record<string, unknown>, payload: NotificationPayload): Promise<void>;
  test(config: Record<string, unknown>): Promise<void>;
}
