"""Public enrollment and request proofs for ECS Harness credentials."""

import hashlib
import re
import secrets
import time

from .crypto import PublicIdentity, canonical

ENROLLMENT = 'sidecar-harness-enrollment/1'
BOUND_ACCESS = 'sidecar-ecs-access/2'
PROOF_WINDOW = 60
PROOF_HEADER = 'X-Sidecar-Harness-Proof'


def harness_id(agent_id):
    return 'harness:' + agent_id.removeprefix('agent:')


def enrollment(identity):
    return {'schema': ENROLLMENT, 'harness_id': harness_id(identity.agent_id),
            'identity': identity.public().as_dict()}


def enrollment_identity(value):
    if (not isinstance(value, dict) or set(value) != {'schema', 'harness_id', 'identity'}
            or value['schema'] != ENROLLMENT):
        raise ValueError('invalid Harness enrollment')
    public = value['identity']
    if (not isinstance(public, dict) or set(public) != {'agent_id', 'signing_key', 'encryption_key', 'proof'}
            or any(not isinstance(v, str) for v in public.values())
            or not re.fullmatch(r'[A-Za-z0-9_-]{43}', public['signing_key'])
            or not re.fullmatch(r'[A-Za-z0-9_-]{43}', public['encryption_key'])
            or not re.fullmatch(r'[A-Za-z0-9_-]{86}', public['proof'])):
        raise ValueError('invalid public Harness identity')
    identity = PublicIdentity.from_dict(public)
    if value['harness_id'] != harness_id(identity.agent_id):
        raise ValueError('Harness ID does not match the public identity')
    return identity


def proof_payload(token_hash, agent_id, method, path, body, timestamp, nonce):
    return canonical(['sidecar-harness-proof/1', token_hash, agent_id, method, path,
                      hashlib.sha256(body).hexdigest(), timestamp, nonce])


def request_proof(token_hash, identity, method, path, body):
    timestamp, nonce = int(time.time()), secrets.token_hex(16)
    signature = identity.sign(proof_payload(token_hash, identity.agent_id, method, path, body, timestamp, nonce))
    return f'{timestamp}.{nonce}.{signature}'
