#!/usr/bin/env python3
"""Final CI step: report failing gates, and fail the build if any gate failed.

Reads <dir>/<gate>.rc and <dir>/<gate>.log written by scripts/ci/gate-capture.sh. For each
failing gate it takes the redacted tail of the log and, when a GitHub token and a pull
request number are available, posts (or updates) one comment on the pull request, so
agents that hold no Google Cloud login can read why a build failed.

Env: HEAD_BRANCH (used to find the pull request when PR_NUMBER is empty), PROJECT_ID (reads the
secrets through the metadata server when the image has no gcloud), CI_CAPTURE_DIR (default /workspace/ci), EXPECTED_GATES (comma-separated gate ids; one with no
result file counts as failed, because its step crashed or never ran), PR_NUMBER, REPO (owner/name), COMMIT_SHA, BUILD_ID,
GH_TOKEN and GH_LOGIN (tests and local use) else the CI GitHub App: its id and private key are
read with gcloud from the secrets edforge-ci-app-id and edforge-ci-app-key, and a one-hour token
limited to pull request comments on REPO is minted per build. The app posts as a bot, never as
the repository owner, so its comments carry no owner authority.
No app, no pull request number or a GitHub error never changes the verdict; the build
still fails on a failing gate and the tail is printed to the build log.
Exit: 0 all gates passed, 1 a gate failed, 2 nothing was captured.
"""
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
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


def collect(directory: str, expected=()):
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
    seen = {g for g, _ in gates}
    gates += [(g, 127) for g in expected if g not in seen]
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


def post(repo: str, pr: str, token: str, body: str, login: str) -> str:
    comments = github("GET", f"/repos/{repo}/issues/{pr}/comments?per_page=100", token) or []
    mine = [c for c in comments if MARKER in (c.get("body") or "") and login and (c.get("user") or {}).get("login") == login]
    if mine:
        github("PATCH", f"/repos/{repo}/issues/comments/{mine[-1]['id']}", token, {"body": body})
        return "updated the failure comment"
    github("POST", f"/repos/{repo}/issues/{pr}/comments", token, {"body": body})
    return "posted a failure comment"


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def app_jwt(app_id: str, key_pem: str) -> str:
    now = int(time.time())
    head = _b64url(json.dumps({"alg": "RS256", "typ": "JWT"}).encode())
    claims = _b64url(json.dumps({"iat": now - 30, "exp": now + 300, "iss": app_id}).encode())
    signing_input = f"{head}.{claims}".encode()
    with tempfile.NamedTemporaryFile("w", suffix=".pem") as key_file:
        os.chmod(key_file.name, 0o600)
        key_file.write(key_pem)
        key_file.flush()
        sig = subprocess.run(
            ["openssl", "dgst", "-sha256", "-sign", key_file.name], input=signing_input,
            capture_output=True, check=True, timeout=20,
        ).stdout
    return f"{head}.{claims}.{_b64url(sig)}".replace("\n", "")


def _metadata_secret(name: str, project: str) -> str:
    """Reads a secret through the build's metadata server, for images that have no gcloud."""
    req = urllib.request.Request(
        "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
        headers={"Metadata-Flavor": "Google"},
    )
    with urllib.request.urlopen(req, timeout=10) as res:
        access = json.loads(res.read())["access_token"]
    req = urllib.request.Request(
        f"https://secretmanager.googleapis.com/v1/projects/{project}/secrets/{name}/versions/latest:access",
        headers={"Authorization": f"Bearer {access}"},
    )
    with urllib.request.urlopen(req, timeout=20) as res:
        return base64.b64decode(json.loads(res.read())["payload"]["data"]).decode().strip()


def secret(name: str) -> str:
    project = os.environ.get("PROJECT_ID", "")
    if not shutil.which("gcloud"):
        if not re.fullmatch(r"[a-z][a-z0-9-]{4,29}", project):
            print(f"failure report: secret {name} not read: no gcloud and no PROJECT_ID")
            return ""
        try:
            return _metadata_secret(name, project)
        except Exception as err:
            detail = getattr(err, "code", "") or redact(str(err))[:200]
            print(f"failure report: secret {name} not read ({type(err).__name__}: {detail})")
            return ""
    out = subprocess.run(
        ["gcloud", "secrets", "versions", "access", "latest", f"--secret={name}"],
        capture_output=True, text=True, timeout=30,
    )
    if out.returncode != 0:
        print(f"failure report: secret {name} not read: {redact(out.stderr.strip())[-300:]}")
    return out.stdout.strip() if out.returncode == 0 else ""


def app_token(repo: str, permissions=None):
    """Installation token and bot login of the CI GitHub App, or None. The token is limited to
    this one repository and to `permissions` (default: pull request comments), for an hour."""
    if not shutil.which("openssl"):
        print("failure report: tools missing in this image: openssl")
        return None
    app_id, key = secret("edforge-ci-app-id"), secret("edforge-ci-app-key")
    if not app_id or not key:
        return None
    jwt = app_jwt(app_id, key)
    slug = (github("GET", "/app", jwt) or {}).get("slug", "")
    install = github("GET", f"/repos/{repo}/installation", jwt) or {}
    minted = github(
        "POST", f"/app/installations/{install['id']}/access_tokens", jwt,
        {"repositories": [repo.split("/", 1)[1]], "permissions": permissions or {"pull_requests": "write"}},
    ) or {}
    if not slug or not minted.get("token"):
        return None
    return minted["token"], f"{slug}[bot]"


