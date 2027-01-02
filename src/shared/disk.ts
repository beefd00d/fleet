/** What the owner reads when a change could not be saved. The browser recognizes it by this exact text. */
export const diskFullProblem =
  'The disk of the Fleet host is full, so nothing was saved. Free up some space there, then try again.';

/** What a job says. Its earlier steps are saved, and may have changed the machine. */
export const jobDiskFullProblem =
  'The disk of the Fleet host is full. Free up some space there, then run this job again.';

export type DiskState = 'enough' | 'nearly_full' | 'full';
