import { useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import type { ReactNode } from 'react';
import type { ChangeResult, FieldChange } from '../../shared';
import { describeFailure } from '../connection/connection';

/** Of the last success. The next one takes its place, so that quick changes do not pile up. */
let successCount = 0;
const detailsWidth = 560;

/** Runs a change, tells the owner how it ended and loads everything on the page again. Null means that it failed. */
export function useChange() {
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  return async <Value,>(
    change: () => Promise<ChangeResult<Value>>,
    /** Left out when the change shows itself, such as by a dialog that opens. */
    success?: string,
    /** For a screen that says at the field why the change was refused. */
    showProblem: (problem: string) => void | Promise<void> = (problem) => void message.error(problem),
  ): Promise<({ ok: true } & Value) | null> => {
    try {
      const result = await change();
      // Also after a refusal: something has changed, and the next form is filled from it.
      const reading = queryClient.invalidateQueries();
      if (!result.ok) {
        await showProblem(result.problem);
        await reading;
        return null;
      }
      await reading;
      if (success === undefined) return result;
      // Not the same key again: antd would keep the time of the old message, and the new one could vanish at once.
      message.destroy(successCount);
      successCount += 1;
      message.success({ key: successCount, content: success });
      return result;
    } catch (error) {
      message.error(describeFailure(error));
      return null;
    }
  };
}

/** Shows exactly what a change does, and asks before it happens. */
export function useConfirmChanges() {
  const { modal } = App.useApp();
  return (title: string, changes: FieldChange[], details?: ReactNode): Promise<boolean> =>
    new Promise((resolve) => {
      modal.confirm({
        title,
        content: (
          <>
            <ChangeList changes={changes} />
            {details}
          </>
        ),
        okText: 'Save',
        ...(details && { width: detailsWidth }),
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      });
    });
}

function ChangeList({ changes }: { changes: FieldChange[] }) {
  return (
    <dl className="m-0 mt-3 flex max-h-96 flex-col gap-2 overflow-y-auto">
      {changes.map(({ label, before, after }) => (
        <div key={label}>
          <dt className="text-text-secondary">{label}</dt>
          <dd className="m-0 break-words whitespace-pre-wrap">
            {before} → <strong>{after}</strong>
          </dd>
        </div>
      ))}
    </dl>
  );
}
