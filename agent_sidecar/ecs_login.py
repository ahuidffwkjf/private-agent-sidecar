"""Invitation login for administrator-approved ECS Harness workspaces."""
import hashlib
import hmac
import json
import re
import secrets
import ssl
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener

from .client import NoRelayRedirect
from .crypto import b64d, b64e, canonical, verify_signature
from .harness_access import BOUND_ACCESS, PROOF_WINDOW, enrollment, enrollment_identity, harness_id

LOGIN_PATH = '/v1/ecs/login'
APPLICATION_PATH = '/v1/ecs/application'
DEFAULT_EXPERIMENT = 'ecs-toy-20261124'
PREFIX = 'sidecar-invite-v1.'
MAX_CODE = 32768
MAX_RESPONSE = 32768
INVITE_SECRET = re.compile(r'[A-Za-z0-9_-]{43}')


class LoginError(ValueError):
    pass


def encode_invite(url, ca, experiment, secret):
    code = PREFIX + b64e(canonical({'relay_url': url, 'ca_pem': ca, 'experiment_id': experiment, 'secret': secret}))
    decode_invite(code)
    return code


def decode_invite(code):
    from .online_desktop import validate_access
    if not isinstance(code, str) or len(code) > MAX_CODE or not code.startswith(PREFIX):
        raise LoginError('invalid_invitation')
    encoded = code[len(PREFIX):]
    try:
        if not re.fullmatch(r'[A-Za-z0-9_-]+', encoded):
            raise ValueError()
        value = json.loads(b64d(encoded))
        if not isinstance(value, dict) or set(value) != {'relay_url', 'ca_pem', 'experiment_id', 'secret'}:
            raise ValueError()
        if not isinstance(value['secret'], str) or not INVITE_SECRET.fullmatch(value['secret']):
            raise ValueError()
        validate_access({'schema': 'sidecar-ecs-access/1', 'relay_url': value['relay_url'], 'ca_pem': value['ca_pem'],
                         'experiment_id': value['experiment_id'], 'relay_token': value['secret']})
        return value
    except (ValueError, TypeError, AttributeError, ssl.SSLError) as exc:
        raise LoginError('invalid_invitation') from exc


def login_signed_payload(invite_hash, public, experiment, issued_at, nonce):
    return canonical(['sidecar-ecs-login/1', invite_hash, public.as_dict(), experiment, issued_at, nonce])


def redeem(store, value, now=None):
    from cryptography.exceptions import InvalidSignature
    now = int(time.time()) if now is None else now
    try:
        if set(value) != {'secret', 'enrollment', 'experiment_id', 'issued_at', 'nonce', 'signature'}:
            raise ValueError()
        secret, experiment, stamp, nonce, signature = (value[key] for key in
            ('secret', 'experiment_id', 'issued_at', 'nonce', 'signature'))
        if (not INVITE_SECRET.fullmatch(secret) or not 1 <= len(experiment) <= 100 or not isinstance(experiment, str)
                or type(stamp) is not int or abs(now - stamp) > PROOF_WINDOW
                or not re.fullmatch(r'[a-f0-9]{32}', nonce) or not re.fullmatch(r'[A-Za-z0-9_-]{86}', signature)):
            raise ValueError()
        identity = enrollment_identity(value['enrollment'])
        invite_hash = hashlib.sha256(secret.encode('ascii')).hexdigest()
        if not verify_signature(identity.signing_key, signature, login_signed_payload(invite_hash, identity, experiment, stamp, nonce)):
            raise ValueError()
    except (KeyError, ValueError, TypeError, InvalidSignature) as exc:
        raise LoginError('invitation_not_accepted') from exc

    # A retry by the same key returns the same credential without keeping plaintext on the server.
    token = b64e(hmac.digest(secret.encode('ascii'), canonical(['sidecar-ecs-invite-token/1', identity.as_dict(), experiment]), 'sha384'))
    token_hash = hashlib.sha256(token.encode('ascii')).hexdigest()
    if not store.redeem_harness_invite(invite_hash, experiment, identity, token_hash, nonce, stamp + PROOF_WINDOW + 1, now):
        raise LoginError('invitation_not_accepted')
    return {'schema': BOUND_ACCESS, 'relay_token': token, 'harness_id': harness_id(identity.agent_id),
            'experiment_id': experiment}


