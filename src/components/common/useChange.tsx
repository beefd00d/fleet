import { useQueryClient } from '@tanstack/react-query';
import { App } from 'antd';
import type { ChangeResult, FieldChange } from '../../shared';
import { describeFailure } from '../connection/connection';

/** One message for all, so that several quick changes do not pile up. */
const successKey = 'change-succeeded';
const labelKeys = [['identifier'], ['name']];

/** Runs a change, tells the owner how it ended and loads everything on the page again. Null means that it failed. */
export function useChange() {
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  return async <Value,>(
    change: () => Promise<ChangeResult<Value>>,
    success: string,
    /** For a screen that says at the field why the change was refused. */
    showProblem: (problem: string) => void | Promise<void> = (problem) => void message.error(problem),
  ): Promise<({ ok: true } & Value) | null> => {
    try {
      const result = await change();
      if (!result.ok) {
        await showProblem(result.problem);
        // The name or number may have been taken in the meantime.
        await Promise.all(labelKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
        return null;
      }
      await queryClient.invalidateQueries();
      message.success({ key: successKey, content: success });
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
  return (title: string, changes: FieldChange[]): Promise<boolean> =>
    new Promise((resolve) => {
      modal.confirm({
        title,
        content: <ChangeList changes={changes} />,
        okText: 'Save',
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
