from contextlib import ExitStack, closing
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener

from agent_sidecar.online_desktop import load_access
from agent_sidecar.crypto import Identity
from agent_sidecar.harness_access import PROOF_HEADER, PROOF_WINDOW, enrollment, proof_payload, request_proof
from scripts.ecs_toy_fixture import Fixture

spec = importlib.util.spec_from_file_location('ecs_relay', Path(__file__).parents[1] / 'scripts/ecs_relay.py')
ecs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ecs)


@unittest.skipIf(os.name == 'nt', 'ECS server requires POSIX ownership and permissions; Windows is a client target')
class EcsRelayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.token = self.root / 'token'
        self.token.write_text('x' * 48)
        self.token.chmod(0o600)
        self.key = self.root / 'key'
        self.key.write_text('test fixture')
        self.key.chmod(0o600)
        self.config = {'host': '127.0.0.1', 'port': 8787, 'database': str(self.root / 'relay.db'),
                       'tls_cert': str(self.root / 'cert'), 'tls_key': str(self.key),
                       'token_file': str(self.token), 'rate_limit_per_minute': 1000}
        self.path = self.root / 'config.json'

    def tearDown(self):
        self.tmp.cleanup()

    def load(self):
        self.path.write_text(json.dumps(self.config))
        return ecs.load_config(self.path)

    def test_requires_tls_pair_and_does_not_return_token_in_configuration(self):
        with patch.object(ecs.ssl, 'SSLContext') as factory:
            value, token, context = self.load()
            self.assertEqual(token, 'x' * 48)
            self.assertNotIn(token, json.dumps(value))
            self.assertEqual(context.minimum_version, ecs.ssl.TLSVersion.TLSv1_2)
            context.load_cert_chain.assert_called_once()

    def test_missing_tls_or_empty_token_fails_closed(self):
        del self.config['tls_cert']
        with self.assertRaises(ValueError):
            self.load()
        self.config['tls_cert'] = str(self.root / 'cert')
        self.token.write_text('')
        with self.assertRaises(ValueError):
            self.load()

    @unittest.skipIf(os.name == 'nt', 'POSIX deployment permissions')
    def test_rejects_world_readable_token_and_symlink(self):
        self.token.chmod(0o644)
        with self.assertRaises(ValueError):
            self.load()
        self.token.chmod(0o600)
        link = self.root / 'link'
        link.symlink_to(self.token)
        self.config['token_file'] = str(link)
        with self.assertRaises(ValueError):
            self.load()

    def test_rejects_unbounded_rate_and_relative_database(self):
        self.config['rate_limit_per_minute'] = 0
        with self.assertRaises(ValueError):
            self.load()
        self.config['rate_limit_per_minute'] = 1000
        self.config['database'] = 'relative.db'
        with self.assertRaises(ValueError):
            self.load()


