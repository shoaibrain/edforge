#!/usr/bin/env python3
"""Posts the deploy receipt (GREEN / RED) for a MODE=deploy runner build (#1586).

  post-receipt.py --results <runner results> --stacks <stacks file> [--smoke <smoke.json>] [--dry-run-out <file>]
  post-receipt.py --self-test

Reads build facts from the environment (PROFILE, CODEBUILD_BUILD_NUMBER,
CODEBUILD_RESOLVED_SOURCE_VERSION, RUNNER_REPOSITORY, RUNNER_CONTROL_ISSUE,
TRIGGER_COMMENT_ID) and the GitHub token from SSM
/edforge/<profile>/runner/github-token. The comment carries the commit, stack
names, step outcomes and smoke check names only: no URLs, ids or values.
GREEN means every planned stack deployed, every health check passed and every
smoke check passed.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.request


def read_results(path: str) -> list[tuple[str, str, int]]:
    rows = []
    if os.path.exists(path):
        for line in open(path, encoding="utf-8"):
            parts = line.split()
            if len(parts) == 3 and parts[2].lstrip("-").isdigit():
                rows.append((parts[0], parts[1], int(parts[2])))
    return rows


def build_receipt(rows: list[tuple[str, str, int]], stacks: list[str], smoke: dict | None, env: dict) -> tuple[str, bool]:
    deploys = {stack: rc for label, stack, rc in rows if label == "deploy"}
    health = [(stack, rc) for label, stack, rc in rows if label == "health"]
    problems = []
    for stack in stacks:
        if stack not in deploys:
            problems.append(f"`{stack}` was not deployed")
        elif deploys[stack] != 0:
            problems.append(f"`{stack}` deploy failed (exit {deploys[stack]})")
    problems += [f"health check `{name}` failed" for name, rc in health if rc != 0]
    if smoke is None:
        problems.append("smoke did not run")
    elif not smoke.get("ok"):
        problems.append(
            f"smoke {smoke.get('passed', 0)}/{smoke.get('total', 0)}"
            + (f": {smoke['problem']}" if smoke.get("problem") else "")
            + (f" (failed: {', '.join(smoke['failures'])})" if smoke.get("failures") else "")
        )
    green = not problems
    sha = env.get("CODEBUILD_RESOLVED_SOURCE_VERSION", "")[:12] or "unknown"
    lines = [
        f"**Deploy receipt: {'GREEN' if green else 'RED'}** · build #{env.get('CODEBUILD_BUILD_NUMBER', '?')} · commit `{sha}`",
        "",
        "- deploy: " + (", ".join(
            f"`{s}` {'ok' if deploys.get(s) == 0 else ('failed' if s in deploys else 'not run')}" for s in stacks
        ) or "none"),
        "- health: " + (", ".join(f"{name} {'ok' if rc == 0 else 'UNHEALTHY'}" for name, rc in health) or "not run"),
        "- smoke (read-only, internal test tenant): "
        + ("not run" if smoke is None else f"{smoke.get('passed', 0)}/{smoke.get('total', 0)} checks passed"),
    ]
    if env.get("TRIGGER_COMMENT_ID"):
        lines.append("- started from a comment on this issue")
    if not green:
        lines += ["", "Problems:"] + [f"- {p}" for p in problems]
    return "\n".join(lines), green


def github_token(profile: str) -> str:
    res = subprocess.run(
        ["aws", "ssm", "get-parameter", "--name", f"/edforge/{profile}/runner/github-token",
         "--with-decryption", "--query", "Parameter.Value", "--output", "text"],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0 or not res.stdout.strip():
        raise RuntimeError("could not read the GitHub token")
    return res.stdout.strip()


def post(repository: str, issue: str, body: str, token: str) -> None:
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repository}/issues/{issue}/comments",
        data=json.dumps({"body": body}).encode(),
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "edforge-deploy-runner",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as res:
        if res.status >= 300:
            raise RuntimeError(f"GitHub answered {res.status}")


def self_test() -> int:
    env = {"CODEBUILD_RESOLVED_SOURCE_VERSION": "a" * 40, "CODEBUILD_BUILD_NUMBER": "12", "TRIGGER_COMMENT_ID": "1"}
    stacks = ["shared-infra-stack", "tenant-template-stack-basic"]
    ok_rows = [("deploy", s, 0) for s in stacks] + [("health", "before-deploy", 0), ("health", "after-tenant", 0)]
    good_smoke = {"passed": 5, "total": 5, "ok": True, "problem": "", "failures": []}
    failed = 0

    body, green = build_receipt(ok_rows, stacks, good_smoke, env)
    if not green or "GREEN" not in body or "5/5" not in body or "`aaaaaaaaaaaa`" not in body:
        print(f"FAIL: green path\n{body}", file=sys.stderr); failed += 1

    bad_smoke = {"passed": 4, "total": 5, "ok": False, "problem": "", "failures": ["finance: agreements (500)"]}
    body, green = build_receipt(ok_rows, stacks, bad_smoke, env)
    if green or "RED" not in body or "finance: agreements (500)" not in body:
        print(f"FAIL: smoke failure\n{body}", file=sys.stderr); failed += 1

    rows = [("deploy", "shared-infra-stack", 0), ("deploy", "tenant-template-stack-basic", 1)]
    body, green = build_receipt(rows, stacks, None, env)
    if green or "deploy failed (exit 1)" not in body or "smoke did not run" not in body:
        print(f"FAIL: deploy failure\n{body}", file=sys.stderr); failed += 1

    body, green = build_receipt([("deploy", "shared-infra-stack", 0)], stacks, good_smoke, env)
    if green or "`tenant-template-stack-basic` was not deployed" not in body:
        print(f"FAIL: missing stack\n{body}", file=sys.stderr); failed += 1

    body, green = build_receipt(ok_rows + [("health", "after-shared", 1)], stacks, good_smoke, env)
    if green or "health check `after-shared` failed" not in body:
        print(f"FAIL: unhealthy\n{body}", file=sys.stderr); failed += 1

    if failed:
        return 1
    print("post-receipt self-test OK (5 cases)")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--results")
    ap.add_argument("--stacks")
    ap.add_argument("--smoke")
    ap.add_argument("--dry-run-out")
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()
    if args.self_test:
        return self_test()
    if not args.results or not args.stacks:
        ap.error("--results and --stacks are required")

    stacks = [s.strip() for s in open(args.stacks, encoding="utf-8") if s.strip()] if os.path.exists(args.stacks) else []
    smoke = json.load(open(args.smoke, encoding="utf-8")) if args.smoke and os.path.exists(args.smoke) else None
    body, green = build_receipt(read_results(args.results), stacks, smoke, dict(os.environ))
    print(body, flush=True)

    if args.dry_run_out:
        with open(args.dry_run_out, "w", encoding="utf-8") as fh:
            fh.write(body)
        return 0
    repository, issue = os.environ.get("RUNNER_REPOSITORY", ""), os.environ.get("RUNNER_CONTROL_ISSUE", "")
    if not repository or not issue.isdigit():
        print("    receipt: no control issue configured; not posted", flush=True)
        return 0
    try:
        post(repository, issue, body, github_token(os.environ.get("PROFILE", "")))
        print(f"    receipt: posted ({'GREEN' if green else 'RED'})", flush=True)
    except Exception as err:  # noqa: BLE001 — a failed receipt must not hide the build result
        print(f"    receipt: NOT posted ({type(err).__name__})", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
