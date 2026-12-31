import { z } from 'zod';
import { StepFailure, type JobContext } from '../jobContext';
import { waitUntilSettled } from '../lockdown/closePublicSsh';
import { readFromMachine, type WayIn } from '../setUpMachine/login';

const program = '/usr/local/sbin/fleet-remove-access';
export const confirmAccessCommand = `sudo -n ${program} confirm`;
const withoutSudo = 9;
/** A machine without the program has nothing armed. */
const statusCommand =
  `sudo -n true || exit ${withoutSudo}; if [ -x ${program} ]; then sudo -n ${program} status; ` +
  `else echo '{"armed":false,"seconds_left":null,"last_undone":null}'; fi`;

/** What `status` and `confirm` of the program print, on the last line, because some providers print a greeting. */
const statusSchema = z.object({
  armed: z.boolean(),
  seconds_left: z.number().nullable(),
  last_undone: z.string().nullable(),
  last_problem: z.string().nullish(),
  undo_problem: z.string().nullish(),
});
const confirmedSchema = z.object({ notes: z.array(z.string()) });

function readLastLine<Schema extends z.ZodType>(output: string, schema: Schema): z.infer<Schema> | undefined {
  try {
    return schema.safeParse(JSON.parse(output.trim().split('\n').at(-1) ?? '')).data;
  } catch {
    return undefined;
  }
}

/** The undo of `remove_access`, because `fleet-rollback` covers neither users nor keys. */
export async function readAccessUndo(context: JobContext, wayIn: WayIn) {
  const { output, problems } = await readFromMachine(context, wayIn, statusCommand);
  const status = readLastLine(output, statusSchema);
  if (!status) throw new StepFailure(`The machine does not say whether an undo is armed. ${problems}`);
  return {
    isArmed: status.armed,
    secondsLeft: status.seconds_left,
    lastUndoAt: status.last_undone,
    undoProblem: (status.armed ? status.undo_problem : status.last_problem) ?? null,
  };
}

export const readConfirmationNotes = (output: string) => readLastLine(output, confirmedSchema)?.notes ?? [];

/** One that waits belongs to a change that was cut off, and has to run first. */
export async function waitForEarlierAccessUndo(context: JobContext, wayIn: WayIn) {
  const state = await readAccessUndo(context, wayIn);
  if (!state.isArmed) return;
  context.log(
    'An earlier change to who gets in was never confirmed. The machine undoes it by itself, and Fleet waits for that',
  );
  const settled = await waitUntilSettled(context, wayIn, readAccessUndo);
  if (!settled || settled.isArmed) {
    throw new StepFailure(
      settled?.undoProblem
        ? `An earlier change to who gets in is still waiting for its undo, which does not work yet and is tried again by itself: ${settled.undoProblem}`
        : 'An earlier change to who gets in is still waiting for its undo. "sudo journalctl -u fleet-access-undo" on the machine shows why',
    );
  }
}
