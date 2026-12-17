#!/bin/sh
set -eu

cd "$(dirname "$0")"
umask 077
model_dir=${QWEN_MODEL_DIR:-models}
mkdir -p "$model_dir"
cd "$model_dir"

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

case "${1:-qwen36}" in
    qwen36)
        source_url='https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF/resolve/a483e9e6cbd595906af30beda3187c2663a1118c'
        download_model Qwen3.6-35B-A3B-UD-Q4_K_M.gguf ac0e2c1189e055faa36eff361580e79c5bd6f8e76bffb4ce547f167d53e31a61
        download_model mmproj-F16.gguf 8971ee4f331ff0a4c609374f32984b3d4e6dc086c0aa35f1d637fad1829e887f
        ;;
    qwen4b)
        source_url='https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct-GGUF/resolve/1cd86afb9a95c410a6038ab3b40d8b578c892266'
        download_model Qwen3VL-4B-Instruct-Q4_K_M.gguf 66358cb18bb6b3b1b6675aa412c7a88ef01d228f481184d13668e5201c730a0a
        download_model mmproj-Qwen3VL-4B-Instruct-Q8_0.gguf 30ba2c7dd3127a4561b6cba9d13d0f711c91bdb38742e2f56d73c8cb596bd06d
        ;;
    *)
        echo 'Usage: download-models.sh [qwen36|qwen4b]' >&2
        exit 2
        ;;
esac
