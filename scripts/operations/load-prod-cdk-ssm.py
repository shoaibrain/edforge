#!/usr/bin/env python3
"""Load masked CDK parameters from AWS SSM Parameter Store.

Default (`--format github`): append to GITHUB_ENV with `::add-mask::` lines.
`--format shell --out F --values-out V` (CodeBuild deploy runner): write
`export KEY=<quoted>` lines to F and the raw values to V (both mode 600) for
scripts/deploy/redact-stream.pl. Nothing but key names reaches stdout.

Uses `ssm:GetParameters` (batched by 10) on `/edforge/prod/cdk/<KEY>` rather than
`GetParametersByPath`, because IAM authorizes `GetParametersByPath` against the
unslashed path ARN (`parameter/edforge/prod/cdk`) rather than `parameter/edforge/prod/cdk/*`,
and `GetParameters` guarantees strict leaf-level least-privilege reads.

All retrieved values are masked via `::add-mask::` and never printed to stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shlex
import subprocess
import sys

KEY_PATTERN = re.compile(r"\bCDK_(?:PARAM|NAG|ADV)_[A-Z0-9_]+\b")
SCAN_ROOTS = (
    "server/bin",
    "server/lib",
    "server/.env.example",
    "scripts/deploy.sh",
)
SCAN_SUFFIXES = {".ts", ".js", ".json", ".txt", ".sh"}


def discover_cdk_keys(repo_root: pathlib.Path) -> list[str]:
    keys: set[str] = set()
    for rel in SCAN_ROOTS:
        target = repo_root / rel
        if target.is_file():
            keys.update(KEY_PATTERN.findall(target.read_text(errors="ignore")))
        elif target.is_dir():
            for path in target.rglob("*"):
                if path.is_file() and path.suffix in SCAN_SUFFIXES:
                    keys.update(KEY_PATTERN.findall(path.read_text(errors="ignore")))
    return sorted(keys)


TRIVIAL_NON_SECRET_LITERALS = {
    "true",
    "false",
    "prod",
    "basic",
    "INACTIVE",
    "EdForge",
    "sqs",
    "warn",
    "enforce",
    "off",
}


def fetch_from_ssm(prefix: str, keys: list[str]) -> list[tuple[str, str]]:
    prefix = prefix.rstrip("/")
    names = [f"{prefix}/{k}" for k in keys]
    found: list[tuple[str, str]] = []
    for i in range(0, len(names), 10):
        res = subprocess.run(
            ["aws", "ssm", "get-parameters", "--names", *names[i : i + 10], "--with-decryption", "--output", "json"],
            check=True,
            capture_output=True,
            text=True,
        )
        for param in json.loads(res.stdout).get("Parameters", []):
            found.append((param["Name"].removeprefix(f"{prefix}/"), param["Value"]))
    return found


def write_private(path: pathlib.Path, text: str) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)


def load_to_shell(prefix: str, keys: list[str], out: pathlib.Path, values_out: pathlib.Path) -> list[str]:
    params = fetch_from_ssm(prefix, keys)
    write_private(out, "".join(f"export {k}={shlex.quote(v)}\n" for k, v in params))
    redact: set[str] = set()
    for _, v in params:
        for candidate in [v, *v.splitlines()]:
            if candidate and candidate not in TRIVIAL_NON_SECRET_LITERALS and len(candidate) >= 4:
                redact.add(candidate)
    write_private(values_out, "".join(f"{v}\n" for v in sorted(redact, key=len, reverse=True)))
    return sorted(k for k, _ in params)


def load_from_ssm(prefix: str, keys: list[str], env_file: pathlib.Path) -> list[str]:
    prefix = prefix.rstrip("/")
    names = [f"{prefix}/{k}" for k in keys]
    loaded: list[str] = []

    for i in range(0, len(names), 10):
        batch = names[i : i + 10]
        res = subprocess.run(
            [
                "aws",
                "ssm",
                "get-parameters",
                "--names",
                *batch,
                "--with-decryption",
                "--output",
                "json",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        data = json.loads(res.stdout)
        with env_file.open("a", encoding="utf-8") as fh:
            for param in data.get("Parameters", []):
                key = param["Name"].removeprefix(f"{prefix}/")
                val = param["Value"]
                # Mask sensitive values (emails, URLs, domains, IDs) while avoiding
                # masking trivial booleans/stage names that scramble CDK diff logs.
                if val and val not in TRIVIAL_NON_SECRET_LITERALS:
                    print(f"::add-mask::{val}", flush=True)
                    for line in val.splitlines():
                        if line and line not in TRIVIAL_NON_SECRET_LITERALS:
                            print(f"::add-mask::{line}", flush=True)
                fh.write(f"{key}<<EOF_SSM_VAL\n{val}\nEOF_SSM_VAL\n")
                loaded.append(key)

    return sorted(loaded)


def main() -> int:
    parser = argparse.ArgumentParser(description="Load masked CDK params from SSM")
    parser.add_argument("--prefix", default="/edforge/prod/cdk", help="SSM prefix")
    parser.add_argument("--self-test", action="store_true", help="Run offline discovery check")
    parser.add_argument("--format", choices=("github", "shell"), default="github")
    parser.add_argument("--out", help="shell format: env file to write (mode 600)")
    parser.add_argument("--values-out", help="shell format: values-to-redact file (mode 600)")
    args = parser.parse_args()

    repo_root = pathlib.Path(__file__).resolve().parents[2]
    keys = discover_cdk_keys(repo_root)

    if args.self_test:
        required = {
            "CDK_PARAM_SYSTEM_ADMIN_EMAIL",
            "CDK_PARAM_CORS_ALLOWED_ORIGINS",
            "CDK_PARAM_CLIENT_APP_URL",
            "CDK_PARAM_STAGE",
            "CDK_NAG_ENABLED",
            "CDK_ADV_CLUSTER",
        }
        missing = required - set(keys)
        if missing:
            print(f"FAIL: missing expected CDK keys: {sorted(missing)}", file=sys.stderr)
            return 1
        print(f"load-prod-cdk-ssm self-test OK ({len(keys)} candidate CDK keys discovered).")
        return 0

    if args.format == "shell":
        if not args.out or not args.values_out:
            print("FATAL: --format shell needs --out and --values-out.", file=sys.stderr)
            return 2
        loaded = load_to_shell(args.prefix, keys, pathlib.Path(args.out), pathlib.Path(args.values_out))
        print(f"Loaded {len(loaded)} CDK parameter(s) from {args.prefix}/*: {', '.join(loaded)}")
        if not loaded:
            print(f"FATAL: zero CDK parameters loaded from {args.prefix}/*", file=sys.stderr)
            return 2
        return 0

    github_env = os.environ.get("GITHUB_ENV")
    if not github_env:
        print("FATAL: GITHUB_ENV is not set.", file=sys.stderr)
        return 2

    loaded = load_from_ssm(args.prefix, keys, pathlib.Path(github_env))
    print(
        f"Loaded {len(loaded)} masked CDK parameter(s) from {args.prefix}/* "
        f"({len(keys)} candidates): {', '.join(loaded)}"
    )
    if not loaded:
        print(f"FATAL: zero CDK parameters loaded from {args.prefix}/*", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
