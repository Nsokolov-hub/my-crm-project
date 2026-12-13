FROM alpine:3.23

ARG AI_SSH_UID=1000
ARG AI_SSH_GID=1000

RUN apk add --no-cache openssh-client-default socat \
    && addgroup -g "$AI_SSH_GID" crm-ssh \
    && adduser -D -H -u "$AI_SSH_UID" -G crm-ssh crm-ssh \
    && mkdir -p /run/crm-ssh

COPY --chmod=0555 ssh-kimi.sh /usr/local/bin/ssh-kimi.sh

USER ${AI_SSH_UID}:${AI_SSH_GID}

CMD ["socat", "TCP4-LISTEN:18080,reuseaddr,fork,max-children=16", "EXEC:/usr/local/bin/ssh-kimi.sh"]
