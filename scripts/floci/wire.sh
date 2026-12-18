#!/usr/bin/env bash
# Post-deploy wiring for Floci. Each block works around one documented gap
# (scripts/floci/README.md); none of it applies to a real AWS account.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=./env.sh
source "$HERE/env.sh"

set_env() { # function, key, value
  aws lambda get-function-configuration --function-name "$1" --query Environment.Variables --output json |
    python3 -c "import json,sys; d=json.load(sys.stdin) or {}; d[sys.argv[1]]=sys.argv[2]; print(json.dumps({'Variables':d}))" "$2" "$3" > /tmp/floci-env.json
  aws lambda update-function-configuration --function-name "$1" --environment file:///tmp/floci-env.json >/dev/null
}

# 1. Tenant API authorizer and services: trust the issuer Floci puts in tokens.
AUTH_FN=$(aws lambda list-functions --query "Functions[?contains(FunctionName,'AuthorizerFunction')].FunctionName" --output text)
for f in "$AUTH_FN" edforge-identity-basic-api edforge-academics-basic-api edforge-finance-basic-api; do
  set_env "$f" COGNITO_ISSUER_BASE_URL "$FLOCI_ISSUER_BASE"
done

# 2. Control-plane HTTP API JWT authorizer: SBT hardcodes the AWS issuer.
CP_API=$(aws apigatewayv2 get-apis --query "Items[?Name=='controlPlaneAPI'].ApiId" --output text)
for a in $(aws apigatewayv2 get-authorizers --api-id "$CP_API" --query "Items[].AuthorizerId" --output text); do
  iss=$(aws apigatewayv2 get-authorizer --api-id "$CP_API" --authorizer-id "$a" --query JwtConfiguration.Issuer --output text)
  aud=$(aws apigatewayv2 get-authorizer --api-id "$CP_API" --authorizer-id "$a" --query JwtConfiguration.Audience --output text | tr '\t' ',')
  aws apigatewayv2 update-authorizer --api-id "$CP_API" --authorizer-id "$a" \
    --jwt-configuration "Issuer=$FLOCI_ISSUER_BASE/${iss##*/},Audience=$aud" >/dev/null
done

# 3. Tenant REST API: Floci drops the stage's variables and does not substitute
#    ${stageVariables.authorizerFn} in the authorizer URI.
API=$(aws apigateway get-rest-apis --query "items[0].id" --output text)
ops="op=replace,path=/variables/authorizerFn,value=$AUTH_FN"
for s in identity academics finance; do ops="$ops op=replace,path=/variables/${s}Fn,value=edforge-$s-basic-api"; done
aws apigateway update-stage --rest-api-id "$API" --stage-name local --patch-operations $ops >/dev/null
AUTHZ=$(aws apigateway get-authorizers --rest-api-id "$API" --query "items[0].id" --output text)
aws apigateway update-authorizer --rest-api-id "$API" --authorizer-id "$AUTHZ" --patch-operations \
  "op=replace,path=/authorizerUri,value=arn:aws:apigateway:$AWS_REGION:lambda:path/2015-03-31/functions/arn:aws:lambda:$AWS_REGION:$CDK_DEFAULT_ACCOUNT:function:$AUTH_FN/invocations" >/dev/null

# 4. SBT's Python functions use AWS's public Powertools layer, whose content
#    Floci cannot fetch. Publish a local copy and point those functions at it.
PT="$FLOCI_STATE/powertools"
if [[ ! -f "$PT/layer.zip" ]]; then
  rm -rf "$PT" && mkdir -p "$PT"
  docker run --rm -v "$PT:/out" python:3.13-slim sh -c \
    'pip install -q --target /out/python "aws-lambda-powertools[all]" && cd /out && python -c "import shutil; shutil.make_archive(\"layer\", \"zip\", \".\", \"python\")"'
fi
LV=$(aws lambda publish-layer-version --layer-name local-powertools-python --zip-file "fileb://$PT/layer.zip" --query LayerVersionArn --output text)
for f in $(aws lambda list-functions --query "Functions[?Layers && contains(to_string(Layers),'AWSLambdaPowertools')].FunctionName" --output text); do
  layers=$(aws lambda get-function-configuration --function-name "$f" --query "Layers[].Arn" --output text | tr '\t' '\n' | sed -E "s#.*AWSLambdaPowertools.*#$LV#" | tr '\n' ' ')
  # shellcheck disable=SC2086
  aws lambda update-function-configuration --function-name "$f" --layers $layers >/dev/null
done

echo "tenant API:        $FLOCI_URL/restapis/$API/local/_user_request_"
echo "control-plane API: $FLOCI_URL (Host: $CP_API.execute-api.localhost.floci.io)"
