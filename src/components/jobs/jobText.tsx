import { Badge, type BadgeProps } from 'antd';
import type { JobState, JobStepState } from '../../shared';

const badges: Record<JobState | JobStepState, { status: BadgeProps['status']; text: string }> = {
  queued: { status: 'default', text: 'Waiting for its turn' },
  pending: { status: 'default', text: 'Not started' },
  running: { status: 'processing', text: 'Running' },
  succeeded: { status: 'success', text: 'Done' },
  skipped: { status: 'default', text: 'Skipped' },
  failed: { status: 'error', text: 'Failed' },
  interrupted: { status: 'warning', text: 'Interrupted' },
  cancelled: { status: 'warning', text: 'Cancelled' },
};

/** Always in words. The color is only a help. */
export function JobStateText({ state }: { state: JobState | JobStepState }) {
  const { status, text } = badges[state];
  return <Badge status={status} text={text} />;
}
