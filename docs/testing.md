# Fleet: Testing

| | |
|---|---|
| Version | 0.3.0 |
| Created | 2026-12-29 05:55 CST |
| Last modified | 2026-12-29 08:01 CST |

## Checking bootstrap/ without a server

In `bootstrap/`, with a virtual environment in `.venv` (ignored by Git) that has `requirements.txt` and
`ansible-lint`, and the collections from `requirements.yml` installed with `--no-deps`:

```
ansible-lint --offline --profile production central.yml machine.yml roles/<role>
shellcheck -x -P .. install.sh remote/*.sh
```

### fleet-audit

```
python3 -m unittest discover bootstrap/roles/audit/tests
```

Needs only Python. `samples/` holds output recorded on each supported system, with example addresses. When a system is
added or its output changes, record it again with the commands that `fleet-audit` runs, and replace every real address.
Example addresses count as `reserved`, never `public`, so scopes are tested separately.

## Real servers

Tailscale, the firewall and lockdown are tested on disposable virtual machines, never with mocks alone.
A test must only ever connect to machines it created itself, and must check that before every connection.

### The installer on a new VM, with nobody present

```
./bootstrap/install.sh --machine-only --yes --name atlas --location nyc --admin-user alex --domain example.dev \
  --admin-key-file test.pub --ssh-identity test --ssh-option StrictHostKeyChecking=accept-new root@192.0.2.10
```

Set `XDG_STATE_HOME` to a temporary folder, so tests do not leave entries in `~/.local/state/fleet`. After a
rebuild, delete that folder, because the VM has a new host key.

Test on Debian 13, Ubuntu 24.04 and Ubuntu 26.04. They differ in how SSH starts, in time sync and in sudo.

- **Second run:** the same command must ask nothing and report `changed=0`.
- **Dropped connection:** kill the local `ssh` processes during "Upgrade all packages", and separately
  `install.sh` itself. The same command attaches again.
- **Failure:** put a wrong `fleet_timezone` in `/etc/fleet/bootstrap.yml`, run, correct it, run again.
- **Preview:** `ansible-playbook -i hosts.yml machine.yml --check --diff` must reach the end, both on a new machine
  and on a finished one.
- **bash 3.2:** run `install.sh` with the bash from the `bash:3.2` image, which is what macOS has.
- **Questions:** wrap the command in `script -qec "..." transcript` and pipe the answers in, because the console
  password is only shown on a terminal.

Do refused-login checks last. `fail2ban` bans the tester for 30 minutes on both ports. A rebuild also ends that.

### fleet-audit on a VM

The unit tests did not find that UFW was reported as active after `ufw disable`, so repeat these on a real machine:

- Save the output, change one thing, and compare: `ufw disable`, a user in `sudo`, a key, a settings file for SSH that
  sorts before `00-fleet.conf`, a program on the public address, a container on `0.0.0.0`, a `nat` redirect, a folder in place of
  `authorized_keys`, Docker stopped.
- Put a different made-up word in each place that can hold a secret, such as a container's environment, a unit's command
  line, a sudo rule, a key option and a private key pasted into `authorized_keys`. Then search the output for them.
- `strace -f -e trace=%file,%network fleet-audit` must open nothing but `/dev/null` for writing, and connect only to
  local sockets.
- On a machine set up with `central.yml`, replace the script with one that prints half a line and fails. After
  `systemctl start fleet-audit`, `latest.json` must be unchanged.
