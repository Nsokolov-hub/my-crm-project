#!/usr/bin/env python3
"""Read-only resource snapshot for the existing AI or CRM host."""

import argparse
import json
import os
import shutil
import subprocess
from pathlib import Path


def memory() -> dict:
    result = {}
    try:
        for line in Path('/proc/meminfo').read_text().splitlines():
            label, _, value = line.partition(':')
            if label in ('MemTotal', 'MemAvailable'):
                result[label + '_bytes'] = int(value.strip().split()[0]) * 1024
    except (OSError, ValueError, IndexError):
        pass
    return result


def gpu() -> dict:
    executable = shutil.which('nvidia-smi')
    if not executable:
        return {'available': False, 'devices': []}
    try:
        result = subprocess.run([executable, '--query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu',
                                 '--format=csv,noheader,nounits'], check=True, capture_output=True, text=True, timeout=5)
        keys = ('index', 'gpu_percent', 'used_vram_mib', 'total_vram_mib', 'temperature_c')
        return {'available': True, 'devices': [dict(zip(keys, [value.strip() for value in line.split(',')], strict=True))
                                              for line in result.stdout.splitlines() if line.strip()]}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {'available': False, 'devices': []}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--storage-dir', type=Path, default=Path('.'))
    args = parser.parse_args()
    disk = shutil.disk_usage(args.storage_dir)
    try:
        load = list(os.getloadavg())
    except OSError:
        load = []
    print(json.dumps({'cpu_count': os.cpu_count(), 'load_average': load, 'memory': memory(),
                      'disk_bytes': {'total': disk.total, 'used': disk.used, 'free': disk.free},
                      'gpu': gpu()}, indent=2))


if __name__ == '__main__':
    main()
