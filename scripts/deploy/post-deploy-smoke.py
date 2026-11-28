#!/usr/bin/env python3
"""Read-only post-deploy smoke for the CodeBuild deploy runner (#1586).

  post-deploy-smoke.py --profile <profile> --out <results.json> [--redact-values <file>]
  post-deploy-smoke.py --self-test

Signs the internal test tenant's smoke user in with USER_PASSWORD_AUTH, then
makes GET requests only, one or more per service. Config comes from SSM
SecureStrings under /edforge/<profile>/smoke/ (username, password, client-id,
school-id), written by an admin (DR-P08). Every loaded value and the ID token
are appended to the runner's redact-values file before anything is printed,
and the output carries check names, status codes and counts only.

Signing in fires the tenant pool's PostAuthentication trigger, which records
one login-history row and one login event for the smoke user (accepted on
#1586). The checks themselves never write.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Callable

PARAMS = ("username", "password", "client-id", "school-id")
API_OUTPUT = ("shared-infra-stack", "TenantApiLambdaUrl")

# (name, path template); {school} and {from}/{to} are filled in. GET only.
CHECKS = (
    ("identity: list schools", "/schools"),
    ("identity: school leave", "/schools/{school}/leave?from={from}&to={to}"),
    ("identity: staff attendance", "/schools/{school}/staff-attendance?from={from}&to={to}"),
    ("academics: import mappings", "/academics/schools/{school}/import-mappings"),
    ("finance: agreements", "/finance/schools/{school}/agreements"),
)

Http = Callable[[str, str, dict, bytes | None], tuple[int, bytes]]


def real_http(method: str, url: str, headers: dict, body: bytes | None) -> tuple[int, bytes]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=20) as res:
            return res.status, res.read()
    except urllib.error.HTTPError as err:
        return err.code, err.read()
    except (urllib.error.URLError, TimeoutError) as err:
        return 0, str(type(err).__name__).encode()


def sign_in(http: Http, region: str, client_id: str, username: str, password: str) -> tuple[str | None, str]:
    """Returns (id_token, problem). Unauthenticated Cognito API; no IAM involved."""
    body = json.dumps(
        {"AuthFlow": "USER_PASSWORD_AUTH", "ClientId": client_id, "AuthParameters": {"USERNAME": username, "PASSWORD": password}}
    ).encode()
    status, raw = http(
        "POST",
        f"https://cognito-idp.{region}.amazonaws.com/",
        {"Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "AWSCognitoIdentityProviderService.InitiateAuth"},
        body,
    )
    try:
        data = json.loads(raw or b"{}")
    except json.JSONDecodeError:
        data = {}
    if status != 200:
        return None, f"sign-in failed ({status} {str(data.get('__type', '')).split('#')[-1] or 'error'})"
    if data.get("ChallengeName"):
        return None, f"sign-in needs a {data['ChallengeName']} challenge; the smoke user must sign in with a password alone"
    token = (data.get("AuthenticationResult") or {}).get("IdToken")
    return (token, "") if token else (None, "sign-in returned no ID token")


def run_checks(http: Http, api_base: str, token: str, school: str, today: dt.date) -> list[dict]:
    window = {"from": (today - dt.timedelta(days=6)).isoformat(), "to": today.isoformat()}
    results = []
    for name, template in CHECKS:
        path = template.format(school=urllib.parse.quote(school, safe=""), **window)
        status, raw = http("GET", api_base.rstrip("/") + path, {"Authorization": f"Bearer {token}", "Accept": "application/json"}, None)
        ok = 200 <= status < 300
        detail = ""
        if ok:
            try:
                body = json.loads(raw or b"null")
                if isinstance(body, list):
                    detail = f"items={len(body)}"
                elif isinstance(body, dict):
                    lists = [k for k, v in body.items() if isinstance(v, list)]
                    detail = f"{lists[0]}={len(body[lists[0]])}" if lists else f"keys={len(body)}"
                    if "enabled" in body:
                        detail += f" enabled={str(body['enabled']).lower()}"
            except json.JSONDecodeError:
                ok, detail = False, "non-JSON body"
        results.append({"name": name, "status": status, "ok": ok, "detail": detail})
    return results


def load_params(profile: str) -> dict[str, str]:
    names = [f"/edforge/{profile}/smoke/{p}" for p in PARAMS]
    res = subprocess.run(
        ["aws", "ssm", "get-parameters", "--names", *names, "--with-decryption", "--output", "json"],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        raise RuntimeError("could not read the smoke parameters from SSM")
    found = {p["Name"].rsplit("/", 1)[-1]: p["Value"] for p in json.loads(res.stdout).get("Parameters", [])}
    missing = [p for p in PARAMS if not found.get(p)]
    if missing:
        raise RuntimeError(f"missing smoke parameters: {', '.join(missing)} (an admin seeds /edforge/{profile}/smoke/*)")
    return found


def api_base_url() -> str:
    stack, key = API_OUTPUT
    res = subprocess.run(
        ["aws", "cloudformation", "describe-stacks", "--stack-name", stack,
         "--query", f"Stacks[0].Outputs[?OutputKey=='{key}'].OutputValue", "--output", "text"],
        capture_output=True,
        text=True,
    )
    url = res.stdout.strip()
    if res.returncode != 0 or not url.startswith("https://"):
        raise RuntimeError(f"could not read {key} from {stack}")
    return url


def add_redactions(path: str | None, values: list[str]) -> None:
    if not path:
        return
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    with os.fdopen(fd, "a", encoding="utf-8") as fh:
        for v in values:
            if v and len(v) >= 4:
                fh.write(v + "\n")


def smoke(http: Http, params: dict[str, str], api_base: str, region: str, today: dt.date, redact_path: str | None) -> dict:
    token, problem = sign_in(http, region, params["client-id"], params["username"], params["password"])
    if token:
        add_redactions(redact_path, [token])
    if not token:
        return {"passed": 0, "total": len(CHECKS), "ok": False, "problem": problem, "results": []}
    results = run_checks(http, api_base, token, params["school-id"], today)
    passed = sum(r["ok"] for r in results)
    return {"passed": passed, "total": len(results), "ok": passed == len(results), "problem": "", "results": results}


def print_report(report: dict) -> None:
    print("==> post-deploy smoke (read-only, internal test tenant)", flush=True)
    if report["problem"]:
        print(f"    SMOKE FAIL: {report['problem']}", flush=True)
    for r in report["results"]:
        print(f"    {'pass' if r['ok'] else 'FAIL'}  {r['name']:30s} {r['status']}  {r['detail']}", flush=True)
    print(f"    smoke: {report['passed']}/{report['total']} passed", flush=True)


def self_test() -> int:
    today = dt.date(2026, 11, 28)
    params = {"username": "smoke-user", "password": "pw-not-real", "client-id": "client-x", "school-id": "school-1"}
    calls: list[tuple[str, str]] = []

    def fake(responses: dict[str, tuple[int, object]], auth: tuple[int, object] | None = None) -> Http:
        def http(method: str, url: str, headers: dict, body: bytes | None) -> tuple[int, bytes]:
            calls.append((method, url))
            if "cognito-idp" in url:
                status, payload = auth or (200, {"AuthenticationResult": {"IdToken": "id-token-xyz"}})
                return status, json.dumps(payload).encode()
            for frag, (status, payload) in responses.items():
                if frag in url:
                    return status, json.dumps(payload).encode()
            return 200, b"[]"
        return http

    failed = 0
    good = {"/staff-attendance": (200, {"days": [], "enabled": False}), "/leave": (200, {"items": [], "truncated": False})}
    r = smoke(fake(good), params, "https://api.example/prod/", "ap-south-1", today, None)
    if not (r["ok"] and r["passed"] == len(CHECKS)):
        print(f"FAIL: happy path {r}", file=sys.stderr); failed += 1
    if any(m != "GET" for m, u in calls if "cognito-idp" not in u):
        print("FAIL: a check used a method other than GET", file=sys.stderr); failed += 1
    if not any("from=2026-11-22&to=2026-11-28" in u for _, u in calls):
        print("FAIL: leave/attendance window missing", file=sys.stderr); failed += 1
    if "enabled=false" not in next(x["detail"] for x in r["results"] if "attendance" in x["name"]):
        print("FAIL: enabled flag not reported", file=sys.stderr); failed += 1

    r = smoke(fake({"/finance/": (500, {"message": "boom"})}), params, "https://api.example", "ap-south-1", today, None)
    if r["ok"] or r["passed"] != len(CHECKS) - 1:
        print(f"FAIL: a 500 must fail the smoke {r}", file=sys.stderr); failed += 1

    r = smoke(fake({}, auth=(400, {"__type": "com.amazon#NotAuthorizedException"})), params, "https://api.example", "ap-south-1", today, None)
    if r["ok"] or "NotAuthorizedException" not in r["problem"]:
        print(f"FAIL: bad credentials {r}", file=sys.stderr); failed += 1
    r = smoke(fake({}, auth=(200, {"ChallengeName": "SOFTWARE_TOKEN_MFA"})), params, "https://api.example", "ap-south-1", today, None)
    if r["ok"] or "SOFTWARE_TOKEN_MFA" not in r["problem"]:
        print(f"FAIL: challenge {r}", file=sys.stderr); failed += 1

    import io
    import contextlib
    import tempfile
    with tempfile.TemporaryDirectory() as d:
        redact = os.path.join(d, "redact")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            print_report(smoke(fake(good), params, "https://api.example", "ap-south-1", today, redact))
        out = buf.getvalue()
        if "id-token-xyz" in out or "pw-not-real" in out:
            print("FAIL: a secret reached the output", file=sys.stderr); failed += 1
        if "id-token-xyz" not in open(redact).read() or oct(os.stat(redact).st_mode)[-3:] != "600":
            print("FAIL: token not added to a mode-600 redact file", file=sys.stderr); failed += 1

    if failed:
        return 1
    print("post-deploy-smoke self-test OK (6 cases)")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--profile")
    ap.add_argument("--out")
    ap.add_argument("--redact-values")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    if not args.profile or not args.out:
        ap.error("--profile and --out are required")

    try:
        params = load_params(args.profile)
        add_redactions(args.redact_values, list(params.values()))
        report = smoke(real_http, params, api_base_url(), os.environ.get("AWS_REGION", ""), dt.date.today(), args.redact_values)
    except RuntimeError as err:
        report = {"passed": 0, "total": len(CHECKS), "ok": False, "problem": str(err), "results": []}
    print_report(report)
    fd = os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(
            {
                **{k: report[k] for k in ("passed", "total", "ok", "problem")},
                "failures": [f"{r['name']} ({r['status']})" for r in report["results"] if not r["ok"]],
            },
            fh,
        )
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
