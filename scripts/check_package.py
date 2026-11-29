"""Validate distribution allowlists and install the tested wheel outside its source tree."""

import email
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import tomllib
import venv
import zipfile

from release_guard import sha256, verify_manifest

root = Path(__file__).resolve().parents[1]
dist = root / 'dist'
project = tomllib.loads((root / 'pyproject.toml').read_text())['project']
version = project['version']
(wheel,) = dist.glob('*.whl')
(sdist,) = dist.glob('*.tar.gz')

static_names = {'icon-192.png', 'icon-512.png', 'icon.svg', 'manifest.json', 'sw.js'}
web_dir = root / 'llm_usage/web'
assert {p.name for p in web_dir.iterdir() if p.is_file()} == static_names, sorted(
    p.name for p in web_dir.iterdir() if p.is_file()
)
dist_web = web_dir / 'dist'
assert (dist_web / 'index.html').is_file(), 'Compiled frontend bundle missing: run npm run build in frontend/'
dist_asset_files = sorted(p for p in (dist_web / 'assets').iterdir() if p.is_file())
assert dist_asset_files, 'Expected compiled assets in llm_usage/web/dist/assets/'
assert all(p.suffix in {'.js', '.css', '.woff2'} for p in dist_asset_files), dist_asset_files

assets = {
    **{'llm_usage/web/' + name: sha256(web_dir / name) for name in sorted(static_names)},
    'llm_usage/web/dist/index.html': sha256(dist_web / 'index.html'),
    **{p.relative_to(root).as_posix(): sha256(p) for p in dist_asset_files},
}
data_files = {p.relative_to(root).as_posix() for p in (root / 'llm_usage/data').glob('*.json')}
package_files = {p.relative_to(root).as_posix() for p in (root / 'llm_usage').rglob('*.py')} | set(assets) | data_files

with zipfile.ZipFile(wheel) as archive:
    names = set(archive.namelist())
    (metadata_name,) = [n for n in names if n.endswith('.dist-info/METADATA')]
    metadata = email.message_from_bytes(archive.read(metadata_name))
    assert metadata['Version'] == version and metadata['Name'] == project['name']
    assert metadata['License-Expression'] == 'MIT', metadata
    allowed_metadata = {'METADATA', 'WHEEL', 'entry_points.txt', 'top_level.txt', 'RECORD', 'licenses/LICENSE'}
    metadata_prefix = metadata_name.rsplit('/', 1)[0] + '/'
    assert names == package_files | {metadata_prefix + n for n in allowed_metadata}, names ^ (
        package_files | {metadata_prefix + n for n in allowed_metadata}
    )
    for name, digest in assets.items():
        assert hashlib.sha256(archive.read(name)).hexdigest() == digest, name

with tarfile.open(sdist) as archive:
    files = {m.name.split('/', 1)[1] for m in archive.getmembers() if m.isfile()}
    allowed_root = {'PKG-INFO', 'pyproject.toml', 'README.md', 'LICENSE', 'MANIFEST.in', 'setup.cfg'}
    allowed_egg = {
        'PKG-INFO',
        'SOURCES.txt',
        'dependency_links.txt',
        'entry_points.txt',
        'requires.txt',
        'top_level.txt',
    }
    allowed = package_files | allowed_root | {'llm_usage_dashboard.egg-info/' + n for n in allowed_egg}
    assert not files - allowed, 'Unexpected source package files: ' + repr(files - allowed)
    assert package_files <= files, 'Missing source package files'

with tempfile.TemporaryDirectory(prefix='llm-package-') as temporary:
    temp = Path(temporary)
    environment = temp / 'venv'
    venv.EnvBuilder(with_pip=True).create(environment)
    python = environment / 'bin/python'
    subprocess.run([str(python), '-m', 'pip', 'install', str(wheel)], cwd=temp, check=True)
    subprocess.run([str(python), '-m', 'pip', 'check'], cwd=temp, check=True)
    env = {k: v for k, v in os.environ.items() if k != 'PYTHONPATH'}
    subprocess.run([str(environment / 'bin/llm-usage'), '--help'], cwd=temp, env=env, check=True)
    smoke = '''
import pathlib, sys, socket
from types import SimpleNamespace
from llm_usage.webapp import create_app
import llm_usage
assert not pathlib.Path(llm_usage.__file__).is_relative_to(pathlib.Path(sys.argv[1]))
app=create_app(dict(database='synthetic.db', origin='https://dashboard.example',secret_key='synthetic-only',allowed_logins=['owner']))
client=app.test_client()
kwargs=dict(headers={'Tailscale-User-Login':'owner'}, environ_overrides={'gunicorn.socket':SimpleNamespace(family=socket.AF_UNIX)})
web = pathlib.Path(app.static_folder)
paths = ['/', '/manifest.json', '/sw.js', '/assets/icon.svg', '/assets/icon-192.png', '/assets/icon-512.png']
paths += ['/assets/' + p.name for p in (web / 'dist/assets').iterdir() if p.is_file()]
for path in paths:
    with client.get(path, **kwargs) as response:
        assert response.status_code == 200, (path, response.status_code)
print('Installed wheel entrypoint, metadata and all web assets passed')
'''
    subprocess.run([str(python), '-c', smoke, str(root)], cwd=temp, env=env, check=True)

manifest = dict(
    version=version,
    commit=subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip(),
    tag=os.environ.get('RELEASE_TAG', ''),
    run_id=os.environ.get('GITHUB_RUN_ID', 'local'),
    repository=os.environ.get('GITHUB_REPOSITORY', 'local'),
    files={p.name: sha256(p) for p in [wheel, sdist]},
    web_assets=assets,
)
(dist / 'release-manifest.json').write_text(json.dumps(manifest, indent=2, sort_keys=True) + '\n')
(dist / 'SHA256SUMS').write_text(
    ''.join(f'{sha256(p)}  {p.name}\n' for p in sorted([wheel, sdist, dist / 'release-manifest.json']))
)
verify_manifest(dist)
print('Distribution manifests and SHA256SUMS verified')
