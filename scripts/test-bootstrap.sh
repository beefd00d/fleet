#!/usr/bin/env bash
# Runs the roles that work without a tailnet on one system, in a container with systemd, and checks that a second run
# changes nothing. The container is privileged, so run this on a disposable machine. The other roles need a real
# machine: see docs/testing.md.
#   scripts/test-bootstrap.sh debian:13
set -euo pipefail

system=$1
roles=base,automatic_updates,user,sshd,audit
repository=$(cd "$(dirname "$0")/.." && pwd)
# The system can be given with a digest.
name=${system%@*}
image=fleet-test-bootstrap:${name//:/-}
container=fleet-test-bootstrap-$$
trap 'docker rm --force "$container" > /dev/null 2>&1 || true' EXIT

# What a rented machine has and a container image leaves out.
docker build --quiet --tag "$image" - > /dev/null << DOCKERFILE
FROM $system
RUN apt-get update && apt-get install --yes --no-install-recommends systemd systemd-sysv dbus openssh-server sudo python3 python3-venv git iproute2 ca-certificates
# Time sync refuses to start in a container.
RUN mkdir /etc/systemd/system/systemd-timesyncd.service.d && printf '[Unit]\\nConditionVirtualization=\\n' > /etc/systemd/system/systemd-timesyncd.service.d/container.conf
CMD ["/sbin/init"]
DOCKERFILE

docker run --detach --name "$container" --privileged --cgroupns private --tmpfs /run --tmpfs /tmp \
  --volume "$repository/bootstrap:/source:ro" "$image" > /dev/null

docker exec --interactive "$container" bash -s "$roles" << 'SCRIPT'
set -euo pipefail
roles=$1
until [ -S /run/systemd/private ]; do sleep 0.2; done
systemctl is-system-running --wait > /dev/null || true
# Installed but stopped, as on a machine that is only reached through Tailscale SSH. The role has to start it.
if [ -e /usr/lib/systemd/system/ssh.socket ]; then systemctl disable --now ssh.socket; fi
systemctl disable --now ssh.service
rm -rf /run/sshd
# Docker mounts these over the image's own, and the roles replace them.
for file in /etc/hostname /etc/hosts; do
  content=$(cat "$file")
  umount "$file"
  printf '%s\n' "$content" > "$file"
done
cp -r /source /root/bootstrap
cd /root/bootstrap
python3 -m venv /root/venv
/root/venv/bin/pip install --quiet --require-hashes --only-binary=:all: --requirement requirements.txt
/root/venv/bin/ansible-galaxy collection install --no-deps --requirements-file requirements.yml --collections-path /root/collections > /dev/null
ssh-keygen -q -t ed25519 -N '' -f /root/key
cat > /root/hosts.yml << INVENTORY
all:
  hosts:
    localhost:
      ansible_connection: local
      ansible_python_interpreter: /usr/bin/python3
      fleet_name: atlas
      fleet_base_domain: example.dev
      fleet_admin_user: alex
      fleet_admin_ssh_keys: ["$(cat /root/key.pub)"]
INVENTORY
export ANSIBLE_COLLECTIONS_PATH=/root/collections PYTHONWARNINGS=ignore
run_roles() { /root/venv/bin/ansible-playbook -i /root/hosts.yml machine.yml --tags "$roles"; }
# The first run can ask for a restart and end early, which a container does not need.
run_roles
rm -f /var/lib/fleet/bootstrap/restart-requested
run_roles
run_roles | tee /root/last-run
grep -q 'changed=0 .*failed=0' /root/last-run
fleet-audit --section ssh > /dev/null
SCRIPT
echo "$name: finished, and a repeated run changed nothing"
