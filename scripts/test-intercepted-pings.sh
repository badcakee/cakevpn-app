#!/bin/sh
# Runs helper/tests/intercepted_pings.rs, each test in a throwaway network
# namespace set up for it (Linux, no root needed: unshare -Urn, with nft and
# tc from /usr/sbin).
#
#   sh scripts/test-intercepted-pings.sh
set -eu
cd "$(dirname "$0")/.."
BIN=$(cargo test -p cakevpn-helper --test intercepted_pings --no-run --message-format=json 2>/dev/null |
  python3 -c 'import json,sys
for line in sys.stdin:
    m = json.loads(line)
    if m.get("reason") == "compiler-artifact" and m.get("executable") and m["target"]["name"] == "intercepted_pings":
        print(m["executable"])')
[ -x "$BIN" ] || { echo "test binary not built"; exit 1; }

run() { # run SETUP TEST
  unshare -Urn sh -c '
    set -e
    ip link set lo up
    ip link add d0 type dummy && ip link set d0 up
    ip addr add 10.9.0.2/24 dev d0
    ip route add default via 10.9.0.1 dev d0      # 192.0.2.1 leads nowhere
    ip addr add 198.51.100.7/32 dev lo            # the location
    tc=/usr/sbin/tc nft=/usr/sbin/nft
    # The location answers pings 40 ms late (20 ms each way).
    $tc qdisc add dev lo root handle 1: prio
    $tc qdisc add dev lo parent 1:3 handle 30: netem delay 20ms
    $tc filter add dev lo parent 1:0 protocol ip prio 1 u32 match ip protocol 1 0xff flowid 1:3
    case "$1" in
      antivirus|antivirus-no-icmp|tunnel)
        $nft add table ip nat
        $nft "add chain ip nat out { type nat hook output priority -100; }"
        $nft add rule ip nat out tcp dport 443 redirect to :8443 ;;
    esac
    case "$1" in
      antivirus-no-icmp)
        $nft add table ip f
        $nft "add chain ip f out { type filter hook output priority 0; }"
        $nft add rule ip f out icmp type echo-request drop ;;
      tunnel)
        $nft add rule ip nat out tcp dport != 443 redirect to :8443
        ip addr add 192.0.2.1/32 dev lo ;;            # pings to nowhere answered here
    esac
    "$2" --ignored --exact "$3" --quiet
  ' sh "$1" "$BIN" "$2"
}

run antivirus antivirus_on_443_gets_the_icmp_ping
run antivirus-no-icmp antivirus_on_443_without_icmp_measures_nothing
run tunnel a_tunnel_answering_everything_measures_nothing
run plain nothing_in_the_way_times_the_connection
echo "all intercepted-ping checks passed"
