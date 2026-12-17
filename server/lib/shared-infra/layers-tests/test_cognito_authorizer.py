"""Unit tests for the Cognito ID-token validation in the shared authorizer layer.

Run: npm run test:authorizer-py  (deps: pip install -r server/lib/shared-infra/layers-tests/requirements.txt)
(needs python-jose[cryptography], boto3 and aws-lambda-powertools, as the layer does).
"""
import json
import os
import sys
import time

os.environ.setdefault('AWS_REGION', 'ap-south-1')
os.environ.setdefault('POWERTOOLS_SERVICE_NAME', 'authorizer-test')
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'layers'))

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from jose import jwk, jwt

from cognito.cognito_authorizer import CognitoAuthorizer, issuer_for, ISSUER_TRUSTED_KEY

POOL = 'ap-south-1_TENANTPOOL'
CLIENT = 'expected-client-id'
OTHER_POOL = 'ap-south-1_OTHERPOOL'
PATH = '/edforge/tenant-idp/'


def _key(kid):
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
    public = jwk.construct(pem.decode(), 'RS256').public_key().to_dict()
    public.update({'kid': kid, 'use': 'sig', 'alg': 'RS256'})
    return pem.decode(), public


PEM, JWK = _key('k1')
OTHER_PEM, OTHER_JWK = _key('k2')


def token(pool=POOL, aud=CLIENT, pem=PEM, kid='k1', exp_in=3600, **extra):
    claims = {
        'iss': issuer_for(pool),
        'aud': aud,
        'sub': 'sub-1',
        'token_use': 'id',
        'exp': int(time.time()) + exp_in,
        'custom:tenantId': 'tenant-1',
        **extra,
    }
    return jwt.encode(claims, pem, algorithm='RS256', headers={'kid': kid})


class FakeSsm:
    def __init__(self, pages=None, fail=False):
        self.pages = pages if pages is not None else [
            {'Parameters': [{'Name': PATH + 'tenant-template-stack-basic', 'Value': json.dumps({'userPoolId': POOL, 'appClientId': CLIENT})}]}
        ]
        self.fail = fail
        self.calls = []

    def get_parameters_by_path(self, **kwargs):
        self.calls.append(kwargs)
        if self.fail:
            raise RuntimeError('AccessDenied')
        index = int(kwargs.get('NextToken') or 0)
        page = dict(self.pages[index])
        if index + 1 < len(self.pages):
            page['NextToken'] = str(index + 1)
        return page


def keys_for(pool):
    return [OTHER_JWK] if pool == OTHER_POOL else [JWK]


def authorizer(ssm=None, fetched=None):
    fetched = fetched if fetched is not None else []

    def fetch(pool):
        fetched.append(pool)
        return keys_for(pool)

    return CognitoAuthorizer(ssm_client=ssm or FakeSsm(), fetch_keys=fetch)


def event(tok, mode='enforce', path=PATH):
    return {'jwtToken': tok, 'idpDetails': {'name': 'Cognito', 'issuerCheck': mode, 'trustedIdpParameterPath': path}}


def test_expected_pool_and_client_pass():
    claims = authorizer().validateJWT(event(token()))
    assert claims and claims['sub'] == 'sub-1'


def test_another_pool_is_refused_before_any_key_fetch_in_enforce():
    fetched = []
    assert authorizer(fetched=fetched).validateJWT(event(token(pool=OTHER_POOL, pem=OTHER_PEM, kid='k2'))) is False
    assert fetched == []


def test_wrong_audience_is_refused_in_enforce():
    assert authorizer().validateJWT(event(token(aud='some-other-client'))) is False


def test_access_token_without_aud_is_refused_in_enforce():
    claims_token = jwt.encode(
        {'iss': issuer_for(POOL), 'client_id': CLIENT, 'token_use': 'access', 'sub': 's', 'exp': int(time.time()) + 60},
        PEM, algorithm='RS256', headers={'kid': 'k1'},
    )
    assert authorizer().validateJWT(event(claims_token)) is False


def test_warn_mode_counts_and_still_validates_the_signature(capsys):
    claims = authorizer().validateJWT(event(token(pool=OTHER_POOL, pem=OTHER_PEM, kid='k2'), mode='warn'))
    assert claims and claims['iss'] == issuer_for(OTHER_POOL)
    metric = [json.loads(l) for l in capsys.readouterr().out.splitlines() if 'AuthorizerIssuerMismatch' in l]
    assert metric and metric[0]['Mode'] == 'warn' and metric[0]['Reason'] == 'unexpected issuer'
    assert metric[0]['_aws']['CloudWatchMetrics'][0]['Dimensions'] == [['Mode'], ['Mode', 'Reason']]


