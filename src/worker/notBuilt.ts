import { StepFailure, type Step } from './jobContext';

/** For a step that no job reaches yet. In a setup, `findStepSkip` has the reason that the owner sees. */
export const isNotBuilt: Step = () => Promise.reject(new StepFailure('Fleet cannot do this step yet'));
