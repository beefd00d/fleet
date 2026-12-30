import { EditOutlined } from '@ant-design/icons';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button } from 'antd';
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { machineQuery, saveMachine } from '../../functions/machines';
import type { MachinePage } from '../../server/machines/readMachine';
import {
  detailLabel,
  detailText,
  isSameDetail,
  listChanges,
  machineDetailsSchema,
  type DetailField,
  type MachineDetails,
} from '../../shared';
import { useChange, useConfirmChanges } from '../common/useChange';
import { DetailInput } from './DetailInput';

/** What Fleet does with a machine depends on its kind, and the totals of all costs on the others. */
const confirmedFields: readonly DetailField[] = ['kind', 'priceCents', 'termMonths', 'renewalDate'];

interface EditableDetailProps {
  machine: MachinePage;
  field: DetailField;
  /** The value as the page shows it. */
  children: ReactNode;
}

/** A value with a pencil, which puts the input in its place. Every field that the owner enters is edited with it. */
export function EditableDetail({ machine, field, children }: EditableDetailProps) {
  const [state, setState] = useState<'shown' | 'editing' | 'focused'>('shown');
  if (state === 'editing') {
    return (
      <DetailEditor machine={machine} field={field} onClose={(hadFocus) => setState(hadFocus ? 'focused' : 'shown')} />
    );
  }
  return (
    <div className="flex min-w-0 items-start gap-1">
      <div className="min-w-0 wrap-anywhere">{children}</div>
      <Button
        type="text"
        size="small"
        icon={<EditOutlined />}
        aria-label={`Edit ${detailLabel(field)}`}
        // The input that had the focus is gone, and the keyboard would start again at the top of the page.
        autoFocus={state === 'focused'}
        onClick={() => setState('editing')}
      />
    </div>
  );
}

interface DetailEditorProps extends Omit<EditableDetailProps, 'children'> {
  /** Says whether the owner was still in this field, and not already in another one. */
  onClose: (hadFocus: boolean) => void;
}

function DetailEditor({ machine, field, onClose }: DetailEditorProps) {
  const label = detailLabel(field);
  const problemId = useId();
  const form = useRef<HTMLFormElement>(null);
  const queryClient = useQueryClient();
  const change = useChange();
  const confirmChanges = useConfirmChanges();
  const [seen, setSeen] = useState(machine);
  const [changes, setChanges] = useState<Partial<MachineDetails>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ reason: string; value: string | null } | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // The page may have been refreshed since. As long as this field is still what the owner saw, that is no conflict.
  const current = isSameDetail(field, seen.details, machine.details) ? machine : seen;

  const close = () => {
    const { activeElement } = document;
    onClose(activeElement === document.body || Boolean(form.current?.contains(activeElement)));
  };

  const showRefusal = async (reason: string) => {
    const { queryKey } = machineQuery(machine.id);
    await queryClient.invalidateQueries({ queryKey });
    const latest = queryClient.getQueryData(queryKey);
    if (!latest || latest.seenUpdatedAt === current.seenUpdatedAt) {
      setProblem(reason);
      return;
    }
    setSeen(latest);
    const isSame = isSameDetail(field, current.details, latest.details);
    setConflict({ reason, value: isSame ? null : detailText(field, latest.details) });
  };

  const save = async () => {
    setProblem(null);
    setConflict(null);
    const { data: wanted, error } = machineDetailsSchema.safeParse({ ...current.details, ...changes });
    if (error) {
      setProblem(error.issues[0]?.message ?? 'This value is not right');
      return;
    }
    const differences = listChanges(current.details, wanted);
    if (differences.length === 0) {
      close();
      return;
    }
    const needsConfirmation = confirmedFields.includes(field) || differences.length > 1;
    if (needsConfirmation && !(await confirmChanges('Save this change?', differences))) return;
    const data = { machineId: machine.id, seenUpdatedAt: current.seenUpdatedAt, changes };
    if (await change(() => saveMachine({ data }), 'Saved', showRefusal)) close();
  };

  const submit = async () => {
    if (isSaving) return;
    setIsSaving(true);
    await save();
    setIsSaving(false);
  };

  const handleKey = (event: KeyboardEvent<HTMLFormElement>) => {
    const target = event.target as HTMLElement;
    if (event.nativeEvent.isComposing) return;
    // An open list closes first.
    if (event.key === 'Escape' && !isSaving && target.getAttribute('aria-expanded') !== 'true') {
      event.stopPropagation();
      close();
      return;
    }
    // Enter picks the entry of an open list that is highlighted, and adds a tag that was typed.
    if (document.getElementById(target.getAttribute('aria-activedescendant') ?? '')) return;
    if (field === 'tags' && target instanceof HTMLInputElement && target.value.trim() !== '') return;
    const isButton = target.tagName === 'BUTTON' && target.role !== 'switch';
    const startsNewLine = target.tagName === 'TEXTAREA' && !event.ctrlKey && !event.metaKey;
    if (event.key !== 'Enter' || isButton || startsNewLine) return;
    // Enter would otherwise turn the switch and open the list.
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.requestSubmit();
  };

  return (
    <form
      ref={form}
      aria-label={`Edit ${label}`}
      className="flex w-full max-w-xl min-w-0 flex-col gap-2"
      onKeyDownCapture={handleKey}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DetailInput
        field={field}
        machine={current}
        draft={{ ...current.details, ...changes }}
        isReadOnly={isSaving}
        onChange={(changed) => {
          if (isSaving) return;
          setChanges(changed);
          setProblem(null);
        }}
        inputProps={{
          autoFocus: true,
          'aria-label': label,
          ...(problem !== null && { status: 'error', 'aria-invalid': true, 'aria-describedby': problemId }),
        }}
      />
      {problem !== null && (
        <div id={problemId} role="alert" className="text-error">
          {problem}
        </div>
      )}
      {conflict && (
        <Alert
          type="warning"
          title={`${conflict.reason}. Nothing was saved.`}
          description={
            conflict.value === null ? (
              `The change was in another field. ${label} is as you saw it. Save again to change it.`
            ) : (
              <>
                <div>{label} is now:</div>
                <div className="max-h-40 overflow-y-auto font-semibold wrap-anywhere whitespace-pre-wrap">
                  {conflict.value}
                </div>
                <div>Save again to replace it, or cancel to keep it.</div>
              </>
            )
          }
        />
      )}
      <div className="flex gap-2">
        <Button type="primary" htmlType="submit" loading={isSaving}>
          Save
        </Button>
        <Button onClick={close} disabled={isSaving}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
