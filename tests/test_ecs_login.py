from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import unittest

from agent_sidecar.crypto import Identity
from agent_sidecar.ecs_login import (LoginError, application_payload, apply_or_check, encode_invite,
                                    handle_application, login, login_signed_payload, redeem)
from agent_sidecar.store import RelayStore
from agent_sidecar.harness_access import enrollment
from scripts.ecs_toy_fixture import Fixture


class EcsLoginTests(unittest.TestCase):
    def test_application_requires_approval_and_remains_bound_after_restart(self):
        with tempfile.TemporaryDirectory() as root, closing(Fixture(root, participant_access=True)) as fixture:
            config = json.loads(fixture.access_file.read_text())
            experiment = config['experiment_id']
            applicant, other = Identity.generate(), Identity.generate()
            pending = apply_or_check(config, applicant, 'apply')
            self.assertEqual(pending['status'], 'pending')
            self.assertEqual(apply_or_check(config, applicant, 'apply'), pending)
            self.assertEqual(apply_or_check(config, other, 'status'), {'status': 'missing'})
            self.assertEqual(fixture.store.identities(), [])
            request_id = pending['request_id']
            self.assertEqual(fixture.store.pending_harness_applications(int(time.time()))[0]['request_id'], request_id)
            now = int(time.time())
            payload = {'action': 'status', 'enrollment': enrollment(applicant), 'experiment_id': experiment,
                       'issued_at': now, 'nonce': secrets.token_hex(16)}
            payload['signature'] = other.sign(application_payload(payload))
            with self.assertRaises(LoginError):
                handle_application(fixture.store, payload, experiment, now)
            payload['signature'] = applicant.sign(application_payload(payload))
            self.assertEqual(handle_application(fixture.store, payload, experiment, now)['status'], 'pending')
            with self.assertRaises(LoginError):
                handle_application(fixture.store, payload, experiment, now)
            with self.assertRaises(LoginError):
                handle_application(fixture.store, payload, experiment, now + 61)

            with closing(RelayStore(Path(root) / 'relay.db')) as administrator:
                administrator.approve_harness_application(request_id, now, 86400)
                with self.assertRaises(ValueError):
                    administrator.approve_harness_application(request_id, now, 86400)
            access = apply_or_check(config, applicant, 'status')['access']
            self.assertEqual(access['harness_id'], pending['harness_id'])
            self.assertEqual(apply_or_check(config, applicant, 'status')['access'], access)
            self.assertEqual(apply_or_check(config, other, 'status'), {'status': 'missing'})
            token_hash = hashlib.sha256(access['relay_token'].encode()).hexdigest()
            with closing(RelayStore(Path(root) / 'relay.db')) as administrator:
                self.assertIsNotNone(administrator.harness_access(token_hash, now))
                self.assertTrue(administrator.revoke_participant_access(request_id, now))
            self.assertIsNone(fixture.store.harness_access(token_hash, now))
            self.assertEqual(apply_or_check(config, applicant, 'status'), {'status': 'missing'})

    def new_invite(self, fixture, expires=None, experiment='synthetic-ecs-test'):
        legacy = json.loads(fixture.access_file.read_text())
        secret, access_id = secrets.token_urlsafe(32), secrets.token_hex(16)
        digest = hashlib.sha256(secret.encode()).hexdigest()
        fixture.store.add_harness_invite(access_id, digest, experiment,
                                         int(time.time()) + 600 if expires is None else expires, 86400)
        return encode_invite(legacy['relay_url'], legacy['ca_pem'], experiment, secret), access_id, secret

    def test_tls_login_issues_once_and_binds_one_identity(self):
        with tempfile.TemporaryDirectory() as root, closing(Fixture(root, participant_access=True)) as fixture:
            code, access_id, _ = self.new_invite(fixture)
            identities = (Identity.generate(), Identity.generate())

            def attempt(identity):
                try:
                    return login(code, identity)
                except LoginError:
                    return None

            with ThreadPoolExecutor(max_workers=2) as pool:
                a, b = list(pool.map(attempt, identities))
            self.assertNotEqual(a is None, b is None)
            access, identity = (a, identities[0]) if a else (b, identities[1])
            self.assertEqual(access['harness_id'], enrollment(identity)['harness_id'])
            self.assertEqual(login(code, identity), access)
            self.assertEqual(len(fixture.store.identities()), 1)
            self.assertTrue(fixture.store.revoke_participant_access(access_id, int(time.time())))
            with self.assertRaisesRegex(LoginError, 'invitation_not_accepted'):
                login(code, identity)
            self.assertIsNone(fixture.store.harness_access(hashlib.sha256(access['relay_token'].encode()).hexdigest(), int(time.time())))

    def test_stale_forged_and_replayed_redeem_are_rejected(self):
        with tempfile.TemporaryDirectory() as root, closing(Fixture(root, participant_access=True)) as fixture:
            code, _, secret = self.new_invite(fixture)
            identity = Identity.generate()
            now = int(time.time())
            payload = {'secret': secret, 'enrollment': enrollment(identity), 'experiment_id': 'synthetic-ecs-test',
                       'nonce': secrets.token_hex(16), 'issued_at': now}
            payload['signature'] = identity.sign(login_signed_payload(hashlib.sha256(secret.encode()).hexdigest(),
                identity.public(), payload['experiment_id'], now, payload['nonce']))
            with self.assertRaises(LoginError):
                redeem(fixture.store, {**payload, 'signature': 'x' * 86}, now)
            with self.assertRaises(LoginError):
                redeem(fixture.store, payload, now + 61)
            self.assertEqual(redeem(fixture.store, payload, now)['harness_id'], enrollment(identity)['harness_id'])
            with self.assertRaises(LoginError):
                redeem(fixture.store, payload, now)
            with self.assertRaisesRegex(LoginError, 'different_experiment'):
                login(code, identity, existing_experiment='another-experiment')
            expired, _, _ = self.new_invite(fixture, expires=now)
            with self.assertRaisesRegex(LoginError, 'invitation_not_accepted'):
                login(expired, identity)

    @unittest.skipIf(os.name == 'nt', 'admin command requires POSIX permissions')
    def test_admin_invite_to_desktop_subprocess_without_printing_code(self):
        with tempfile.TemporaryDirectory() as directory, closing(Fixture(directory, participant_access=True)) as fixture:
            root = Path(directory)
            legacy = json.loads(fixture.access_file.read_text())
            config = root / 'relay.json'
            config.write_text(json.dumps({'database': str(root / 'relay.db')}))
            destination = root / 'user.invite.private.txt'
            command = [sys.executable, 'scripts/issue_ecs_access.py', '--config', str(config), 'invite',
                       '--relay-url', legacy['relay_url'], '--ca-file', str(root / 'cert.pem'),
                       '--experiment-id', legacy['experiment_id'], '--output', str(destination)]
            denied = subprocess.run(command, capture_output=True, timeout=10)
            self.assertNotEqual(denied.returncode, 0)
            self.assertFalse(destination.exists())
            result = subprocess.run(command + ['--approved'], capture_output=True, text=True, check=True, timeout=10)
            code = destination.read_text().strip()
            self.assertEqual(destination.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(code, result.stdout + result.stderr)
            self.assertEqual(json.loads(result.stdout)['status'], 'invited')

            command = [sys.executable, '-m', 'agent_sidecar.desktop']
            def desktop_login(workspace):
                done = subprocess.run(command, input=json.dumps({'mode': 'ecs-login', 'code': code,
                    'data_dir': str(root / workspace)}) + '\n', capture_output=True, text=True, check=True, timeout=15)
                return json.loads(done.stdout)

            first = desktop_login('participant')
            self.assertEqual(first['access']['schema'], 'sidecar-ecs-access/2')
            self.assertEqual(desktop_login('participant'), first)
            self.assertEqual(desktop_login('other'), {'error': 'invitation_not_accepted'})
