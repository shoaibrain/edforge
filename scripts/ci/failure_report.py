#!/usr/bin/env python3
"""Final CI step: report failing gates, and fail the build if any gate failed.

Reads <dir>/<gate>.rc and <dir>/<gate>.log written by scripts/ci/gate-capture.sh. For each
failing gate it takes the redacted tail of the log and, when a GitHub token and a pull
request number are available, posts (or updates) one comment on the pull request, so
agents that hold no Google Cloud login can read why a build failed.

Env: CI_CAPTURE_DIR (default /workspace/ci), PR_NUMBER, REPO (owner/name), COMMIT_SHA, BUILD_ID,
GH_TOKEN (else the secret edforge-ci-github-token is read with gcloud when gcloud exists).
No token, no pull request number or a GitHub error never changes the verdict; the build
still fails on a failing gate and the tail is printed to the build log.
Exit: 0 all gates passed, 1 a gate failed, 2 nothing was captured.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request

TAIL_LINES = 60
MAX_CHARS = 3500
MAX_COMMENT_CHARS = 9000
MARKER = "<!-- ci-gate-failures -->"

_REDACTIONS = [
    (re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]"), ""),
    (re.compile(r"arn:aws(?:-[a-z0-9-]+)?:[^\s`\"')]+", re.I), "[redacted-arn]"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[redacted-email]"),
    (re.compile(r"\b\d{12}\b"), "[redacted-account]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.?[A-Za-z0-9_-]*"), "[redacted-jwt]"),
    (re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I), "[redacted-uuid]"),
    (re.compile(r"\b[a-z0-9.-]+\.(?:amazonaws\.com|amazoncognito\.com|cloudfront\.net)\b", re.I), "[redacted-host]"),
    (re.compile(r"\b(?!www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.edforge\.app\b", re.I), "[redacted-host]"),
    (re.compile(r"\b[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]{6,}\b"), "[redacted-pool-id]"),
    (re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"), "[redacted-key]"),
    (re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b"), "[redacted-token]"),
    (re.compile(r"(?i)\bbearer\s+[^\s\"']+"), "Bearer [redacted]"),
    (re.compile(r"(?i)\b(token|password|secret|authorization)([\"'=: ]+)(?!\[redacted)[^\s\"']{6,}"), r"\1\2[redacted]"),
    (re.compile(r"\b[A-Za-z0-9+/_=-]{40,}\b"), "[redacted-long-string]"),
]
_NON_PRINTABLE = re.compile(r"[^\x09\x0a\x20-\x7e]")


def redact(text: str) -> str:
    for pattern, repl in _REDACTIONS:
        text = pattern.sub(repl, text)
    return _NON_PRINTABLE.sub("", text)


def tail(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()[-TAIL_LINES:]
    except OSError:
        return "(no log captured)"
    text = redact("\n".join(lines))
    return text[-MAX_CHARS:]


def collect(directory: str):
    gates = []
    for name in sorted(os.listdir(directory)) if os.path.isdir(directory) else []:
        if not name.endswith(".rc"):
            continue
        gate = name[:-3]
        try:
            rc = int(open(os.path.join(directory, name)).read().strip() or "1")
        except (OSError, ValueError):
            rc = 1
        gates.append((gate, rc))
    return gates


def build_comment(failed, sha: str, build_id: str) -> str:
    lines = [MARKER, "**CI gates failed**" + (f" at `{sha[:12]}`" if sha else "") + (f" (build `{build_id[:8]}`)" if build_id else "")]
    for gate, rc, log_tail in failed:
        lines += ["", f"`{gate}` exited {rc}. Last lines of its log (redacted):", "```", log_tail, "```"]
    return "\n".join(lines)[:MAX_COMMENT_CHARS]


def github(method: str, path: str, token: str, payload=None):
    req = urllib.request.Request(
        f"https://api.github.com{path}",
        method=method,
        data=json.dumps(payload).encode() if payload is not None else None,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "edforge-ci-failure-report",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as res:
        return json.loads(res.read() or b"null")


def post(repo: str, pr: str, token: str, body: str) -> str:
    login = (github("GET", "/user", token) or {}).get("login", "")
    comments = github("GET", f"/repos/{repo}/issues/{pr}/comments?per_page=100", token) or []
    mine = [c for c in comments if MARKER in (c.get("body") or "") and login and (c.get("user") or {}).get("login") == login]
    if mine:
        github("PATCH", f"/repos/{repo}/issues/comments/{mine[-1]['id']}", token, {"body": body})
        return "updated the failure comment"
    github("POST", f"/repos/{repo}/issues/{pr}/comments", token, {"body": body})
    return "posted a failure comment"


def token_from_env_or_secret() -> str:
    token = os.environ.get("GH_TOKEN", "").strip()
    if token or not shutil.which("gcloud"):
        return token
    try:
        out = subprocess.run(
            ["gcloud", "secrets", "versions", "access", "latest", "--secret=edforge-ci-github-token"],
            capture_output=True, text=True, timeout=30,
        )
        return out.stdout.strip() if out.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def main() -> int:
    directory = os.environ.get("CI_CAPTURE_DIR", "/workspace/ci")
    gates = collect(directory)
    if not gates:
        print("failure report: no gate results were captured")
        return 2
    failed = [(g, rc, tail(os.path.join(directory, f"{g}.log"))) for g, rc in gates if rc != 0]
    for g, rc in gates:
        print(f"gate {g}: {'passed' if rc == 0 else f'FAILED (exit {rc})'}")
    if not failed:
        return 0

    body = build_comment(failed, os.environ.get("COMMIT_SHA", ""), os.environ.get("BUILD_ID", ""))
    pr, repo = os.environ.get("PR_NUMBER", ""), os.environ.get("REPO", "")
    if re.fullmatch(r"\d{1,7}", pr) and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        token = token_from_env_or_secret()
        if token:
            try:
                print(f"failure report: {post(repo, pr, token, body)}")
            except Exception as err:  # a reporting problem never hides the real failure
                print(f"failure report: GitHub comment failed ({type(err).__name__})")
        else:
            print("failure report: no GitHub token available, comment not posted")
    else:
        print("failure report: not a pull request build, comment not posted")
    return 1


if __name__ == "__main__":
    sys.exit(main())
