#!/bin/sh
set -eu

cd "$(dirname "$0")"
umask 077
mkdir -p models
cd models

source_url='https://huggingface.co/ggml-org/Kimi-VL-A3B-Thinking-2506-GGUF/resolve/e7dcd093335f922a057772febc7ab27eda985b40'

download_model() {
    filename=$1
    sha256=$2
    if [ -f "$filename" ]; then
        printf '%s  %s\n' "$sha256" "$filename" | sha256sum -c -
        return
    fi

    partial_file="$filename.partial"
    if ! curl --fail --location --proto '=https' --proto-redir '=https' \
        --retry 3 --connect-timeout 15 --continue-at - \
        --output "$partial_file" "$source_url/$filename"; then
        # A previous run may have downloaded the complete file before being interrupted.
        printf '%s  %s\n' "$sha256" "$partial_file" | sha256sum -c - >/dev/null 2>&1 || return 1
    fi
    printf '%s  %s\n' "$sha256" "$partial_file" | sha256sum -c -
    mv -n "$partial_file" "$filename"
}

download_model Kimi-VL-A3B-Thinking-2506-Q4_K_M.gguf 72253d82d21c546587139dfd12597d491c25a13c6540d2ce18ca1581967338c5
download_model mmproj-Kimi-VL-A3B-Thinking-2506-Q8_0.gguf 5af5e5fc0ad5e2348f5227ddfa97e9241d453020c149dbe0e920ed603189ca15
