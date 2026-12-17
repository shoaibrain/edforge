from abstract_classes.idp_authorizer_abstract_class import IdpAuthorizerAbstractClass
import json
import os
import boto3
import time
from jose import jwk, jwt
from jose.utils import base64url_decode
import urllib.parse
import urllib.request
from aws_lambda_powertools import Logger

logger = Logger()

region = os.environ.get('AWS_REGION') or boto3.session.Session().region_name

TRUSTED_CACHE_SECONDS = 300
# After a failed load, wait this long before asking SSM again.
FAILURE_BACKOFF_SECONDS = 15
# A previously loaded set is served at most this long after its load.
MAX_STALE_SECONDS = 900
# Set on every validated result, overwriting any same-named token claim.
ISSUER_TRUSTED_KEY = 'edforge:issuerTrusted'
METRIC_NAMESPACE = 'EdForge/Auth'


# Hosts a local emulator serves Cognito from. The override also picks where the
# signing keys come from, so any other host is ignored.
EMULATOR_ISSUER_HOSTS = frozenset({'floci', 'localhost', '127.0.0.1', 'host.docker.internal'})


def _emulator_issuer_base():
    base = os.environ.get('COGNITO_ISSUER_BASE_URL')
    if not base:
        return None
    try:
        host = urllib.parse.urlsplit(base).hostname
    except ValueError:
        host = None
    if host not in EMULATOR_ISSUER_HOSTS:
        logger.warning('Ignoring COGNITO_ISSUER_BASE_URL: host is not a local emulator')
        return None
    return base.rstrip('/')


def issuer_for(user_pool_id):
    base = _emulator_issuer_base()
    if base:
        return '{}/{}'.format(base, user_pool_id)
    return 'https://cognito-idp.{}.amazonaws.com/{}'.format(region, user_pool_id)


def _fetch_jwks(user_pool_id):
    keys_url = issuer_for(user_pool_id) + '/.well-known/jwks.json'
    with urllib.request.urlopen(keys_url) as f:
        response = f.read()
    return json.loads(response.decode('utf-8'))['keys']


TRUSTED_SET_MISSING_METRIC = 'AuthorizerTrustedSetMissing'
# A pool whose parameters name two different tenants: its tokens are refused.
CONFLICTING_TENANT = object()
TRUSTED_SET_MISSING_REASONS = ('trusted identity providers unavailable', 'trusted identity providers empty')


def _emit_metric(name, mode, reason):
    # CloudWatch embedded metric format: one log line, no extra IAM.
    metrics = [{
        'Namespace': METRIC_NAMESPACE,
        'Dimensions': [['Mode'], ['Mode', 'Reason']],
        'Metrics': [{'Name': name, 'Unit': 'Count'}],
    }]
    line = {'Mode': mode, 'Reason': reason, name: 1}
    if reason in TRUSTED_SET_MISSING_REASONS:
        # Dimensionless, so one alarm term covers both reasons in both modes.
        metrics.append({
            'Namespace': METRIC_NAMESPACE,
            'Dimensions': [[]],
            'Metrics': [{'Name': TRUSTED_SET_MISSING_METRIC, 'Unit': 'Count'}],
        })
        line[TRUSTED_SET_MISSING_METRIC] = 1
    print(json.dumps({
        '_aws': {'Timestamp': int(time.time() * 1000), 'CloudWatchMetrics': metrics},
        **line,
    }))


