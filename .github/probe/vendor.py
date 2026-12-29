from pathlib import Path
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile


def nar(path):
    return subprocess.check_output(['nix', 'hash', 'path', path], text=True).strip()


vendor = Path(sys.argv[1])
print('Measured NAR:', nar(vendor))
assert not any(path.is_symlink() for path in vendor.rglob('*'))
registry = vendor / '_registries'
locked = json.loads(Path('MODULE.bazel.lock').read_bytes())['registryFileHashes']
files = {'https://' + str(p.relative_to(registry)).removeprefix('https/'): hashlib.sha256(p.read_bytes()).hexdigest()
         for p in registry.rglob('*') if p.is_file()}
print('Registry entries:', len(files), 'locked:', len(locked))
assert files == locked
for item in sorted(vendor.iterdir()):
    print('Component:', item.name, nar(item))

# Only normalize fingerprint lines in a disposable copy. All source bytes, modes,
# recorded marker inputs and registry entries must reproduce the reviewed x86 NAR.
reference = Path(__file__).with_name('x86-markers.txt').read_text().splitlines()
expected, = re.findall(r'vendorHashes.x86_64-linux = "([^"]+)";', Path('flake.nix').read_text())
with tempfile.TemporaryDirectory() as tmp:
    copy = Path(tmp) / 'vendor'
    shutil.copytree(vendor, copy)
    for entry in reference:
        name, previous = entry.split()
        marker = copy / name
        current, rest = marker.read_bytes().split(b'\n', 1)
        assert re.fullmatch(b'[0-9a-f]{64}', current)
        if current != previous.encode():
            print('Fingerprint differs:', name, current.decode())
            marker.chmod(marker.stat().st_mode | 0o200)
            marker.write_bytes(previous.encode() + b'\n' + rest)
    normalized = nar(copy)
    print('NAR after normalizing marker fingerprints:', normalized)
    if normalized != expected:
        raise SystemExit('Vendor differences beyond marker fingerprints: stop for review')
