import type { SignedInUser } from './identifyRequest';

/** Who makes a change, for the event about it. The middleware refuses a request without a user before it gets here. */
export function actorOf(context: { user: SignedInUser } | undefined): string {
  if (!context) throw new Error('A change reached its function without a sign-in');
  return context.user.login;
}
