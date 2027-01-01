# shellcheck shell=bash
# A small machine for test_fleet_rollback.py, inside a mount namespace: /etc and /var/lib are one file system of 64 MB that
# a test can fill, and the programs that change a real firewall or SSH server are replaced by ones that keep their state in
# /run/fake. The undo tool itself is the real one.
set -u
export PATH=/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin

disk=$(mktemp -d /tmp/fleet-disk.XXXXXX)
mount -t tmpfs -o size=64m,mode=755 fleet-test "$disk"
mkdir "$disk/etc" "$disk/lib"
# On Debian and Ubuntu, awk and other programs are links into this folder.
[ ! -d /etc/alternatives ] || cp -dR /etc/alternatives "$disk/etc/"
cp "$TOOL" "$RESTORE" "$disk/"
rmdir_later() { umount -l "$disk" && rmdir "$disk"; }
trap rmdir_later EXIT
mount --bind "$disk/etc" /etc
mount --bind "$disk/lib" /var/lib
mount -t tmpfs -o size=64m fleet-test /run
mount -t tmpfs -o size=16m fleet-test /usr/local/sbin
mkdir -p /run/lock /run/systemd/system /run/fake/iptables /run/fake/units
cp "$disk/fleet-rollback" "$disk/fleet-restore-ssh" /usr/local/sbin/
sed -i 's|/usr/sbin/sshd|/usr/local/sbin/sshd|' /usr/local/sbin/fleet-rollback

cat > /usr/local/sbin/systemctl <<'FAKE'
#!/bin/bash
units=/run/fake/units wants=/etc/systemd/system/timers.target.wants
[ "$1" = cat ] || echo "systemctl $*" >> /run/fake/log
[ ! -e /run/fake/hung-systemctl ] || sleep 1000
[ "$1" != stop ] || [ ! -e "/run/fake/unstoppable-$2" ] || exit 1
[[ " $* " != *" --quiet "* ]] || exec > /dev/null
command=$1 now=false names=()
shift
for word; do case $word in --now) now=true ;; -*) ;; *) names+=("$word") ;; esac; done
for name in "${names[@]}"; do
  [ ! -e "/run/fake/broken-$name" ] || [[ $command != start && $command != restart ]] || exit 1
  [ ! -e /run/fake/silent-systemd ] || [[ $command != is-enabled ]] || exit 1
  case $command in
    is-enabled) enabled=$(cat "$units/$name.enabled" 2>/dev/null || echo disabled); echo "$enabled"; [ "$enabled" = enabled ] ;;
    is-active) active=$(cat "$units/$name.active" 2>/dev/null || echo inactive); echo "$active"; [ "$active" = active ] ;;
    enable) if [[ $name = *.timer ]]; then mkdir -p "$wants" && ln -sf "../$name" "$wants/$name" || exit 1; fi
      echo enabled > "$units/$name.enabled"; [ $now = false ] || echo active > "$units/$name.active" ;;
    disable) rm -f "$wants/$name"; echo disabled > "$units/$name.enabled"; [ $now = false ] || echo inactive > "$units/$name.active" ;;
    mask) echo masked > "$units/$name.enabled" ;;
    unmask) [ "$(cat "$units/$name.enabled")" != masked ] || echo disabled > "$units/$name.enabled" ;;
    start | restart) [ "$name" != ssh.service ] || sshd -t || { echo inactive > "$units/$name.active"; exit 1; }
      echo active > "$units/$name.active" ;;
    stop) echo inactive > "$units/$name.active" ;;
    cat | show) ;;
  esac || exit
done
FAKE

# SSH listens on the ports of its settings while a unit of it runs.
cat > /usr/local/sbin/ss <<'FAKE'
#!/bin/bash
grep -qx active /run/fake/units/ssh.service.active /run/fake/units/ssh.socket.active || exit 0
sshd -T | sed -n 's/^Port \(.*\)/LISTEN 0 128 0.0.0.0:\1 0.0.0.0:*/p'
FAKE