class CognitoAuthorizer(IdpAuthorizerAbstractClass):
    """Validates a Cognito ID token.

    The expected issuers and audiences come from the SSM path named by
    `idpDetails.trustedIdpParameterPath`: one parameter per tenant-template
    stack, each `{"userPoolId": ..., "appClientId": ...}`, plus `"tenantId"` for
    a pool of one tenant's own: a token from such a pool must claim that tenant,
    in either mode. With
    `idpDetails.issuerCheck` = `enforce`, a token whose issuer or audience is
    not one of them is refused before any key is fetched; with `warn` it is
    logged and counted (metric AuthorizerIssuerMismatch) and validated as before.
    Every validated result carries `edforge:issuerTrusted`: True only when the
    trusted-set check passed, whatever the mode.
    """

    def __init__(self, ssm_client=None, fetch_keys=None, now=time.time):
        self._ssm = ssm_client
        self._fetch_keys = fetch_keys or _fetch_jwks
        self._now = now
        self._trusted = None
        self._tenants = {}
        self._trusted_at = 0.0
        self._failed_at = None

    def _ssm_client(self):
        if self._ssm is None:
            self._ssm = boto3.client('ssm', region_name=region)
        return self._ssm

    def _load_trusted(self, path):
        trusted = {}
        tenants = {}
        token = None
        while True:
            kwargs = {'Path': path, 'Recursive': True}
            if token:
                kwargs['NextToken'] = token
            page = self._ssm_client().get_parameters_by_path(**kwargs)
            for p in page.get('Parameters', []):
                try:
                    value = json.loads(p['Value'])
                    pool, client = value['userPoolId'], value['appClientId']
                except (ValueError, KeyError, TypeError):
                    logger.warning('Ignoring malformed trusted IdP parameter {}'.format(p.get('Name')))
                    continue
                trusted.setdefault(pool, set()).add(client)
                tenant = value.get('tenantId')
                if isinstance(tenant, str) and tenant.strip():
                    if tenants.get(pool, tenant.strip()) != tenant.strip():
                        tenants[pool] = CONFLICTING_TENANT
                    else:
                        tenants[pool] = tenant.strip()
            token = page.get('NextToken')
            if not token:
                return trusted, tenants

    def trusted_clients(self, path):
        """Pool id -> expected app client ids; None when no usable set is held.

        A loaded set is reused for TRUSTED_CACHE_SECONDS. A failed reload is
        not retried for FAILURE_BACKOFF_SECONDS, and meanwhile the last good
        set is served until it is MAX_STALE_SECONDS old.
        """
        now = self._now()
        if self._trusted is not None and now - self._trusted_at < TRUSTED_CACHE_SECONDS:
            return self._trusted
        if self._failed_at is None or now - self._failed_at >= FAILURE_BACKOFF_SECONDS:
            try:
                self._trusted, self._tenants = self._load_trusted(path)
                self._trusted_at = now
                self._failed_at = None
                return self._trusted
            except Exception as e:
                self._failed_at = now
                logger.error('Failed to load trusted identity providers: {}'.format(type(e).__name__))
        if self._trusted is not None and now - self._trusted_at < MAX_STALE_SECONDS:
            return self._trusted
        return None

    def validateJWT(self, event):
        try:
            idp = event.get('idpDetails') or {}
            mode = (idp.get('issuerCheck') or 'warn').lower()
            path = idp.get('trustedIdpParameterPath')
            token = event['jwtToken']

            claims = jwt.get_unverified_claims(token)
            # Only ID tokens issued to one client are accepted, in either mode.
            if claims.get('token_use') != 'id' or not isinstance(claims.get('aud'), str):
                logger.info('Token is not an ID token for a single client')
                return False
            issuer = claims.get('iss', '')
            user_pool_id = issuer.rstrip('/').split('/')[-1]

            trusted = self.trusted_clients(path) if path else None
            expected = None
            reason = None
            if trusted is None:
                reason = 'trusted identity providers unavailable'
            elif not trusted:
                reason = 'trusted identity providers empty'
            elif user_pool_id not in trusted or issuer != issuer_for(user_pool_id):
                reason = 'unexpected issuer'
            elif claims.get('aud') not in trusted[user_pool_id]:
                reason = 'unexpected audience'
            else:
                expected = trusted[user_pool_id]

            if reason:
                logger.warning('Token issuer check failed ({}), mode {}'.format(reason, mode))
                _emit_metric('AuthorizerIssuerMismatch', mode, reason)
                if mode == 'enforce':
                    return False
                expected = {claims.get('aud')}

            try:
                keys = self._fetch_keys(user_pool_id)
            except Exception as e:
                logger.error('Failed to fetch JWT keys: {}'.format(str(e)))
                return False

            claims = self.__validateCognitoJWT(token, issuer_for(user_pool_id), expected, keys)
            if claims is False:
                return False
            claims = dict(claims)
            # The signature was checked against this pool's own keys, so the pool is
            # proven whatever the issuer check said; its pin applies in warn mode too.
            pinned = self._tenants.get(user_pool_id)
            if pinned is not None and claims.get('custom:tenantId') != pinned:
                # A pool of one tenant's own (#1785): its issuer names the tenant,
                # so a token claiming another tenant is refused in either mode.
                logger.warning('Token tenant does not match its pool, mode {}'.format(mode))
                _emit_metric('AuthorizerIssuerMismatch', mode, 'tenant not of this pool')
                return False
            claimed = claims.get('custom:tenantId')
            own_pools = [p for p, t in self._tenants.items() if t == claimed] if claimed else []
            if own_pools and user_pool_id not in own_pools:
                # A tenant with a pool of its own signs in only there: its users'
                # old shared-pool accounts must not keep working after the move.
                logger.warning('Token for a tenant with its own pool came from another pool, mode {}'.format(mode))
                _emit_metric('AuthorizerIssuerMismatch', mode, 'tenant has its own pool')
                return False
            claims[ISSUER_TRUSTED_KEY] = reason is None
            return claims

        except Exception as e:
            logger.error(f'JWT validation failed: {str(e)}')
            return False

    def __validateCognitoJWT(self, token, expected_issuer, expected_audiences, keys):
        headers = jwt.get_unverified_headers(token)
        kid = headers['kid']
        key = next((k for k in keys if k.get('kid') == kid), None)
        if key is None:
            logger.info('Public key not found in jwks.json')
            return False
        public_key = jwk.construct(key)
        message, encoded_signature = str(token).rsplit('.', 1)
        decoded_signature = base64url_decode(encoded_signature.encode('utf-8'))
        if not public_key.verify(message.encode("utf8"), decoded_signature):
            logger.info('Signature verification failed')
            return False
        claims = jwt.get_unverified_claims(token)
        if self._now() > claims['exp']:
            logger.info('Token is expired')
            return False
        if claims.get('iss') != expected_issuer:
            logger.info('Token issuer does not match the signing pool')
            return False
        if claims.get('aud') not in expected_audiences:
            logger.info('Token was not issued for this audience')
            return False
        return claims