@unittest.skipIf(os.name == 'nt', 'ECS issuance requires POSIX ownership and permissions')
class EcsAccessTests(unittest.TestCase):
    def test_approved_issuance_and_revocation_over_tls(self):
        with ExitStack() as resources:
            root = Path(resources.enter_context(tempfile.TemporaryDirectory()))
            fixture = resources.enter_context(closing(Fixture(root, participant_access=True)))
            legacy = load_access(fixture.access_file)
            config = root / 'relay.json'
            config.write_text(json.dumps({'database': str(root / 'relay.db')}))
            script = Path(__file__).resolve().parents[1] / 'scripts' / 'issue_ecs_access.py'
            a, b = Identity.generate(), Identity.generate()
            registration = root / 'harness-enrollment.json'
            registration.write_text(json.dumps(enrollment(a)))

            def run(*args):
                return subprocess.run([sys.executable, str(script), '--config', str(config), *args],
                                      capture_output=True, text=True, timeout=10)

            def issue(path, *flags, enrollment_path=registration):
                return run('issue', '--relay-url', legacy['relay_url'], '--ca-file', str(root / 'cert.pem'),
                           '--experiment-id', legacy['experiment_id'], '--output', str(path),
                           '--enrollment', str(enrollment_path), *flags)

            alice, bob = (root / (name + '.private.json') for name in ('alice', 'bob'))
            self.assertNotEqual(issue(alice).returncode, 0)
            self.assertFalse(alice.exists())
            public = root / 'public'
            public.mkdir(mode=0o755)
            public.chmod(0o755)
            self.assertNotEqual(issue(public / alice.name, '--approved').returncode, 0)
            alice.symlink_to(public / alice.name)
            self.assertNotEqual(issue(alice, '--approved').returncode, 0)
            self.assertTrue(alice.is_symlink())
            alice.unlink()
            forged = root / 'forged.json'
            forged.write_text(json.dumps({**enrollment(a), 'identity': {
                **enrollment(a)['identity'], 'proof': enrollment(b)['identity']['proof']}}))
            self.assertNotEqual(issue(alice, '--approved', enrollment_path=forged).returncode, 0)
            registration_b = root / 'harness-b.json'
            registration_b.write_text(json.dumps(enrollment(b)))
            issued_a, issued_b = issue(alice, '--approved'), issue(bob, '--approved', enrollment_path=registration_b)
            self.assertEqual(issued_a.returncode, 0, issued_a.stderr)
            self.assertEqual(issued_b.returncode, 0, issued_b.stderr)
            self.assertEqual(stat.S_IMODE(alice.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(bob.stat().st_mode), 0o600)
            token_a, token_b = (load_access(path)['relay_token'] for path in (alice, bob))
            self.assertEqual(load_access(alice)['harness_id'], enrollment(a)['harness_id'])
            self.assertEqual(len({token_a, token_b, legacy['relay_token']}), 3)
            self.assertFalse(any(token in issued_a.stdout + issued_b.stdout for token in (token_a, token_b)))
            self.assertNotEqual(issue(alice, '--approved').returncode, 0)
            self.assertEqual(load_access(alice)['relay_token'], token_a)

            context = ssl.create_default_context(cadata=legacy['ca_pem'])
            opener = build_opener(ProxyHandler({}), HTTPSHandler(context=context))

            def status(token, identity=None, *, path='/v1/agents', raw=None, proof=None):
                headers = {'X-Relay-Token': token} if token else {}
                method = 'GET' if raw is None else 'POST'
                if identity:
                    proof = request_proof(hashlib.sha256(token.encode()).hexdigest(), identity, method, path, raw or b'')
                if proof:
                    headers[PROOF_HEADER] = proof
                request = Request(legacy['relay_url'] + path, headers=headers, data=raw, method=method)
                try:
                    with opener.open(request, timeout=5) as response:
                        return response.status
                except HTTPError as error:
                    error.close()
                    return error.code

            self.assertEqual(status(''), 401)
            self.assertEqual(status(secrets.token_urlsafe(48)), 401)
            self.assertEqual(status(legacy['relay_token']), 200)
            self.assertEqual(status(token_a), 401)
            self.assertEqual(status(token_a, b), 401)
            self.assertEqual(status(token_a, a, raw=json.dumps(b.public().as_dict()).encode()), 403)
            self.assertEqual(status(token_a, a, raw=json.dumps(a.public().as_dict()).encode()), 201)
            self.assertEqual(status(token_a, a), 200)
            self.assertEqual(status(token_b, b), 200)
            token_hash = hashlib.sha256(token_a.encode()).hexdigest()
            proof = request_proof(token_hash, a, 'GET', '/v1/agents', b'')
            self.assertEqual(status(token_a, proof=proof, path='/v1/agents?limit=2'), 401)
            self.assertEqual(status(token_a, proof=proof), 200)
            self.assertEqual(status(token_a, proof=proof), 401)
            ts, nonce = int(time.time()) - PROOF_WINDOW - 2, secrets.token_hex(16)
            signature = a.sign(proof_payload(token_hash, a.agent_id, 'GET', '/v1/agents', b'', ts, nonce))
            self.assertEqual(status(token_a, proof=f'{ts}.{nonce}.{signature}'), 401)
            access_a = json.loads(issued_a.stdout)
            with fixture.store.lock:
                stored = fixture.store.db.execute('SELECT token_hash FROM relay_harness_access WHERE access_id = ?',
                                                  (access_a['access_id'],)).fetchone()
            self.assertEqual(stored['token_hash'], token_hash)
            self.assertFalse(fixture.store.participant_access_active(token_hash, int(time.time())))
            self.assertEqual(run('revoke', access_a['access_id']).returncode, 0)
            self.assertEqual(status(token_a, a), 401)
            self.assertEqual(status(token_b, b), 200)
            existing = secrets.token_urlsafe(48)
            fixture.store.add_participant_access('existing', hashlib.sha256(existing.encode()).hexdigest(), int(time.time()) + 60)
            self.assertEqual(status(existing), 200)
            expired = secrets.token_urlsafe(48)
            fixture.store.add_harness_access('expired', hashlib.sha256(expired.encode()).hexdigest(), int(time.time()), a.public())
            self.assertEqual(status(expired, a), 401)
