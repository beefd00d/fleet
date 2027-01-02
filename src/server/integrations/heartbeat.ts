import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { describeConnectionProblem } from '../notifications/sendMessage';

const answerLimitMilliseconds = 10_000;
const longestAnswer = 200;
const firstSuccess = 200;
const firstRedirect = 300;
/** healthchecks.io answers with 200 also when it knows no such check, and says so only in the text. */
const ignoredAnswers: readonly { text: string; problem: string }[] = [
  { text: '(not found)', problem: 'The external service does not recognize this check. Copy its ping URL again' },
  {
    text: '(rate limited)',
    problem: 'The external service received too many signals for this check and ignored this one',
  },
];

/** Tells the outside service that Fleet works. Returns what went wrong, without the address in it, or null. Never throws. */
export function sendSignal(address: string, signal?: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const url = new URL(address);
    const limit = AbortSignal.timeout(answerLimitMilliseconds);
    const request = (url.protocol === 'https:' ? requestHttps : requestHttp)(url, {
      agent: false,
      headers: { 'User-Agent': 'Fleet' },
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    const end = (problem: string | null) => {
      resolve(problem);
      request.destroy();
    };
    request.once('response', (response) => {
      const status = response.statusCode ?? 0;
      if (status < firstSuccess || status >= firstRedirect) {
        end(`The external service responded with HTTP ${status}`);
        return;
      }
      let text = '';
      const finish = () => end(ignoredAnswers.find((answer) => text.includes(answer.text))?.problem ?? null);
      response.setEncoding('utf8');
      response.on('data', (part: string) => {
        text = (text + part).slice(0, longestAnswer);
        if (text.length === longestAnswer) finish();
      });
      response.once('end', finish);
      // The signal has arrived, whatever happens to the rest of the answer.
      response.once('error', finish);
    });
    request.on('error', (error: NodeJS.ErrnoException) =>
      end(limit.aborted ? 'The external service did not respond in time' : describeConnectionProblem(error)),
    );
    request.end();
  });
}
