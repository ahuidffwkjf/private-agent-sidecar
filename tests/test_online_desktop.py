import json
import hashlib
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from scripts.ecs_toy_fixture import Fixture
from agent_sidecar.online_desktop import OnlineDesktopRuntime, load_access
from agent_sidecar.harness_access import BOUND_ACCESS, enrollment_identity


class OnlineDesktopTests(unittest.TestCase):
    def test_bound_access_preserves_harness_on_restart_and_renewal(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            root = Path(directory)
            fixture = Fixture(root, participant_access=True)
            workspace, runtime = root / 'user', None
            try:
                def export():
                    result = subprocess.run([sys.executable, '-m', 'agent_sidecar.desktop'],
                        input=json.dumps({'mode': 'ecs-enrollment', 'data_dir': str(workspace)}) + '\n',
                        capture_output=True, text=True, check=True, timeout=10)
                    return json.loads(result.stdout)

                registration = export()
                identity = enrollment_identity(registration)
                self.assertEqual(set(registration['identity']), {'agent_id', 'signing_key', 'encryption_key', 'proof'})
                legacy = load_access(fixture.access_file)

                def renew():
                    token = secrets.token_urlsafe(48)
                    fixture.store.add_harness_access(secrets.token_hex(16), hashlib.sha256(token.encode()).hexdigest(),
                                                     int(time.time()) + 60, identity)
                    bound = root / 'bound.private.json'
                    bound.write_text(json.dumps({**legacy, 'schema': BOUND_ACCESS, 'relay_token': token,
                                                 'harness_id': registration['harness_id']}))
                    return bound

                access = renew()
                with self.assertRaisesRegex(ValueError, 'different local Harness'):
                    OnlineDesktopRuntime(root / 'wrong-workspace', secrets.token_hex(32), access)
                for attempt in range(2):
                    if attempt:
                        access = renew()
                    runtime = OnlineDesktopRuntime(workspace, secrets.token_hex(32), access)
                    runtime.start()
                    self.assertIn(identity, runtime.sidecar.relay.identities())
                    self.assertEqual(runtime.sidecar.identity.agent_id, identity.agent_id)
                    runtime.sidecar.toy.configure_profile('Bound Harness test', True)
                    self.assertTrue(runtime.sidecar.toy.profile()['research']['consent_active'])
                    runtime.close()
                    runtime = None
                self.assertEqual(export(), registration)
            finally:
                if runtime:
                    runtime.close()
                fixture.close()

    def test_single_user_tls_runtime_restores_identity_and_requires_consent(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            root = Path(directory)
            fixture = Fixture(root)
            runtime = None
            try:
                session = secrets.token_hex(32)
                runtime = OnlineDesktopRuntime(root / 'user', session, fixture.access_file)
                origin = runtime.start()
                identity = runtime.sidecar.identity.agent_id
                with self.assertRaises(HTTPError) as caught:
                    urlopen(origin + '/v1/identity')
                self.assertEqual(caught.exception.code, 401)
                caught.exception.close()
                headers = {'Cookie': 'sidecar_desktop_session=' + session}
                with urlopen(Request(origin + '/v1/online/status', headers=headers)) as response:
                    self.assertEqual(json.load(response)['mode'], 'ecs')
                self.assertFalse(runtime.sidecar.toy.research.status()['consent_active'])
                runtime.close()
                runtime = OnlineDesktopRuntime(root / 'user', secrets.token_hex(32), fixture.access_file)
                runtime.start()
                self.assertEqual(runtime.sidecar.identity.agent_id, identity)
                self.assertEqual(runtime.sidecar.direct_endpoint, '')
            finally:
                if runtime:
                    runtime.close()
                fixture.close()

    def test_access_file_rejects_plaintext_and_embedded_credentials(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            fixture = Fixture(root)
            try:
                value = json.loads(fixture.access_file.read_text())
                for url in ['http://127.0.0.1:8787', 'https://user:pass@example.com:8787', 'https://example.com:8787/?secret=bad']:
                    value['relay_url'] = url
                    fixture.access_file.write_text(json.dumps(value))
                    with self.assertRaises(ValueError):
                        load_access(fixture.access_file)
            finally:
                fixture.close()
