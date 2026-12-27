"""Run every synthetic browser E2E check; never accepts a live origin."""

from pathlib import Path
import subprocess
import sys

CHECKS = (
    'contract',
    'smoke',
    'features_e2e',
    'privacy_csp',
    'service_worker',
    'resilience',
    'personal',
    'provider_status',
)

if __name__ == '__main__':
    for check in CHECKS:
        print(f'Browser check: {check}', flush=True)
        subprocess.run([sys.executable, str(Path(__file__).with_name(f'browser_{check}.py'))], check=True)