def find_pr(repo: str, branch: str, token: str) -> str:
    """The open pull request whose head is `branch`, when the trigger passed no number."""
    if not re.fullmatch(r"[A-Za-z0-9._/-]{1,200}", branch) or ".." in branch:
        return ""
    owner = repo.split("/", 1)[0]
    pulls = github("GET", f"/repos/{repo}/pulls?state=open&head={owner}:{urllib.parse.quote(branch, safe='')}", token) or []
    return str(pulls[0]["number"]) if len(pulls) == 1 else ""


def write_token(path: str, repo: str, permission: str) -> int:
    """--write-token PATH PERMISSION: writes a read-only installation token for other steps (0600)."""
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo) or not re.fullmatch(r"[a-z_]+:read", permission):
        print("app token: needs REPO=owner/name and a :read permission")
        return 2
    try:
        creds = app_token(repo, dict([permission.split(":")]))
    except Exception as err:
        detail = getattr(err, "code", "") or redact(str(err))[:200]
        print(f"app token: not minted ({type(err).__name__}: {detail})")
        return 1
    if not creds:
        print("app token: not minted (see the lines above)")
        return 1
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(creds[0])
    print(f"app token: minted with {permission}")
    return 0


def superseded() -> int:
    """--superseded: exit 3 when this build's commit is no longer the open PR's head (a newer push
    or a closed PR), so a queued build stops within a minute. Any doubt exits 0 and the build runs."""
    pr, repo = os.environ.get("PR_NUMBER", ""), os.environ.get("REPO", "")
    sha, branch = os.environ.get("COMMIT_SHA", ""), os.environ.get("HEAD_BRANCH", "")
    if not re.fullmatch(r"[0-9a-f]{40}", sha) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        print("superseded check: no commit or repo; building")
        return 0
    try:
        creds = (os.environ["GH_TOKEN"], "") if os.environ.get("GH_TOKEN") else app_token(repo, {"pull_requests": "read"})
        if not creds:
            print("superseded check: no GitHub token; building")
            return 0
        if not re.fullmatch(r"\d{1,7}", pr):
            pr = find_pr(repo, branch, creds[0]) if branch else ""
        if not pr:
            print("superseded check: no open pull request found; building")
            return 0
        pull = github("GET", f"/repos/{repo}/pulls/{pr}", creds[0]) or {}
    except Exception as err:
        detail = getattr(err, "code", "") or redact(str(err))[:200]
        print(f"superseded check: GitHub lookup failed ({type(err).__name__}: {detail}); building")
        return 0
    head = (pull.get("head") or {}).get("sha", "")
    if pull.get("state") != "open":
        print(f"SKIP: pull request #{pr} is {pull.get('state') or 'unknown'}; this build is not needed")
        return 3
    if head and head != sha:
        print(f"SKIP: pull request #{pr} moved on to {head[:8]}; the build for that commit covers it")
        return 3
    print(f"superseded check: {sha[:8]} is the head of #{pr}; building")
    return 0


def main() -> int:
    directory = os.environ.get("CI_CAPTURE_DIR", "/workspace/ci")
    expected = [g for g in os.environ.get("EXPECTED_GATES", "").split(",") if re.fullmatch(r"[a-z0-9-]{1,40}", g)]
    gates = collect(directory, expected)
    if not gates:
        print("failure report: no gate results were captured")
        return 2
    failed = [(g, rc, tail(os.path.join(directory, f"{g}.log"))) for g, rc in gates if rc != 0]
    failed = [(g, rc, t if rc != 127 or t != "(no log captured)" else "(its step did not run to the end: see the Cloud Build step list)") for g, rc, t in failed]
    for g, rc in gates:
        print(f"gate {g}: {'passed' if rc == 0 else f'FAILED (exit {rc})'}")
    if not failed:
        return 0

    body = build_comment(failed, os.environ.get("COMMIT_SHA", ""), os.environ.get("BUILD_ID", ""))
    pr, repo = os.environ.get("PR_NUMBER", ""), os.environ.get("REPO", "")
    branch = os.environ.get("HEAD_BRANCH", "")
    if (re.fullmatch(r"\d{1,7}", pr) or (not pr and branch)) and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo):
        try:
            creds = (os.environ["GH_TOKEN"], os.environ.get("GH_LOGIN", "")) if os.environ.get("GH_TOKEN") else app_token(repo)
            if creds and not pr:
                pr = find_pr(repo, branch, creds[0])
                print(f"failure report: pull request for this branch: {pr or 'none found'}")
            if creds and pr:
                print(f"failure report: {post(repo, pr, creds[0], body, creds[1])}")
            elif not creds:
                print("failure report: CI GitHub App not configured, comment not posted")
        except Exception as err:  # a reporting problem never hides the real failure
            detail = getattr(err, "code", "") or redact(str(err))[:200]
            print(f"failure report: GitHub comment failed ({type(err).__name__}: {detail})")
    else:
        print("failure report: not a pull request build, comment not posted")
    return 1


if __name__ == "__main__":
    if len(sys.argv) == 2 and sys.argv[1] == "--superseded":
        sys.exit(superseded())
    if len(sys.argv) == 4 and sys.argv[1] == "--write-token":
        sys.exit(write_token(sys.argv[2], os.environ.get("REPO", ""), sys.argv[3]))
    sys.exit(main())
