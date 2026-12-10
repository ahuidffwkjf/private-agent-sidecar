"""Issue or revoke ECS desktop access as the Relay service user."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from agent_sidecar.online_desktop import validate_access
from agent_sidecar.store import RelayStore


def open_registry(config):
    database = Path(json.loads(config.read_text('utf-8'))['database'])
    if (not database.is_absolute() or not stat.S_ISREG(database.lstat().st_mode)
            or database.stat().st_uid != os.getuid()):
        raise ValueError('run as the owner of an existing Relay database')
    return RelayStore(database)


def issue(store, *, relay_url, ca_file, experiment_id, valid_days, output):
    if not 1 <= valid_days <= 90:
        raise ValueError('access lifetime must be between 1 and 90 days')
    if not output.name.endswith('.private.json'):
        raise ValueError('output must end in .private.json')
    parent = output.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('output directory must be private and owned by the Relay service user')
    if output.exists() or output.is_symlink():
        raise FileExistsError('refusing to overwrite a private access file')
    access_id = uuid.uuid4().hex
    token = secrets.token_urlsafe(48)
    expires_at = int(time.time()) + valid_days * 86400
    bundle = validate_access({'schema': 'sidecar-ecs-access/1', 'relay_url': relay_url,
                              'relay_token': token, 'ca_pem': ca_file.read_text('ascii'),
                              'experiment_id': experiment_id})
    fd, staged = tempfile.mkstemp(prefix='.ecs-access-', suffix='.private.json', dir=output.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            json.dump(bundle, handle, indent=2)
            handle.write('\n')
        store.add_participant_access(access_id, hashlib.sha256(token.encode('ascii')).hexdigest(), expires_at)
        try:
            # Publish the complete 0600 file without replacing an existing file.
            os.link(staged, output)
        except OSError:
            store.revoke_participant_access(access_id, int(time.time()))
            raise
    finally:
        Path(staged).unlink()
    return {'status': 'issued', 'access_id': access_id, 'expires_at': expires_at, 'output': str(output)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path('/etc/sidecar-ecs/relay.json'))
    commands = parser.add_subparsers(dest='command', required=True)
    create = commands.add_parser('issue')
    create.add_argument('--approved', action='store_true', required=True,
                        help='confirm the recipient was approved by the experiment administrator')
    create.add_argument('--relay-url', required=True)
    create.add_argument('--ca-file', type=Path, required=True)
    create.add_argument('--experiment-id', required=True)
    create.add_argument('--valid-days', type=int, default=30)
    create.add_argument('--output', required=True, type=Path)
    revoke = commands.add_parser('revoke')
    revoke.add_argument('access_id')
    args = parser.parse_args()
    try:
        store = open_registry(args.config)
        try:
            if args.command == 'issue':
                result = issue(store, relay_url=args.relay_url, ca_file=args.ca_file,
                               experiment_id=args.experiment_id, valid_days=args.valid_days, output=args.output)
            else:
                if not re.fullmatch(r'[0-9a-f]{32}', args.access_id):
                    raise ValueError('invalid access identifier')
                if not store.revoke_participant_access(args.access_id, int(time.time())):
                    print('Access not found or already revoked.', file=sys.stderr)
                    return 1
                result = {'status': 'revoked', 'access_id': args.access_id}
        finally:
            store.close()
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error) as exc:
        print('ECS access operation failed: ' + type(exc).__name__, file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
