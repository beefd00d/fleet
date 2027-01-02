import { z } from 'zod';
import { readProxmoxToken, saveProxmoxToken } from '../../server/integrations/proxmoxAccess';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { openWayIn, runAsRoot } from '../setUpMachine/login';

const programMilliseconds = 3 * 60_000;
const endOfProgram = 'END_OF_PROGRAM';
const savedSecretMark = '@SAVED_SECRET@';

/**
 * Makes the account and the token with Proxmox's own `pveum`, and changes only what is different. The privileges are the
 * ones that Pulse asks for: see "Proxmox" in `docs/integrations.md`. Proxmox shows the secret of a token only once, so a
 * token whose secret is not saved is replaced.
 */
const program = `
import json, os, ssl, subprocess, urllib.error, urllib.request

USER, ROLE = "fleet@pve", "FleetMonitor"
# Nodes of a cluster share the account, and each has its own secret in Fleet.
TOKEN = "fleet-" + os.path.basename(os.readlink("/etc/pve/local"))
TOKEN_ID = USER + "!" + TOKEN
COMMENT = "Read-only account of Fleet"
PRIVILEGES = {"Sys.Audit", "VM.GuestAgent.Audit", "Datastore.Audit"}
SAVED_SECRET = "${savedSecretMark}"
changes = []


def finish(**result):
    print(json.dumps(result))
    raise SystemExit


def pveum(*arguments):
    result = subprocess.run(["pveum", *arguments], capture_output=True, text=True)
    if result.returncode:
        finish(problem=" ".join(arguments[:2]) + ": " + " ".join(result.stderr.split()))
    return result.stdout


def read(*arguments):
    return json.loads(pveum(*arguments, "--output-format", "json"))


def ask(path, secret):
    request = urllib.request.Request("https://127.0.0.1:8006/api2/json" + path)
    request.add_header("Authorization", "PVEAPIToken=" + TOKEN_ID + "=" + secret)
    # The node itself, whose certificate nobody else has signed.
    https = urllib.request.HTTPSHandler(context=ssl._create_unverified_context())
    with urllib.request.build_opener(urllib.request.ProxyHandler({}), https).open(request, timeout=30) as answer:
        return json.load(answer)["data"]


def works(secret):
    try:
        ask("/version", secret)
    except urllib.error.HTTPError as error:
        if error.code == 401:
            return False
        raise
    return True


user = next((entry for entry in read("user", "list") if entry["userid"] == USER), None)
if user is None:
    pveum("user", "add", USER, "--comment", COMMENT)
    changes.append("Created the account " + USER)
elif user.get("comment") != COMMENT:
    finish(problem="the account " + USER + " exists and was not made by Fleet")

role = next((entry for entry in read("role", "list") if entry["roleid"] == ROLE), None)
if role is None:
    pveum("role", "add", ROLE, "--privs", ",".join(sorted(PRIVILEGES)))
    changes.append("Created the role " + ROLE)
elif set(filter(None, role.get("privs", "").split(","))) != PRIVILEGES:
    pveum("role", "modify", ROLE, "--privs", ",".join(sorted(PRIVILEGES)))
    changes.append("Corrected the role " + ROLE)

has_token = any(entry["tokenid"] == TOKEN for entry in read("user", "token", "list", USER))
secret = None
if not has_token or not SAVED_SECRET or not works(SAVED_SECRET):
    if has_token:
        pveum("user", "token", "remove", USER, TOKEN)
    secret = read("user", "token", "add", USER, TOKEN, "--privsep", "1", "--comment", COMMENT)["value"]
    changes.append("Created the token " + TOKEN_ID)

granted = {(entry["ugid"], entry["roleid"]) for entry in read("acl", "list") if entry["path"] == "/"}
for option, owner in (("--users", USER), ("--tokens", TOKEN_ID)):
    for name in ("PVEAuditor", ROLE):
        if (owner, name) not in granted:
            pveum("acl", "modify", "/", option, owner, "--roles", name)
            changes.append("Gave " + owner + " the role " + name)

permissions = ask("/access/permissions", secret or SAVED_SECRET)
privileges = sorted({name for entries in permissions.values() for name in entries})
nodes = [entry["node"] for entry in ask("/nodes", secret or SAVED_SECRET)]
finish(token_id=TOKEN_ID, secret=secret, changes=changes, privileges=privileges, nodes=nodes)
`;

const answerSchema = z.union([
  z.object({ problem: z.string() }),
  z.object({
    token_id: z.string(),
    secret: z.uuid().nullable(),
    changes: z.array(z.string()),
    privileges: z.array(z.string()),
    nodes: z.array(z.string()),
  }),
]);

/** Makes the account with which Fleet, and Pulse, reads this node. Its secret is shown nowhere. */
export const createApiToken: Step = async (context) => {
  const { settings, job, log, protectSecret } = context;
  const machineId = job.machineId ?? '';
  const saved = readProxmoxToken(settings, machineId);
  if (saved) protectSecret(saved.secret);
  const { output, problems } = await runAsRoot(context, openWayIn(context), {
    // The one value in it is a UUID, which the schema has checked. It goes through the connection, never into arguments.
    script: `python3 -IB - <<'${endOfProgram}'\n${program.replace(savedSecretMark, saved?.secret ?? '')}\n${endOfProgram}\n`,
    timeoutMilliseconds: programMilliseconds,
  });
  const answer = readAnswer(output);
  if (!answer) {
    throw new StepFailure(
      `The node did not report whether the account was created. ${problems.split('\n').at(-1) ?? ''}`,
    );
  }
  if ('problem' in answer) throw new StepFailure(`The monitoring account could not be created: ${answer.problem}`);
  const { token_id: tokenId, secret, changes, privileges, nodes } = answer;
  if (secret) {
    protectSecret(secret);
    saveProxmoxToken(settings, machineId, { tokenId, secret });
  }
  changes.forEach(log);
  if (changes.length === 0) log('The account and its token were already correct');
  const tooMuch = privileges.filter((name) => !name.endsWith('.Audit'));
  if (tooMuch.length > 0) {
    throw new StepFailure(
      `${tokenId} has more than read-only permissions: ${tooMuch.join(', ')}. Remove its other permissions in the panel, under Datacenter > Permissions`,
    );
  }
  log(`${tokenId} can read ${nodes.join(', ')} and change nothing. Its privileges: ${privileges.join(', ')}`);
  return succeeded;
};

function readAnswer(output: string) {
  try {
    // The last line, because some providers print a greeting.
    return answerSchema.safeParse(JSON.parse(output.trim().split('\n').at(-1) ?? '')).data;
  } catch {
    return undefined;
  }
}
