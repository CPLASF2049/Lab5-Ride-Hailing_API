"""Build and verify the Lab 5 submission without local configuration or runtime data."""
import hashlib
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(__file__).resolve().parents[1]
prefix = 'lab5-rideshare'
output = root.parent / f'{prefix}-submit.zip'
skip = {'.git', '.runtime', 'data', 'node_modules', '__pycache__', '.DS_Store'}
required = {
    'README.md', 'report-lab5.md', 'compose.yaml', 'Dockerfile', 'package.json',
    'contracts/driver-profile.pact.json', 'docs/evidence/scaling.json', 'docs/evidence/fault-tolerance.json',
    'docs/images/grafana-dashboard.png', 'docs/images/grafana-dashboard-fault.png',
    'docs/images/grafana-logs.png', 'docs/images/grafana-trace.png',
    'docs/images/grafana-alerts-firing.png', 'docs/images/grafana-alerts-normal.png',
    'docs/evidence/tests.tap', 'package-lock.json',
    'docs/evidence/contract-tests.tap', 'docs/evidence/acceptance.json',
    'docs/evidence/lab5-fault.json', 'docs/evidence/lab5-fault-summary.md',
    'deploy/observability/grafana/dashboards/lab5-observability.json',
    'deploy/observability/grafana/provisioning/alerting/rules.yaml',
    'deploy/observability/grafana/provisioning/datasources/datasources.yaml',
    'deploy/observability/otel-collector.yaml', 'deploy/observability/promtail.yaml',
    'deploy/observability/loki.yaml', 'deploy/observability/tempo.yaml',
    'deploy/observability/prometheus.yaml',
}


def include(path):
    if len(path.parts) == 1 and path.suffix == '.md' and path.name not in required:
        return False  # Keep local assignment notes out of the submitted archive.
    if skip.intersection(path.parts) or path.name.endswith('.pyc') or '.sqlite' in path.name:
        return False
    return path.name == '.env.example' or not path.name.startswith('.env')


files = []
for directory, dirs, names in os.walk(root):
    dirs[:] = [d for d in dirs if d not in skip]
    for name in names:
        source = Path(directory) / name
        relative = source.relative_to(root)
        if include(relative) and source.is_file() and not source.is_symlink():
            files.append(relative)
files.sort()
# Keep a previous submission intact if writing or validation fails.
with TemporaryDirectory(dir=output.parent) as staging:
    candidate = Path(staging) / output.name
    with ZipFile(candidate, 'w', ZIP_DEFLATED, compresslevel=9) as archive:
        for file in files:
            archive.write(root / file, Path(prefix) / file)
    with ZipFile(candidate) as archive:
        bad = archive.testzip()
        if bad:
            raise RuntimeError(f'Invalid ZIP member: {bad}')
        missing = {f'{prefix}/{name}' for name in required} - set(archive.namelist())
        if missing:
            raise RuntimeError(f'Missing submission files: {sorted(missing)}')
    candidate.replace(output)

print(f'PASS: {len(files)} files; {output.stat().st_size} bytes; archive integrity checked.')
print(output)
print('SHA256=' + hashlib.sha256(output.read_bytes()).hexdigest())
