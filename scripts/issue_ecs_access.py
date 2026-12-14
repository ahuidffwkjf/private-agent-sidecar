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

from cryptography.exceptions import InvalidSignature

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from agent_sidecar.harness_access import BOUND_ACCESS, enrollment_identity, harness_id
from agent_sidecar.ecs_login import encode_invite
from agent_sidecar.online_desktop import validate_access
from agent_sidecar.store import RelayStore


def open_registry(config):
    database = Path(json.loads(config.read_text('utf-8'))['database'])
    if (not database.is_absolute() or not stat.S_ISREG(database.lstat().st_mode)
            or database.stat().st_uid != os.getuid()):
        raise ValueError('run as the owner of an existing Relay database')
    return RelayStore(database)


def publish_private(output, suffix, contents, register, revoke):
    if not output.name.endswith(suffix):
        raise ValueError('invalid private output suffix')
    parent = output.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('output directory must be private and owned by the Relay service user')
    if output.exists() or output.is_symlink():
        raise FileExistsError('refusing to overwrite a private access file')
    fd, staged = tempfile.mkstemp(prefix='.ecs-access-', suffix=suffix, dir=output.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(contents + '\n')
        register()
        try:
            os.link(staged, output)
        except OSError:
            revoke()
            raise
    finally:
        Path(staged).unlink()


def invite(store, *, relay_url, ca_file, experiment_id, valid_days, valid_minutes, output):
    if not 1 <= valid_days <= 90 or not 5 <= valid_minutes <= 1440:
        raise ValueError('invalid invitation or access lifetime')
    access_id, secret = uuid.uuid4().hex, secrets.token_urlsafe(32)
    expires_at = int(time.time()) + valid_minutes * 60
    code = encode_invite(relay_url, ca_file.read_text('ascii'), experiment_id, secret)
    invite_hash = hashlib.sha256(secret.encode('ascii')).hexdigest()
    publish_private(output, '.invite.private.txt', code,
                    lambda: store.add_harness_invite(access_id, invite_hash, experiment_id, expires_at, valid_days * 86400),
                    lambda: store.revoke_participant_access(access_id, int(time.time())))
    return {'status': 'invited', 'access_id': access_id, 'invite_expires_at': expires_at, 'output': str(output)}


def issue(store, *, relay_url, ca_file, experiment_id, valid_days, output, identity):
    if not 1 <= valid_days <= 90:
        raise ValueError('access lifetime must be between 1 and 90 days')
    access_id = uuid.uuid4().hex
    token = secrets.token_urlsafe(48)
    expires_at = int(time.time()) + valid_days * 86400
    identity.verify()
    bundle = validate_access({'schema': BOUND_ACCESS, 'relay_url': relay_url, 'harness_id': harness_id(identity.agent_id),
                              'relay_token': token, 'ca_pem': ca_file.read_text('ascii'),
                              'experiment_id': experiment_id})
    publish_private(output, '.private.json', json.dumps(bundle, indent=2),
                    lambda: store.add_harness_access(access_id, hashlib.sha256(token.encode('ascii')).hexdigest(), expires_at, identity),
                    lambda: store.revoke_participant_access(access_id, int(time.time())))
    return {'status': 'issued', 'access_id': access_id, 'harness_id': bundle['harness_id'],
            'expires_at': expires_at, 'output': str(output)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path('/etc/sidecar-ecs/relay.json'))
    commands = parser.add_subparsers(dest='command', required=True)
    create = commands.add_parser('issue')
    create.add_argument('--approved', action='store_true', required=True,
                        help='confirm the recipient was approved by the experiment administrator')
    create.add_argument('--enrollment', type=Path, required=True, help='public Harness enrollment JSON from the recipient')
    create.add_argument('--relay-url', required=True)
    create.add_argument('--ca-file', type=Path, required=True)
    create.add_argument('--experiment-id', required=True)
    create.add_argument('--valid-days', type=int, default=30)
    create.add_argument('--output', required=True, type=Path)
    invitation = commands.add_parser('invite')
    invitation.add_argument('--approved', action='store_true', required=True)
    invitation.add_argument('--relay-url', required=True)
    invitation.add_argument('--ca-file', type=Path, required=True)
    invitation.add_argument('--experiment-id', required=True)
    invitation.add_argument('--valid-days', type=int, default=30)
    invitation.add_argument('--valid-minutes', type=int, default=60)
    invitation.add_argument('--output', required=True, type=Path)
    revoke = commands.add_parser('revoke')
    revoke.add_argument('access_id')
    commands.add_parser('applications')
    approve = commands.add_parser('approve')
    approve.add_argument('request_id')
    approve.add_argument('--valid-days', type=int, default=30)
    args = parser.parse_args()
    try:
        store = open_registry(args.config)
        try:
            if args.command == 'issue':
                with args.enrollment.open('rb') as handle:
                    request = handle.read(8193)
                if len(request) > 8192:
                    raise ValueError('Harness enrollment is too large')
                identity = enrollment_identity(json.loads(request))
                registered = store.identity(identity.agent_id)
                if registered and registered != identity:
                    raise ValueError('Harness enrollment does not match the registered identity')
                result = issue(store, relay_url=args.relay_url, ca_file=args.ca_file,
                               experiment_id=args.experiment_id, valid_days=args.valid_days, output=args.output,
                               identity=identity)
            elif args.command == 'invite':
                result = invite(store, relay_url=args.relay_url, ca_file=args.ca_file,
                                experiment_id=args.experiment_id, valid_days=args.valid_days,
                                valid_minutes=args.valid_minutes, output=args.output)
            elif args.command == 'applications':
                result = {'applications': store.pending_harness_applications(int(time.time()))}
            elif args.command == 'approve':
                if not re.fullmatch(r'[0-9a-f]{32}', args.request_id) or not 1 <= args.valid_days <= 90:
                    raise ValueError('invalid request ID or validity period')
                agent_id, expires_at = store.approve_harness_application(args.request_id, int(time.time()), args.valid_days * 86400)
                result = {'status': 'approved', 'access_id': args.request_id,
                          'harness_id': harness_id(agent_id), 'expires_at': expires_at}
            else:
                if not re.fullmatch(r'[0-9a-f]{32}', args.access_id):
                    raise ValueError('invalid access identifier')
                if not store.revoke_participant_access(args.access_id, int(time.time())):
                    print('Access not found or already revoked.', file=sys.stderr)
                    return 1
                result = {'status': 'revoked', 'access_id': args.access_id}
        finally:
            store.close()
    except (OSError, ValueError, KeyError, TypeError, InvalidSignature, sqlite3.Error) as exc:
        print('ECS access operation failed: ' + type(exc).__name__, file=sys.stderr)
        return 1
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
