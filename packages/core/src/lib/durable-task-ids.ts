/**
 * Durable internal Task identities. Each keeps its source's UUIDv7 timestamp
 * prefix, so a callback or auto-resume Task's ID is not in turn order: it can
 * sort before turns that ran earlier in its Session.
 */
import { createHash } from 'node:crypto';
import type {
  GatewayInboundEventID,
  MessageID,
  SessionID,
  SessionReminderID,
  TaskID,
} from '../types';

function stableTaskId(sourceId: string, domain: string, discriminator = ''): TaskID {
  const digest = createHash('sha256')
    .update(`${domain}\0${sourceId}\0${discriminator}`)
    .digest('hex');
  const source = sourceId.replaceAll('-', '').toLowerCase();
  const timestampPrefix = /^[0-9a-f]{12}/.test(source) ? source.slice(0, 12) : digest.slice(0, 12);
  const compact = `${timestampPrefix}7${digest.slice(0, 19)}`.split('');
  compact[16] = ['8', '9', 'a', 'b'][Number.parseInt(digest[19] ?? '0', 16) % 4]!;
  const value = compact.join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}` as TaskID;
}

/** One durable Task per source completion event and callback target. */
export function completionCallbackTaskId(sourceTaskId: TaskID, targetSessionId: SessionID): TaskID {
  return stableTaskId(sourceTaskId, 'session_completion', targetSessionId);
}

/** One durable auto-resume Task per widget message. */
export function widgetAutoResumeTaskId(widgetId: MessageID): TaskID {
  return stableTaskId(widgetId, 'widget_auto_resume');
}

/** One re-admission per Task that failed to start, so racing handlers converge. */
export function taskStartRetryTaskId(failedTaskId: TaskID): TaskID {
  return stableTaskId(failedTaskId, 'task_start_retry');
}

/** One stable prompt Task for one durably admitted provider event. */
export function gatewayInboundTaskId(eventId: GatewayInboundEventID): TaskID {
  return stableTaskId(eventId, 'gateway_inbound_prompt');
}

/** Stable first-Session identity if listener recovery repeats initial admission. */
export function gatewayInboundSessionId(eventId: GatewayInboundEventID): SessionID {
  return stableTaskId(eventId, 'gateway_inbound_session') as unknown as SessionID;
}

/** One inline parent-transcript message per completed BTW Task. */
export function btwResultMessageId(sourceTaskId: TaskID, parentSessionId: SessionID): MessageID {
  return stableTaskId(sourceTaskId, 'btw_result', parentSessionId) as unknown as MessageID;
}

/** One corrective Task for one caller-selected interrupt idempotency key. */
export function interruptCorrectionTaskId(
  targetSessionId: SessionID,
  callerSessionId: SessionID,
  idempotencyKey: string
): TaskID {
  return stableTaskId(
    targetSessionId,
    'session_interrupt_correction',
    `${callerSessionId}\0${idempotencyKey}`
  );
}

/** One ephemeral digest Session per source completion event and standing destination. */
export function completionCallbackBtwSessionId(
  sourceTaskId: TaskID,
  targetSessionId: SessionID
): SessionID {
  return stableTaskId(sourceTaskId, 'session_completion_btw', targetSessionId) as SessionID;
}

/** One digest Task inside the deterministic callback BTW Session. */
export function completionCallbackBtwTaskId(
  sourceTaskId: TaskID,
  targetSessionId: SessionID
): TaskID {
  return stableTaskId(sourceTaskId, 'session_completion_btw_task', targetSessionId);
}

/** One final coordinator transcript message for a callback digest completion. */
export function completionCallbackBtwResultMessageId(
  sourceTaskId: TaskID,
  targetSessionId: SessionID
): MessageID {
  return stableTaskId(sourceTaskId, 'session_completion_btw_result', targetSessionId) as MessageID;
}

/** One immutable queued prompt for one one-shot Session reminder. */
export function sessionReminderTaskId(reminderId: SessionReminderID): TaskID {
  return stableTaskId(reminderId, 'session_reminder');
}

/** One durable continuation admission for one restart-interrupted source Task. */
export function restartRecoveryTaskId(sourceTaskId: TaskID): TaskID {
  return stableTaskId(sourceTaskId, 'restart_recovery');
}
