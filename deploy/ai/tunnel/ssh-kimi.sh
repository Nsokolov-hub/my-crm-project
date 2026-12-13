#!/bin/sh
set -eu

# The server-side key forces a connection to the inference service over standard I/O.
exec ssh -F /dev/null -T \
    -o IdentityFile=/run/crm-ssh/identity \
    -o BatchMode=yes \
    -o IdentitiesOnly=yes \
    -o IdentityAgent=none \
    -o PreferredAuthentications=publickey \
    -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile=/run/crm-ssh/known_hosts \
    -o GlobalKnownHostsFile=/dev/null \
    -o UpdateHostKeys=no \
    -o ClearAllForwardings=yes \
    -o ConnectTimeout=8 \
    -o ServerAliveInterval=20 \
    -o ServerAliveCountMax=2 \
    -l "${AI_USER:?AI_USER is required}" -- "${AI_HOST:?AI_HOST is required}" crm-inference
