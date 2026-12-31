import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { TLSSocket } from 'node:tls';

const answerMilliseconds = 10_000;
const webPorts = { https: 443, http: 80 } as const;

export interface SiteAnswer {
  protocol: 'https' | 'http';
  status: number;
  /** Why browsers would warn about the certificate, or null. Also null without HTTPS. */
  certificateProblem: string | null;
}

/**
 * Asks one address for a site by its name, whatever DNS says, like `curl --resolve`. HTTPS counts, and plain HTTP when that does
 * not work. Both at once, because a site that says nothing takes the whole time. Follows no redirect. Null when neither answers. Sends nothing but the name.
 */
export async function askSite(
  name: string,
  address: string,
  signal: AbortSignal,
  ports: { https: number; http: number } = webPorts,
): Promise<SiteAnswer | null> {
  const unneeded = new AbortController();
  const plain = ask('http', {
    name,
    address,
    port: ports.http,
    signal: AbortSignal.any([signal, unneeded.signal]),
  });
  // It is only waited for without an answer over HTTPS.
  plain.catch(() => undefined);
  const secure = await ask('https', { name, address, port: ports.https, signal });
  if (!secure) return plain;
  unneeded.abort();
  return secure;
}

function ask(
  protocol: SiteAnswer['protocol'],
  { name, address, port, signal }: { name: string; address: string; port: number; signal: AbortSignal },
): Promise<SiteAnswer | null> {
  signal.throwIfAborted();
  const options = {
    host: address,
    port,
    path: '/',
    headers: { Host: name, 'User-Agent': 'Fleet' },
    agent: false,
    signal: AbortSignal.any([signal, AbortSignal.timeout(answerMilliseconds)]),
  };
  return new Promise((resolve, reject) => {
    const request =
      protocol === 'https'
        ? // A wrong certificate is reported and is no reason to stop, because nothing secret is sent.
          requestHttps({ ...options, servername: name, rejectUnauthorized: false })
        : requestHttp(options);
    request.once('response', (response) => {
      const { socket } = response;
      const problem = socket instanceof TLSSocket ? socket.authorizationError : null;
      resolve({ protocol, status: response.statusCode ?? 0, certificateProblem: describeProblem(problem) });
      // Only the status counts, and a page can be large.
      response.destroy();
    });
    request.on('error', () => {
      if (signal.aborted) reject(signal.reason as Error);
      else resolve(null);
    });
    request.end();
  });
}

/** Node says why as a code, or as an error that has one. */
function describeProblem(problem: Error | string | null | undefined): string | null {
  if (!problem) return null;
  if (typeof problem === 'string') return problem;
  return 'code' in problem && typeof problem.code === 'string' ? problem.code : problem.message;
}