def post(config, path, payload, rejection):
    opener = build_opener(NoRelayRedirect(), ProxyHandler({}),
                          HTTPSHandler(context=ssl.create_default_context(cadata=config['ca_pem'])))
    request = Request(config['relay_url'] + path, data=canonical(payload), headers={'Content-Type': 'application/json'})
    try:
        with opener.open(request, timeout=10) as response:
            raw = response.read(MAX_RESPONSE + 1)
    except HTTPError as exc:
        exc.close()
        reason = {401: rejection, 404: 'relay_upgrade_required', 429: 'try_later'}.get(exc.code, 'relay_unavailable')
        raise LoginError(reason) from None
    except (OSError, URLError):
        raise LoginError('relay_unavailable') from None
    try:
        if len(raw) > MAX_RESPONSE:
            raise ValueError()
        return json.loads(raw)
    except (ValueError, TypeError):
        raise LoginError('invalid_relay_response') from None


def validated_bundle(result, config, identity):
    from .online_desktop import validate_access
    try:
        if (set(result) != {'schema', 'relay_token', 'harness_id', 'experiment_id'} or result['schema'] != BOUND_ACCESS
                or result['harness_id'] != harness_id(identity.agent_id) or result['experiment_id'] != config['experiment_id']):
            raise ValueError()
        return validate_access({**result, 'relay_url': config['relay_url'], 'ca_pem': config['ca_pem']})
    except (ValueError, TypeError, KeyError):
        raise LoginError('invalid_relay_response') from None


def login(code, identity, *, existing_experiment=None):
    invite = decode_invite(code)
    secret, experiment = invite['secret'], invite['experiment_id']
    if existing_experiment is not None and experiment != existing_experiment:
        raise LoginError('different_experiment')
    stamp, nonce = int(time.time()), secrets.token_hex(16)
    payload = {'secret': secret, 'enrollment': enrollment(identity), 'experiment_id': experiment,
               'issued_at': stamp, 'nonce': nonce,
               'signature': identity.sign(login_signed_payload(hashlib.sha256(secret.encode('ascii')).hexdigest(),
                                                                identity.public(), experiment, stamp, nonce))}
    return validated_bundle(post(invite, LOGIN_PATH, payload, 'invitation_not_accepted'), invite, identity)


def application_payload(value):
    return canonical(['sidecar-ecs-application/1', {key: item for key, item in value.items() if key != 'signature'}])


def handle_application(store, value, experiment, now=None):
    from cryptography.exceptions import InvalidSignature
    now = int(time.time()) if now is None else now
    try:
        if (not isinstance(value, dict) or set(value) != {'action', 'enrollment', 'experiment_id', 'issued_at', 'nonce', 'signature'}
                or value['action'] not in ('apply', 'status') or value['experiment_id'] != experiment
                or type(value['issued_at']) is not int or abs(now - value['issued_at']) > PROOF_WINDOW
                or not re.fullmatch(r'[a-f0-9]{32}', value['nonce'])
                or not re.fullmatch(r'[A-Za-z0-9_-]{86}', value['signature'])):
            raise ValueError()
        identity = enrollment_identity(value['enrollment'])
        if not verify_signature(identity.signing_key, value['signature'], application_payload(value)):
            raise ValueError()
    except (ValueError, TypeError, InvalidSignature) as exc:
        raise LoginError('application_not_accepted') from exc

    return store.harness_application(identity, value['action'], experiment, value['nonce'],
                                     value['issued_at'] + PROOF_WINDOW + 1, now)


def apply_or_check(config, identity, action):
    value = {'action': action, 'enrollment': enrollment(identity), 'experiment_id': config['experiment_id'],
             'issued_at': int(time.time()), 'nonce': secrets.token_hex(16)}
    value['signature'] = identity.sign(application_payload(value))
    result = post(config, APPLICATION_PATH, value, 'application_not_accepted')
    if not isinstance(result, dict):
        raise LoginError('invalid_relay_response')
    if result.get('status') == 'approved':
        return {'access': validated_bundle(result.get('access'), config, identity)}
    if result.get('status') == 'missing':
        return {'status': 'missing'}
    request_id = result.get('request_id')
    if result.get('status') == 'pending' and isinstance(request_id, str) and re.fullmatch(r'[a-f0-9]{32}', request_id):
        return {'status': 'pending', 'request_id': request_id, 'harness_id': harness_id(identity.agent_id)}
    raise LoginError('invalid_relay_response')
