"""The tenant authorizer passes the verified claims analytics reads.

Run: npm run test:authorizer-py  (deps: pip install -r server/lib/shared-infra/layers-tests/requirements.txt)
"""
import importlib
import json
import os
import sys

import pytest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, '..', 'layers'))
sys.path.insert(0, os.path.join(HERE, '..', 'Resources'))

os.environ.setdefault('AWS_REGION', 'ap-south-1')
os.environ.setdefault('AWS_DEFAULT_REGION', 'ap-south-1')
os.environ.setdefault('POWERTOOLS_SERVICE_NAME', 'authorizer-test')
os.environ['IDP_DETAILS'] = json.dumps({'name': 'Cognito', 'trustedIdpParameterPath': '/edforge/tenant-idp/', 'issuerCheck': 'enforce'})

tenant_authorizer = importlib.import_module('tenant_authorizer')

CLAIMS = {
    'sub': 'sub-1',
    'cognito:username': 'user-1',
    'custom:tenantId': 'tenant-1',
    'custom:userRole': 'TenantAdmin',
    'custom:tenantTier': 'basic',
    'email': 'user@example.test',
}


class FakeIdp:
    def __init__(self, result):
        self.result = result

    def validateJWT(self, event):
        return self.result


def call(monkeypatch, result):
    monkeypatch.setattr(tenant_authorizer, 'idp_authorizer_service', FakeIdp(result))
    return tenant_authorizer.lambda_handler(
        {'authorizationToken': 'Bearer x.y.z', 'methodArn': 'arn:aws:execute-api:ap-south-1:000000000000:api123/prod/GET/analytics/x', 'headers': {}},
        None,
    )


def test_context_carries_the_verified_claims(monkeypatch):
    context = call(monkeypatch, dict(CLAIMS))['context']
    assert context['sub'] == 'sub-1'
    assert context['tenantId'] == 'tenant-1'
    assert context['tenantTier'] == 'basic'
    assert context['email'] == 'user@example.test'
    assert context['userRole'] == 'TenantAdmin'
    assert all(isinstance(v, str) for v in context.values())


def test_context_carries_no_aws_credentials(monkeypatch):
    context = call(monkeypatch, dict(CLAIMS))['context']
    for key in ('accesskey', 'secretkey', 'sessiontoken'):
        assert key not in context
    assert not hasattr(tenant_authorizer, 'sts_client')


@pytest.mark.parametrize('tier,expected_tier,expected_path', [
    (None, 'basic', 'basic'),
    ('basic', 'basic', 'basic'),
    ('advanced', 'advanced', 'tenant-1'),
    ('premium', 'premium', 'tenant-1'),
])
def test_response_omits_dead_api_key_plumbing(monkeypatch, tier, expected_tier, expected_path):
    claims = dict(CLAIMS)
    if tier is None:
        del claims['custom:tenantTier']
    else:
        claims['custom:tenantTier'] = tier
    response = call(monkeypatch, claims)
    assert 'usageIdentifierKey' not in response
    assert 'apiKey' not in response['context']
    assert response['context']['tenantTier'] == expected_tier
    assert response['context']['tenantPath'] == expected_path
    assert not hasattr(tenant_authorizer, 'apigateway_client')
    assert not hasattr(tenant_authorizer, 'get_api_key_value')


def test_a_refused_token_is_unauthorized(monkeypatch):
    try:
        call(monkeypatch, False)
    except Exception as e:
        assert str(e) == 'Unauthorized'
    else:
        raise AssertionError('expected Unauthorized')


def test_context_marks_a_trusted_issuer(monkeypatch):
    context = call(monkeypatch, {**CLAIMS, 'edforge:issuerTrusted': True})['context']
    assert context['issuerTrusted'] == 'true'


def test_context_marks_an_untrusted_or_unknown_issuer(monkeypatch):
    assert call(monkeypatch, {**CLAIMS, 'edforge:issuerTrusted': False})['context']['issuerTrusted'] == 'false'
    assert call(monkeypatch, dict(CLAIMS))['context']['issuerTrusted'] == 'false'
    assert call(monkeypatch, {**CLAIMS, 'edforge:issuerTrusted': 'true'})['context']['issuerTrusted'] == 'false'


@pytest.mark.parametrize('missing', ['sub', 'cognito:username', 'custom:tenantId', 'custom:userRole'])
def test_a_token_missing_a_required_claim_is_unauthorized(monkeypatch, missing):
    claims = dict(CLAIMS)
    del claims[missing]
    with pytest.raises(Exception, match='Unauthorized'):
        call(monkeypatch, claims)


def test_logs_carry_no_claims_or_policy(monkeypatch):
    lines = []
    monkeypatch.setattr(tenant_authorizer.logger, 'info', lambda m: lines.append(str(m)))
    monkeypatch.setattr(tenant_authorizer.logger, 'error', lambda m: lines.append(str(m)))
    call(monkeypatch, {**CLAIMS, 'edforge:issuerTrusted': True})
    logged = ' '.join(lines)
    for value in ('sub-1', 'user-1', 'tenant-1', 'user@example.test', '000000000000', 'TenantAdmin'):
        assert value not in logged
    assert "'decision': 'allow'" in logged


def test_policy_allows_every_method_and_path_of_the_stage(monkeypatch):
    # API-B caches this policy for 30 s per token and routes whole prefixes
    # through `{proxy+}` catch-alls, so the policy must cover the whole stage.
    # A path-scoped policy would be reused for other paths and refuse them.
    policy = call(monkeypatch, dict(CLAIMS))['policyDocument']
    statements = policy['Statement']
    assert [s['Effect'] for s in statements] == ['Allow']
    assert statements[0]['Resource'] == ['arn:aws:execute-api:ap-south-1:000000000000:api123/prod/*/*']
