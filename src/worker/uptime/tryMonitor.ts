import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
import { addressFamilyLabels } from '../../shared';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { checkFromAll, logFault, notRegistered } from './checkMonitors';
import { openPlaces } from './openPlaces';

/** Checks once what the owner has entered and not saved. Changes nothing but the job itself. */
const tryOnce: Step = async ({ database, job, log, settings, signal }) => {
  const { monitorTry } = jobParametersSchema.parse(job.parameters);
  if (!monitorTry) throw new StepFailure('This job does not say what to check');
  if (settings.NODE_ENV !== 'production')
    throw new StepFailure('Fleet asks nothing outside while it runs for development');
  const { check } = monitorTry;
  const places = openPlaces(database, new Set(check.placeIds), settings);
  if (!places) throw new StepFailure(notRegistered);
  const results = await checkFromAll(places, [places.central.machineId, ...check.placeIds], check, {
    signal,
    onFault: logFault,
  }).finally(places.close);
  results.forEach(({ placeName, family, ok, statusCode, error }) =>
    log(`${placeName}, ${addressFamilyLabels[family]}: ${ok ? `works${statusCode ? ` (${statusCode})` : ''}` : error}`),
  );
  database.transaction((transaction) => saveJobParameters(transaction, job.id, { monitorTry: { check, results } }), {
    behavior: 'immediate',
  });
  return succeeded;
};

export const tryMonitor = { steps: { try_monitor: tryOnce } };