cat > /usr/local/sbin/sshd <<'FAKE'
#!/bin/bash
files=(/etc/ssh/sshd_config)
[ -e "${files[0]}" ] || exit 1
if grep -q '^Include .*conf$' "${files[0]}"; then for file in /etc/ssh/sshd_config.d/*.conf; do [ ! -e "$file" ] || files+=("$file"); done; fi
! grep -q broken "${files[@]}" || exit 255
# The line that reads the folder is at the top, and the first value of a setting counts.
[ "$1" = -t ] || cat "${files[@]:1}" "${files[0]}"
[ "$1" = -t ] || grep -q ^Port "${files[@]}" || echo Port 22
[ "$1" = -t ] || printf 'PermitRootLogin without-password\nPasswordAuthentication yes\nKbdInteractiveAuthentication yes\nUsePAM no\n'
FAKE

cat > /usr/local/sbin/iptables <<'FAKE'
#!/bin/bash
echo "${0##*/} $*" >> /run/fake/log
table=filter
[ "$1" != -w ] || shift 2
# The older variant gives up when another program has its lock, and then does nothing.
[ ! -e /run/fake/locked-iptables ] || [ -n "${XTABLES_LOCKFILE:-}" ] || exit 4
if [ "$1" = -t ]; then table=$2; shift 2; fi
action=$1 chain=${2:-} rules=/run/fake/iptables/${0##*/}-$table-${2:-}
shift; [ $# -eq 0 ] || shift
case $action in
  -I) echo "-A ${rules##*-} $*" | cat - "$rules" 2>/dev/null > "$rules.new"; mv "$rules.new" "$rules" ;;
  -A) echo "-A $chain $*" >> "$rules" ;;
  -N) : > "$rules" ;;
  -F) [ -e "$rules" ] && : > "$rules" ;;
  -X) rm "$rules" ;;
  -C) grep -qxFe "-A ${rules##*-} $*" "$rules" 2>/dev/null ;;
  -D) number=$(grep -nxFe "-A ${rules##*-} $*" "$rules" 2>/dev/null | head -n 1 | cut -d: -f1)
    [ -n "$number" ] && sed -i "${number}d" "$rules" ;;
  -S) if [ -n "$chain" ]; then cat "$rules" 2>/dev/null || [[ $chain == INPUT || $chain == PREROUTING ]]; exit; fi
    if [ "$table" != filter ]; then printf -- '-P PREROUTING ACCEPT\n-P INPUT ACCEPT\n'; cat "${rules}PREROUTING" 2>/dev/null; exit 0; fi
    if [ -e /run/fake/loaded ]; then echo "-P INPUT DROP"; else echo "-P INPUT ACCEPT"; fi
    printf -- '-P FORWARD DROP\n-P OUTPUT ACCEPT\n'
    cat "${rules}INPUT" 2>/dev/null
    [ ! -e /run/fake/flushed ] || exit 0
    family=ufw; [ "${0##*/}" = iptables ] || family=ufw6
    echo "-A INPUT -j $family-before-input"
    cat /run/fake/loaded-before /run/fake/loaded 2>/dev/null | sed "s/ufw-/$family-/g" ;;
  *) exit 1 ;;
esac
FAKE
cp /usr/local/sbin/iptables /usr/local/sbin/ip6tables

