#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

ipv4() {
    case "$1" in
        ""|0.0.0.0|*[!0-9.]*) return 1 ;;
    esac
    printf '%s\n' "$1" | awk -F. '
        NF != 4 { exit 1 }
        {
            for (i = 1; i <= 4; i++)
                if ($i == "" || length($i) > 3 || $i > 255)
                    exit 1
        }
    '
}

bind_ip=${CRM_TURN_BIND_IP:-}
public_ip=${CRM_TURN_PUBLIC_IP:-$bind_ip}
ipv4 "$bind_ip" && ipv4 "$public_ip" ||
    fail 'TURN requires IPv4 addresses for its local interface and public endpoint.'
case "${CRM_TURN_SECRET:-}" in
    ""|*[!0-9a-zA-Z_-]*) fail 'TURN requires a dedicated shared secret. Generate it with openssl rand -hex 32.' ;;
esac
[ "${#CRM_TURN_SECRET}" -ge 32 ] || fail 'TURN shared secret must contain at least 32 characters.'

umask 077
config=$(mktemp /tmp/reaktiv-turn.XXXXXX)
{
    printf 'listening-ip=%s\nrelay-ip=%s\n' "$bind_ip" "$bind_ip"
    if [ "$public_ip" != "$bind_ip" ]; then
        printf 'external-ip=%s/%s\n' "$public_ip" "$bind_ip"
    fi
    printf 'static-auth-secret=%s\n' "$CRM_TURN_SECRET"
    cat <<'CONF'
realm=reaktiv-crm
use-auth-secret
fingerprint
listening-port=3478
min-port=49160
max-port=49239
no-tls
no-tcp-relay
no-multicast-peers
user-quota=4
total-quota=64
max-bps=262144
relay-threads=2
pidfile=/tmp/turnserver.pid
log-file=stdout
log-min-level=warning
unauthorized-ratelimit
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
CONF
} >"$config"

unset CRM_TURN_SECRET
exec turnserver -c "$config"