def test_warn_mode_still_refuses_a_bad_signature():
    forged = token(pem=OTHER_PEM, kid='k1')
    assert authorizer().validateJWT(event(forged, mode='warn')) is False


def test_trusted_set_unavailable_fails_closed_in_enforce_and_open_in_warn():
    assert authorizer(ssm=FakeSsm(fail=True)).validateJWT(event(token())) is False
    assert authorizer(ssm=FakeSsm(fail=True)).validateJWT(event(token(), mode='warn'))


def test_an_empty_trusted_set_is_counted_under_its_own_reason(capsys):
    empty = FakeSsm(pages=[{'Parameters': []}])
    assert authorizer(ssm=empty).validateJWT(event(token())) is False
    warned = authorizer(ssm=FakeSsm(pages=[{'Parameters': []}])).validateJWT(event(token(), mode='warn'))
    assert warned and warned[ISSUER_TRUSTED_KEY] is False
    reasons = [json.loads(l)['Reason'] for l in capsys.readouterr().out.splitlines() if 'AuthorizerIssuerMismatch' in l]
    assert reasons == ['trusted identity providers empty', 'trusted identity providers empty']


def test_a_missing_trusted_set_also_emits_one_dimensionless_metric(capsys):
    authorizer(ssm=FakeSsm(pages=[{'Parameters': []}])).validateJWT(event(token(), mode='warn'))
    authorizer(ssm=FakeSsm(fail=True)).validateJWT(event(token(), mode='enforce'))
    authorizer(ssm=FakeSsm()).validateJWT(event(token(pool=OTHER_POOL), mode='warn'))
    lines = [json.loads(l) for l in capsys.readouterr().out.splitlines() if 'AuthorizerIssuerMismatch' in l]
    missing = [l for l in lines if l.get('AuthorizerTrustedSetMissing') == 1]
    assert [l['Reason'] for l in missing] == ['trusted identity providers empty', 'trusted identity providers unavailable']
    for l in missing:
        dims = [m['Dimensions'] for m in l['_aws']['CloudWatchMetrics'] if m['Metrics'][0]['Name'] == 'AuthorizerTrustedSetMissing']
        assert dims == [[[]]]
    assert all('AuthorizerTrustedSetMissing' not in l for l in lines if l['Reason'] == 'unexpected issuer')


def test_issuer_must_be_the_exact_pool_url():
    bad_iss = jwt.encode(
        {'iss': 'https://other.example/' + POOL, 'aud': CLIENT, 'sub': 's', 'token_use': 'id', 'exp': int(time.time()) + 60},
        PEM, algorithm='RS256', headers={'kid': 'k1'},
    )
    assert authorizer().validateJWT(event(bad_iss)) is False


def test_expired_token_is_refused():
    assert authorizer().validateJWT(event(token(exp_in=-10))) is False


def test_trusted_set_is_paged_and_cached():
    ssm = FakeSsm(pages=[
        {'Parameters': [{'Name': PATH + 'a', 'Value': json.dumps({'userPoolId': 'p-a', 'appClientId': 'c-a'})}]},
        {'Parameters': [
            {'Name': PATH + 'b', 'Value': json.dumps({'userPoolId': POOL, 'appClientId': CLIENT})},
            {'Name': PATH + 'broken', 'Value': 'not json'},
        ]},
    ])
    a = authorizer(ssm=ssm)
    assert a.trusted_clients(PATH) == {'p-a': {'c-a'}, POOL: {CLIENT}}
    a.validateJWT(event(token()))
    assert len(ssm.calls) == 2
    assert all(c['Path'] == PATH and c['Recursive'] for c in ssm.calls)


def test_result_says_whether_the_issuer_check_passed():
    trusted = authorizer().validateJWT(event(token()))
    assert trusted[ISSUER_TRUSTED_KEY] is True
    untrusted = authorizer().validateJWT(event(token(pool=OTHER_POOL, pem=OTHER_PEM, kid='k2'), mode='warn'))
    assert untrusted[ISSUER_TRUSTED_KEY] is False
    unavailable = authorizer(ssm=FakeSsm(fail=True)).validateJWT(event(token(), mode='warn'))
    assert unavailable[ISSUER_TRUSTED_KEY] is False


