import argparse
import difflib
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shlex
import signal
import socket
import sqlite3
import subprocess as sp
import tempfile
import time
import uuid
from contextlib import closing

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT.parents[1]
ACTOR = 'a@example.test'
MEMBERS = {ACTOR: 'A', 'b@example.test': 'B'}
HOST = '127.0.0.1'


def check(ok, detail):
    if not ok:
        raise RuntimeError(detail)


def module(source, pkg):
    lock = json.loads((source / 'flake.lock').read_text())['nodes']
    pin = lock[lock['root']['inputs']['nixpkgs']]['locked']['narHash']
    nixpkgs = sp.check_output(['nix-store', '--print-fixed-path', '--recursive', 'sha256', pin, 'source'], text=True).strip()
    check(Path(nixpkgs).is_dir(), f'Pinned nixpkgs not present locally: {nixpkgs}')
    cfg = json.loads(sp.check_output([
        'nix-instantiate', '--eval', '--strict', '--json', '--readonly-mode',
        '--option', 'allow-import-from-derivation', 'false', ROOT / 'module.nix',
        '--argstr', 'source', source, '--argstr', 'storePath', pkg,
        '--argstr', 'nixpkgs', nixpkgs], timeout=90))
    check(cfg.pop('package') == str(pkg) and cfg['installed'], 'wrong default/system package')
    check(cfg['users'] == MEMBERS and not cfg['assertions']['none'], cfg)
    for fault, text in [('ports', 'port'), ('user', 'system account'), ('members', 'member'), ('audience', 'audience')]:
        msgs = cfg['assertions'][fault]
        check(len(msgs) == 1 and text in msgs[0], (fault, msgs))
    members = set()
    for i, (name, user) in enumerate([('alpha', 'nest-alpha'), ('beta', 'custom-beta')]):
        s = cfg['services'][name]
        sc = s['serviceConfig']
        check(s['hasGroup'] and s['isSystemUser'] and s['group'] == sc['User'] == sc['Group'] == user, s)
        check(sc['StateDirectory'] == f'nest/{name}' and sc['StateDirectoryMode'] == '0700', sc)
        check(sc['ProtectSystem'] == 'strict' and sc['NoNewPrivileges'] and sc['PrivateTmp'], sc)
        argv = shlex.split(sc['ExecStart'])
        check(argv[:-1] == [f'{pkg}/bin/nest-server', '--db', f'/var/lib/nest/{name}/nest.sqlite',
            '--web-root', f'{pkg}/share/nest/web', '--port', str(8470+i), '--health-port', str(9470+i),
            '--time-zone', 'Etc/UTC', '--access-team-domain', 'household.cloudflareaccess.com',
            '--access-audience', name, '--public-origin', f'https://{name}.example.test', '--members'], argv)
        check(re.fullmatch(r'/nix/store/[a-z0-9]{32}-nest-members.json', argv[-1]), argv)
        members.add(argv[-1])
        sc['ExecStart'] = sc['ExecStart'].replace(str(pkg), '<PACKAGE>')
    check(len(members) == 1, members)
    return json.dumps(cfg, sort_keys=True, indent=2, ensure_ascii=False).splitlines(True)


def snapshot(db):
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as c:
        query = lambda sql: c.execute(sql).fetchall()
        check(query('PRAGMA integrity_check') == [('ok',)] and not query('PRAGMA foreign_key_check'), 'integrity')
        check(query('PRAGMA user_version') == [(1,)] and query('PRAGMA journal_mode') == [('wal',)], 'schema/WAL')
        [(epoch, at)] = query('SELECT epoch,created_at FROM ledger')
        check(uuid.UUID(epoch).version == 4, epoch)
        check(query('SELECT * FROM ledger') == [(1, '2020-01', 'USD', 1, epoch, None, None, ACTOR, at)], 'ledger')
        check(query('SELECT * FROM budget_change') == [('2020-01', 100005, ACTOR, at)], 'budget')
        [(command, actor, ts, entity, before, after)] = query('SELECT command,actor,at,entity_id,before_json,after_json FROM audit_log')
        check((command, actor, ts, entity, before) == ('ledger.setup', ACTOR, at, '1', None), 'audit')
        check(json.loads(after) == dict(startMonth='2020-01', initialBudget=100005, epoch=epoch, baseCurrency='USD'), after)
        names = '超市日用 便利店 外食 交通 学校 课外班 孩子 医疗 水电网话 订阅 衣物 家电家具 玩乐 旅行 人情 保险 税费 零用现金 其他'.split()
        check(query('SELECT sort_order,name FROM category ORDER BY sort_order') == list(enumerate(names, 1)), 'categories')
        digest = hashlib.sha256('\n'.join(c.iterdump()).encode()).hexdigest()
        return epoch, digest, query('PRAGMA schema_version')


def listeners(proc):
    # Match only our child’s socket inodes before sending any request on a released ephemeral port.
    inodes = set()
    for fd in Path(f'/proc/{proc.pid}/fd').iterdir():
        try:
            target = os.readlink(fd)
        except FileNotFoundError:
            continue
        if target.startswith('socket:['):
            inodes.add(target[8:-1])
    bound = set()
    for family in ('tcp', 'tcp6'):
        for line in Path(f'/proc/{proc.pid}/net/{family}').read_text().splitlines()[1:]:
            cols = line.split()
            if cols[3] == '0A' and cols[9] in inodes:
                host, port = cols[1].split(':')
                check(host == '0100007F', f'unexpected listener: {cols[1]}')
                bound.add(int(port, 16))
    return bound