# What the kernel holds is what the files said when they were loaded.
cat > /usr/local/sbin/ufw-init <<'FAKE'
#!/bin/bash
echo "ufw-init $*" >> /run/fake/log
[ ! -e /run/fake/hung-ufw ] || exec sleep 1000
[ ! -e /run/fake/broken-ufw ] || exit 1
[ -e /run/fake/keep-direct-rules ] || rm -f /run/fake/iptables/*-filter-INPUT
rm -f /run/fake/loaded /run/fake/loaded-before /run/fake/flushed
# Somebody writes into a file while UFW loads it.
[ "$1" != start ] || [ ! -e /run/fake/on-load ] || { . /run/fake/on-load; rm /run/fake/on-load; }
[ "$1" != start ] || ! grep -qx ENABLED=yes /etc/ufw/ufw.conf || { cp /etc/ufw/user.rules /run/fake/loaded; { cat /etc/ufw/before.rules; echo "-A ufw-before-input -j ufw-user-input"; } > /run/fake/loaded-before; }
FAKE

# What the undo asks about SSH. The real one is tested with its role.
cat > /usr/local/sbin/fleet-audit <<'FAKE'
import pathlib, sys
answer = pathlib.Path("/run/fake", sys.argv[1].lstrip("-"))
print(answer.read_text().strip() if answer.exists() else "closed")
FAKE

# shellcheck disable=SC2016 # The name of the fake itself.
printf '#!/bin/sh\necho "rules of $0"\n' | tee /usr/local/sbin/ip6tables-save > /usr/local/sbin/iptables-save
printf '#!/bin/sh\ncat >> /run/fake/loaded-again\n' | tee /usr/local/sbin/ip6tables-restore > /usr/local/sbin/iptables-restore

cat > /usr/local/sbin/sync <<'FAKE'
#!/bin/bash
echo "sync $*" >> /run/fake/log
# A server that is gone: only a sync of everything waits for it.
[ ! -e /run/fake/dead-mount ] || [ $# -gt 0 ] || exec sleep 1000
[ ! -e /run/fake/hung-disk ] || exec sleep 1000
exec /usr/bin/sync "$@"
FAKE

# Like the real one it empties the file first, so on a full disk the rules are lost.
cat > /usr/local/sbin/ufw <<'FAKE'
#!/bin/bash
echo "ufw $*" >> /run/fake/log
[ ! -e /run/fake/hung-ufw ] || exec sleep 1000
rule="-A ufw-user-input -p tcp -m tcp --dport ${2%/tcp} -j ACCEPT"
case $1 in
  allow) ! grep -qxFe "$rule" /etc/ufw/user.rules || exit 0; { cat /etc/ufw/user.rules; echo "$rule"; } ;;
  prepend) rule="-A ufw-user-input -p tcp -m tcp --dport ${3%/tcp} -j ACCEPT"; { echo "$rule"; cat /etc/ufw/user.rules; } ;;
  delete) grep -vxFe "-A ufw-user-input -p tcp -m tcp --dport ${3%/tcp} -j ACCEPT" /etc/ufw/user.rules ;;
esac > /run/fake/rules
for file in user user6; do sed "s/ufw6*-/$([ $file = user ] && echo ufw || echo ufw6)-/" /run/fake/rules > /etc/ufw/$file.rules || exit 1; done
cp /etc/ufw/user.rules /run/fake/loaded
FAKE
cat > /usr/local/sbin/ip <<'FAKE'
#!/bin/bash
case "$*" in
  *"-4 route"*) [ -e /run/fake/only-ipv6 ] || echo "default via 192.0.2.1 dev eth0" ;;
  *route*) echo "default via 192.0.2.1 dev eth0" ;;
  *addr*) echo "2: eth0 inet 192.0.2.5/24 scope global eth0" ;;
esac
FAKE

# The two clocks of the machine and the name of its start, in files of their own.
cat > /usr/local/sbin/date <<'FAKE'
#!/bin/bash
if [ "$*" = +%s ]; then cat /run/fake/wall; else exec /usr/bin/date "$@"; fi
FAKE
echo 1000000 > /run/fake/wall
echo '5000.21 9000.00' > /run/fake/uptime
echo first-start > /run/fake/boot
mount --bind /run/fake/uptime /proc/uptime
mount --bind /run/fake/boot /proc/sys/kernel/random/boot_id
chmod 755 /usr/local/sbin/*

# --- A machine on which public SSH is open

mkdir -p /etc/ssh/sshd_config.d /etc/ufw /etc/default /etc/systemd/system/ssh.socket.d /etc/ansible/facts.d /var/lib/fleet
echo 'Include /etc/ssh/sshd_config.d/*.conf' > /etc/ssh/sshd_config
fleet_file() { printf 'Port %s\n' "$@"; printf '%s no\n' PermitRootLogin PasswordAuthentication KbdInteractiveAuthentication; echo 'PubkeyAuthentication yes'; }
fleet_file 22 5822 > /etc/ssh/sshd_config.d/00-fleet.conf
echo 'ListenStream=22' > /etc/systemd/system/ssh.socket.d/listen.conf
echo ENABLED=yes > /etc/ufw/ufw.conf
for port in 22 5822; do echo "-A ufw-user-input -p tcp -m tcp --dport $port -j ACCEPT"; done > /etc/ufw/user.rules
sed 's/ufw-/ufw6-/' /etc/ufw/user.rules > /etc/ufw/user6.rules
echo "*filter" | tee /etc/ufw/before6.rules > /etc/ufw/after6.rules
for name in before.rules after.rules; do echo ':DOCKER-USER - [0:0]' > "/etc/ufw/$name"; done
echo IPV6=yes > /etc/default/ufw
printf 'MINUTES=5\nSSH_PORTS=22,5822\n' > /etc/default/fleet-rollback
systemctl enable ssh.service
systemctl start ssh.service
systemctl enable ufw.service
systemctl start ufw.service
ufw-init start

# --- What a test can do with it

undo=fleet-rollback
kept=/var/lib/fleet/before-lockdown
own=/var/lib/fleet/rollback/lockdown-run

arm() { "$undo" arm 15 && "$undo" keep "$own" && "$undo" keep "$kept"; }

close_ssh() {
  fleet_file 5822 > /etc/ssh/sshd_config.d/00-fleet.conf
  echo 'new' > /etc/ssh/sshd_config.d/10-added.conf
  echo 'tailnet only' > /etc/ufw/user.rules
  rm /etc/systemd/system/ssh.socket.d/listen.conf
  systemctl restart ssh.service
  ufw-init force-stop
  ufw-init start
}

# From here on the machine is a Proxmox node, with its settings in a folder that is full when the disk is.
become_proxmox() {
  printf '#!/bin/bash\n' > /run/fake/pveversion
  printf '#!/bin/bash\n[[ $* == *"--enable 0" ]] && sed -i "s/^enable: 1/enable: 0/" /etc/pve/firewall/cluster.fw\n' > /usr/local/sbin/pvesh
  chmod 755 /run/fake/pveversion /usr/local/sbin/pvesh
  sed -i 's|/usr/bin/pveversion|/run/fake/pveversion|' /usr/local/sbin/fleet-rollback
  mkdir -p /etc/pve
  mount --bind /etc/pve /etc/pve
  mkdir -p /etc/pve/firewall /etc/pve/local
  printf 'enable: 1\n22/tcp\n5822/tcp\n' > /etc/pve/firewall/cluster.fw
  systemctl stop ufw.service
  systemctl enable pve-firewall.service
  systemctl start pve-firewall.service
}
close_proxmox() {
  printf 'enable: 1\ntailnet only\n' > /etc/pve/firewall/cluster.fw
  echo 'host' > /etc/pve/local/host.fw
}
fill_disk() { cat /dev/zero > /etc/filler 2>/dev/null; [ "$(df --output=avail /etc | tail -n 1)" -eq 0 ] || echo "disk not full"; }
empty_disk() { rm -f /etc/filler; }
# pass_time <seconds>: what the timer does meanwhile is up to the test
pass_time() {
  echo $(($(cat /run/fake/wall) + $1)) > /run/fake/wall
  echo "$(($(cut -d. -f1 /run/fake/uptime) + $1)).00 0.00" > /run/fake/uptime
}
set_clock() { echo $(($(cat /run/fake/wall) + $1)) > /run/fake/wall; }
# restart <seconds that it takes>
restart() {
  set_clock "$1"
  echo '20.00 0.00' > /run/fake/uptime
  echo "start $RANDOM" > /run/fake/boot
  rm -f /run/fleet-rollback.tries
}
# As the service of the timer does it, every 15 seconds.
ask() { "$undo" due; }
# When the time is over.
fire() { pass_time 1000; ask; }

# The real waits, but shorter.
hurry() { sed -i -E 's/^(readonly (STEP|SYNC|LOCK_WAIT)_SECONDS)=.*/\1=2/' /usr/local/sbin/fleet-rollback; }