def test_a_token_claim_cannot_set_the_issuer_trusted_flag():
    tok = token(pool=OTHER_POOL, pem=OTHER_PEM, kid='k2', **{ISSUER_TRUSTED_KEY: True})
    claims = authorizer().validateJWT(event(tok, mode='warn'))
    assert claims[ISSUER_TRUSTED_KEY] is False


@pytest.mark.parametrize('mode', ['enforce', 'warn'])
def test_only_id_tokens_for_one_client_are_accepted(mode):
    access = jwt.encode(
        {'iss': issuer_for(POOL), 'client_id': CLIENT, 'token_use': 'access', 'sub': 's', 'exp': int(time.time()) + 60},
        PEM, algorithm='RS256', headers={'kid': 'k1'},
    )
    assert authorizer().validateJWT(event(access, mode=mode)) is False
    assert authorizer().validateJWT(event(token(token_use='access'), mode=mode)) is False
    assert authorizer().validateJWT(event(token(aud=[CLIENT, 'other']), mode=mode)) is False
    no_use = jwt.encode(
        {'iss': issuer_for(POOL), 'aud': CLIENT, 'sub': 's', 'exp': int(time.time()) + 60},
        PEM, algorithm='RS256', headers={'kid': 'k1'},
    )
    assert authorizer().validateJWT(event(no_use, mode=mode)) is False


