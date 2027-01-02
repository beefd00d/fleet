import { Form, type FormInstance } from 'antd';
import type { z } from 'zod';
import type { SavedKeysState } from '../../shared';
import type { IntegrationStatus } from './IntegrationCard';

const statusWithoutTest: Record<SavedKeysState, IntegrationStatus> = {
  missing: { color: 'default', text: 'Not set' },
  unreadable: { color: 'error', text: 'Cannot be decrypted' },
  set: { color: 'default', text: 'Not tested' },
};
const workingStatus: IntegrationStatus = { color: 'success', text: 'Working' };
const problemStatus: IntegrationStatus = { color: 'warning', text: 'Needs attention' };

export function describeStatus(state: SavedKeysState, check: { problems: string[] } | null): IntegrationStatus {
  if (state !== 'set' || !check) return statusWithoutTest[state];
  return check.problems.length === 0 ? workingStatus : problemStatus;
}

/** Checks a field with the schema that the server uses, and shows its message. */
export const fieldRule = (schema: z.ZodType) => ({
  validator: (_rule: unknown, value: unknown) => {
    const result = schema.safeParse(value ?? '');
    return result.success ? Promise.resolve() : Promise.reject(new Error(result.error.issues[0]?.message));
  },
});

/** What is saved is never shown, so anything that was entered is a change. */
export function useIsEntered<Values extends object>(form: FormInstance<Values>) {
  const entered = Form.useWatch((values: Values) => values, form) as Values | undefined;
  return Object.values(entered ?? {}).some(Boolean);
}