is_lock_free() { flock -n /run/fleet-rollback.lock true; }
# stick <command...>: a fleet-rollback that has the lock and stands still, with a program that it has started
stick() {
  touch /run/fake/hung-systemctl
  "$undo" "$@" &
  stuck=$!
  while is_lock_free || ! pgrep -f '^sleep 1000$' > /dev/null; do sleep 0.1; done
  kill -STOP "$stuck"
  rm /run/fake/hung-systemctl
}
show_stuck() { if kill -0 "$stuck" 2>/dev/null; then echo "stuck: there"; else echo "stuck: ended"; fi; }
# within <seconds> <command...>
within() { local start=$SECONDS limit=$1; shift; "$@"; local code=$?; [ $((SECONDS - start)) -le "$limit" ] && echo "in time, code $code"; }

is_let_in() {
  if [ -e /run/fake/pveversion ]; then
    is_opened "$1" || ! systemctl is-active pve-firewall.service > /dev/null || ! grep -qx 'enable: 1' /etc/pve/firewall/cluster.fw ||
      grep -qx "$1/tcp" /etc/pve/firewall/cluster.fw
    return
  fi
  ! is_opened "$1" || return 0
  # The first rule for the port decides.
  local rule
  rule=$({ cat /run/fake/iptables/iptables-filter-INPUT; [ -e /run/fake/flushed ] || cat /run/fake/loaded-before /run/fake/loaded; } 2>/dev/null | grep -E -m 1 -- "--dports? ([0-9]+,)*$1[, ]")
  if [ -n "$rule" ]; then [[ $rule == *"-j ACCEPT" ]]; else [ ! -e /run/fake/loaded ]; fi
}
is_opened() {
  local program
  for program in iptables ip6tables; do
    grep -qE -- "--dports ([0-9]+,)*$1(,[0-9]+)* .*-j ACCEPT" "/run/fake/iptables/$program-filter-INPUT" 2>/dev/null || return 1
  done
}
# Prints the ports on which a stranger gets an answer.
show_ssh() {
  local port ports=""
  for port in 22 5822; do
    if ss | grep -q ":$port " && is_let_in "$port"; then ports="$ports $port"; fi
  done
  echo "$1:${ports:- none}"
}
show_files() { find /etc -type f ! -path '/etc/fleet-rollback/*' ! -path '/etc/systemd/system/fleet-rollback*' ! -name filler | sort | xargs sha256sum | sha256sum; }
show_left() { echo "$1: $("$undo" status | grep -o '"seconds_left":[0-9a-z]*')"; }
show_armed() { "$undo" status | grep -o '"armed":[a-z]*'; }
show_last_run() { "$undo" status | grep -oE '"result":"[a-z]*"|"saved_state":"[a-z]*"' | paste -sd' '; }