class Clock:
    def __init__(self, t=1_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


def clocked(ssm):
    clock = Clock()
    a = CognitoAuthorizer(ssm_client=ssm, fetch_keys=lambda pool: keys_for(pool), now=clock)
    return a, clock


def test_a_failed_reload_backs_off_and_serves_the_last_good_set():
    ssm = FakeSsm()
    a, clock = clocked(ssm)
    assert a.trusted_clients(PATH) == {POOL: {CLIENT}}
    ssm.fail = True
    clock.t += 301
    assert a.trusted_clients(PATH) == {POOL: {CLIENT}}
    calls = len(ssm.calls)
    clock.t += 5
    assert a.trusted_clients(PATH) == {POOL: {CLIENT}}
    assert len(ssm.calls) == calls
    clock.t += 15
    a.trusted_clients(PATH)
    assert len(ssm.calls) == calls + 1


def test_the_last_good_set_expires_after_the_staleness_cap():
    ssm = FakeSsm()
    a, clock = clocked(ssm)
    a.trusted_clients(PATH)
    ssm.fail = True
    clock.t += 901
    assert a.trusted_clients(PATH) is None


def test_a_stale_set_fails_closed_in_enforce_and_is_counted_in_warn(capsys):
    ssm = FakeSsm()
    a, clock = clocked(ssm)
    a.trusted_clients(PATH)
    ssm.fail = True
    clock.t += 901
    tok = token()
    assert a.validateJWT(event(tok)) is False
    clock.t += 16
    warned = a.validateJWT(event(tok, mode='warn'))
    assert warned and warned[ISSUER_TRUSTED_KEY] is False
    assert 'trusted identity providers unavailable' in capsys.readouterr().out


def test_a_successful_reload_clears_the_backoff():
    ssm = FakeSsm(fail=True)
    a, clock = clocked(ssm)
    assert a.trusted_clients(PATH) is None
    ssm.fail = False
    clock.t += 16
    assert a.trusted_clients(PATH) == {POOL: {CLIENT}}


def _tenant_pool_ssm(*values):
    return FakeSsm(pages=[{'Parameters': [
        {'Name': PATH + 'p{}'.format(i), 'Value': json.dumps(v)} for i, v in enumerate(values)
    ]}])


@pytest.mark.parametrize('mode', ['enforce', 'warn'])
def test_a_tenant_pool_accepts_its_own_tenant(mode):
    ssm = _tenant_pool_ssm({'userPoolId': POOL, 'appClientId': CLIENT, 'tenantId': 'tenant-1'})
    claims = authorizer(ssm=ssm).validateJWT(event(token(), mode=mode))
    assert claims and claims[ISSUER_TRUSTED_KEY] is True


@pytest.mark.parametrize('mode', ['enforce', 'warn'])
def test_a_tenant_pool_refuses_a_token_claiming_another_tenant_in_either_mode(mode, capsys):
    ssm = _tenant_pool_ssm({'userPoolId': POOL, 'appClientId': CLIENT, 'tenantId': 'tenant-1'})
    assert authorizer(ssm=ssm).validateJWT(event(token(**{'custom:tenantId': 'tenant-2'}), mode=mode)) is False
    assert authorizer(ssm=ssm).validateJWT(event(token(**{'custom:tenantId': None}), mode=mode)) is False
    assert 'tenant not of this pool' in capsys.readouterr().out


def test_a_shared_pool_parameter_without_a_tenant_pins_nothing():
    claims = authorizer().validateJWT(event(token(**{'custom:tenantId': 'tenant-2'})))
    assert claims and claims['custom:tenantId'] == 'tenant-2'


def test_a_pool_named_for_two_tenants_refuses_every_token():
    ssm = _tenant_pool_ssm(
        {'userPoolId': POOL, 'appClientId': CLIENT, 'tenantId': 'tenant-1'},
        {'userPoolId': POOL, 'appClientId': CLIENT, 'tenantId': 'tenant-2'},
    )
    assert authorizer(ssm=ssm).validateJWT(event(token())) is False
    assert authorizer(ssm=ssm).validateJWT(event(token(**{'custom:tenantId': 'tenant-2'}))) is False


def test_an_untrusted_pool_in_warn_is_not_pinned_by_another_pools_tenant():
    ssm = _tenant_pool_ssm({'userPoolId': OTHER_POOL, 'appClientId': 'c-o', 'tenantId': 'tenant-9'})
    claims = authorizer(ssm=ssm).validateJWT(event(token(), mode='warn'))
    assert claims and claims[ISSUER_TRUSTED_KEY] is False


def test_a_tenant_pool_token_for_an_unexpected_client_is_still_pinned_in_warn(capsys):
    ssm = _tenant_pool_ssm({'userPoolId': POOL, 'appClientId': 'another-client', 'tenantId': 'tenant-1'})
    assert authorizer(ssm=ssm).validateJWT(event(token(**{'custom:tenantId': 'tenant-2'}), mode='warn')) is False
    out = capsys.readouterr().out
    assert 'unexpected audience' in out and 'tenant not of this pool' in out
    claims = authorizer(ssm=ssm).validateJWT(event(token(), mode='warn'))
    assert claims and claims[ISSUER_TRUSTED_KEY] is False


@pytest.mark.parametrize('mode', ['enforce', 'warn'])
def test_a_tenant_with_its_own_pool_is_refused_from_any_other_pool(mode, capsys):
    ssm = _tenant_pool_ssm(
        {'userPoolId': POOL, 'appClientId': CLIENT},
        {'userPoolId': OTHER_POOL, 'appClientId': 'c-o', 'tenantId': 'tenant-1'},
    )
    assert authorizer(ssm=ssm).validateJWT(event(token(**{'custom:tenantId': 'tenant-1'}), mode=mode)) is False
    assert 'tenant has its own pool' in capsys.readouterr().out
    claims = authorizer(ssm=ssm).validateJWT(event(token(**{'custom:tenantId': 'tenant-2'}), mode=mode))
    assert claims and claims['custom:tenantId'] == 'tenant-2'


def test_withdrawing_a_tenant_pool_lets_its_tenant_use_the_shared_pool_again():
    ssm = _tenant_pool_ssm({'userPoolId': POOL, 'appClientId': CLIENT})
    claims = authorizer(ssm=ssm).validateJWT(event(token(**{'custom:tenantId': 'tenant-1'})))
    assert claims and claims['custom:tenantId'] == 'tenant-1'


def test_issuer_is_the_aws_cognito_url_when_no_base_url_is_set(monkeypatch):
    monkeypatch.delenv('COGNITO_ISSUER_BASE_URL', raising=False)
    assert issuer_for('pool-1').startswith('https://cognito-idp.')
    assert issuer_for('pool-1').endswith('.amazonaws.com/pool-1')


def test_issuer_follows_a_local_emulator_base_url(monkeypatch):
    monkeypatch.setenv('COGNITO_ISSUER_BASE_URL', 'https://floci:4566/')
    assert issuer_for('pool-1') == 'https://floci:4566/pool-1'


def test_a_non_emulator_base_url_is_ignored(monkeypatch):
    for value in ('https://evil.example.com', 'https://floci.example.com', 'https://localhost.evil.com', 'not a url'):
        monkeypatch.setenv('COGNITO_ISSUER_BASE_URL', value)
        assert issuer_for('pool-1').startswith('https://cognito-idp.')
        assert issuer_for('pool-1').endswith('.amazonaws.com/pool-1')
