import { centralTag, tailscaleSshRule } from '../../shared';
import { Command } from '../common/Command';

const policyPage = 'https://login.tailscale.com/admin/acls/file';

/** The rule for the first login with Tailscale SSH. Fleet never changes the policy, so the owner adds it. */
export function TailscaleRule() {
  return (
    <section aria-label="Rule for Tailscale SSH">
      <p className="mt-0 mb-2">
        For a machine that joins with the command from its console, Fleet logs in the first time through Tailscale SSH.
        Add this to <code>ssh</code> in{' '}
        <a href={policyPage} target="_blank" rel="noreferrer">
          your Tailscale policy
        </a>
        , unless a rule there already allows it. Fleet cannot do that for you:
      </p>
      <Command where="In the policy file" text={tailscaleSshRule} />
      <p className="m-0">
        Keep <code>accept</code>. With <code>check</code>, Tailscale waits for you to approve each login in a browser.
        The central machine needs the tag <code>{centralTag}</code>.
      </p>
    </section>
  );
}
