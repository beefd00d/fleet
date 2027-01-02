import { StepFailure, type Step } from './jobContext';

/** For a step that no job reaches yet. */
export const isNotBuilt: Step = () => Promise.reject(new StepFailure('Fleet cannot do this step yet'));
