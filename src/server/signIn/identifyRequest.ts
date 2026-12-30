import type { WebSettings } from '../settings';

const loginHeader = 'tailscale-user-login';

/** Answered without a sign-in. The page says only whether Fleet works, for the container and the updater. */
const pathsWithoutSignIn: readonly string[] = ['/healthz'];
// With any other method the path has no handler, and the page would be rendered instead.
const methodsWithoutSignIn: readonly string[] = ['GET', 'HEAD'];

export const needsSignIn = (method: string, pathname: string): boolean =>
  !(pathsWithoutSignIn.includes(pathname) && methodsWithoutSignIn.includes(method));

export interface SignedInUser {
  login: string;
}

export type RefusalReason = 'untrusted_proxy' | 'no_identity' | 'login_not_allowed';

export type Identification = { user: SignedInUser } | { refused: RefusalReason };

/**
 * Decides who sent a request. The login header proves something only when Tailscale Serve set it, and Serve always
 * connects from this machine. So the address of the connection comes first. See `docs/security.md`.
 */
export function identifyRequest(
  { headers, peerAddress }: { headers: Headers; peerAddress: string | undefined },
  settings: Pick<WebSettings, 'FLEET_OWNER_LOGINS' | 'FLEET_DEVELOPMENT_LOGIN'>,
  trustedProxies: ReadonlySet<string>,
): Identification {
  if (!peerAddress || !trustedProxies.has(peerAddress)) {
    return { refused: 'untrusted_proxy' };
  }
  // A header that was sent twice arrives as one value with a comma, which matches no login.
  const login = (headers.get(loginHeader) ?? settings.FLEET_DEVELOPMENT_LOGIN)?.trim().toLowerCase();
  if (!login) {
    return { refused: 'no_identity' };
  }
  if (!settings.FLEET_OWNER_LOGINS.includes(login)) {
    return { refused: 'login_not_allowed' };
  }
  return { user: { login } };
}

const refusals: Record<RefusalReason, { status: number; explanation: string }> = {
  untrusted_proxy: { status: 401, explanation: 'Open Fleet through its Tailscale address.' },
  no_identity: { status: 401, explanation: 'Tailscale did not say who you are. Devices with a tag cannot sign in.' },
  login_not_allowed: { status: 403, explanation: 'This Tailscale account may not use Fleet.' },
};

export function refusalResponse(reason: RefusalReason): Response {
  const { status, explanation } = refusals[reason];
  return new Response(explanation, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