def get(port, path, status, headers=None):
    with closing(http.client.HTTPConnection(HOST, port, timeout=4)) as client:
        client.request('GET', path, headers=headers or {})
        res = client.getresponse()
        body = res.read()
        check(res.status == status, (path, res.status, body[:160]))
        if status == 401:
            check(res.getheader('Cache-Control') == 'no-store', res.getheaders())
            check(json.loads(body)['error']['code'] == 'unauthenticated', body)
        return body


def serve(pkg, db, reference):
    with socket.socket() as a, socket.socket() as b:
        for sock in (a, b):
            sock.bind((HOST, 0))
        app, health = a.getsockname()[1], b.getsockname()[1]
    web = pkg / 'share/nest/web'
    proc = sp.Popen([pkg / 'bin/nest-server', '--db', db, '--web-root', web,
        '--port', str(app), '--health-port', str(health), '--time-zone', 'Etc/UTC',
        '--access-team-domain', 'household.cloudflareaccess.com', '--access-audience', 'alpha',
        '--public-origin', 'https://alpha.example.test', '--members', db.parent / 'members.json'])
    try:
        deadline = time.monotonic() + 12
        while listeners(proc) != {app, health}:
            check(proc.poll() is None and time.monotonic() < deadline, 'server failed to bind both ports')
            time.sleep(.05)
        check(get(health, '/healthz', 200) == b'ok\n', 'health')
        get(app, '/healthz', 404)
        get(health, '/api/me', 404)
        for name, expected in reference.items():
            body = get(app, '/' if name == 'index.html' else '/' + name, 200)
            check(body and body == expected == (web / name).read_bytes(), name)
        get(app, '/api/ledger', 401)
        get(app, '/api/me', 401, {'Cf-Access-Jwt-Assertion': 'malformed', 'X-Nest-Member': ACTOR})
        check(get(health, '/healthz', 200) == b'ok\n' and proc.poll() is None, 'post-request health')
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except sp.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise
    check(proc.returncode == 0, f'server exit {proc.returncode}')


def run(old, new, temp):
    os.chdir(temp)
    os.environ.update(HOME=str(temp), TMPDIR=str(temp), XDG_CACHE_HOME=str(temp / 'cache'),
                      XDG_STATE_HOME=str(temp / 'state'), NIX_REMOTE='dummy://', NIX_PATH='')
    before, after = module(SOURCE, old), module(SOURCE, new)
    check(before == after, ''.join(difflib.unified_diff(before, after, 'CMake', 'Bazel')))
    print('PASS module: two instances, hardening, packages and four negative cases', flush=True)
    db = temp / 'nest.sqlite'
    (temp / 'members.json').write_text(json.dumps(MEMBERS))
    reference = {name: (old / 'share/nest/web' / name).read_bytes() for name in ['index.html', 'app.js', 'manifest.webmanifest']}
    setup = ['--db', db, '--time-zone', 'Etc/UTC', 'setup', '--start-month', '2020-01',
             '--actor', ACTOR, '--currency', 'USD', '--budget', '100005']
    out = sp.check_output([old / 'bin/nest-admin', *setup], text=True, timeout=15)
    baseline = snapshot(db)
    check(out == f'ledger active: start 2020-01, monthly budget USD 1000.05, epoch {baseline[0]}\n', out)
    print('Seed:', out.strip(), 'dump SHA256:', baseline[1], flush=True)
    for label, pkg in [('initial', old), ('upgrade', new), ('rollback', old)]:
        serve(pkg, db, reference)
        check(snapshot(db) == baseline, f'{label}: server changed ledger')
        # Negative probe on the stopped synthetic ledger, never part of the upgrade itself.
        retry = sp.run([pkg / 'bin/nest-admin', *setup[:-1], '777'], capture_output=True, text=True, timeout=15)
        check(retry.returncode == 1 and retry.stderr.strip() == 'nest-admin: ledger is already initialized', retry)
        check(snapshot(db) == baseline, f'{label}: duplicate setup changed ledger')
        print('PASS', label, pkg, 'loopback, health, static, identity rejection, seed/audit unchanged', flush=True)


def interrupted(*_):
    raise KeyboardInterrupt


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('cmake', type=Path)
    parser.add_argument('bazel', type=Path)
    parser.add_argument('--dry-run', action='store_true', help='require same package for both positions')
    args = parser.parse_args()
    for pkg in (args.cmake, args.bazel):
        check(re.fullmatch(r'/nix/store/[a-z0-9]{32}-[A-Za-z0-9+._?=-]+', str(pkg)) and pkg.is_dir(), pkg)
        for name in ('nest-server', 'nest-admin'):
            check(os.access(pkg / 'bin' / name, os.X_OK), (pkg, name))
    check((args.cmake == args.bazel) == args.dry_run, 'same package requires --dry-run; real run requires two packages')
    signal.signal(signal.SIGTERM, interrupted)
    with tempfile.TemporaryDirectory(dir=ROOT) as work:
        try:
            run(args.cmake, args.bazel, Path(work))
        finally:
            os.chdir(ROOT)
    print('DRY RUN ONLY: same package' if args.dry_run else 'PASS CMake -> Bazel -> CMake')
