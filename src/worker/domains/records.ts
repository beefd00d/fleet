import { applyChanges } from '../../server/dns/applyChanges';
import { RecordsChanged } from '../../server/dns/changeRecords';
import { oneAtATime } from '../../server/dns/oneAtATime';
import { readDomains } from '../../server/dns/readDomains';
import { DnsProviderError } from '../../server/integrations/dnsProvider';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { skipped, StepFailure, succeeded, type Step } from '../jobContext';

export const readAllDomains: Step = async ({ database, settings, log, signal }) => {
  const result = await oneAtATime(() => readDomains(database, settings, signal));
  if (result.status === 'skipped') return skipped(result.note);
  if (result.status === 'failed') throw new StepFailure(result.problem);
  if (result.lines.length === 0) log('Fleet does not manage any domains yet');
  result.lines.forEach(log);
  return succeeded;
};

export const changeRecords: Step = async ({ database, settings, job, log, signal }) => {
  const { save } = jobParametersSchema.parse(job.parameters);
  if (!save) throw new StepFailure('This job does not say what to change');
  const note = await oneAtATime(async () => {
    try {
      return await applyChanges(database, settings, save, { say: log, signal });
    } catch (error) {
      if (error instanceof DnsProviderError) throw new StepFailure(error.message);
      if (!(error instanceof RecordsChanged)) throw error;
      // So that the page Domains shows at once what is there now.
      await readDomains(database, settings, signal);
      throw new StepFailure(error.message);
    }
  });
  return note === null ? succeeded : skipped(note);
};
