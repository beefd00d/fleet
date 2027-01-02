import type { Judge } from '../observation';

/** For a check that nothing looks at yet. It applies to no machine, so no page shows it. */
export const isNotJudged: Judge = () => null;
