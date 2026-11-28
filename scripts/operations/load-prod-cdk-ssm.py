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
    return dict(params)


def read_manifest(prefix: str, name: str) -> list[str] | None:
    res = subprocess.run(
        ["aws", "ssm", "get-parameter", "--name", f"{prefix.rstrip('/')}/{name}", "--query", "Parameter.Value", "--output", "text"],
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return None
    return sorted(k for k in res.stdout.strip().split(",") if k)


def env_gate_problems(
    loaded: dict[str, str],
    candidates: list[str],
    manifest: list[str] | None,
    required: list[str],
    forbidden: list[str],
) -> list[str]:
    """Key names only; values never leave this function."""
    present = {k for k, v in loaded.items() if v != ""}
    problems = [f"required key not loaded: {k}" for k in required if k not in present]
    problems += [f"key must stay unset: {k}" for k in forbidden if k in present]
    if manifest is None:
        problems.append("no seed manifest in SSM; re-run scripts/deploy/seed-cdk-ssm.sh")
    else:
        problems += [f"seeded key not loaded: {k}" for k in manifest if k in candidates and k not in present]
    return problems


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
    parser.add_argument("--manifest-name", help="shell format: SSM leaf listing the seeded key names; every one the code reads must load")
    parser.add_argument("--require", default="", help="shell format: comma list of keys that must load non-empty")
    parser.add_argument("--forbid", default="", help="shell format: comma list of keys that must not be set")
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
        gate_cases = [
            ({"A": "1", "B": "2"}, ["A", "B"], ["A", "B"], ["A"], ["S"], []),
            ({"A": "1"}, ["A", "B"], ["A", "B"], ["A"], [], ["seeded key not loaded: B"]),
            ({"A": "1", "S": "true"}, ["A", "S"], ["A"], ["A"], ["S"], ["key must stay unset: S"]),
            ({"A": ""}, ["A"], ["A"], ["A"], [], ["required key not loaded: A", "seeded key not loaded: A"]),
            ({"A": "1"}, ["A"], None, [], [], ["no seed manifest in SSM; re-run scripts/deploy/seed-cdk-ssm.sh"]),
            ({"A": "1"}, ["A"], ["A", "UNUSED"], [], [], []),
        ]
        for loaded, cands, manifest, req, forb, want in gate_cases:
            got = env_gate_problems(loaded, cands, manifest, req, forb)
            if got != want:
                print(f"FAIL: env gate {loaded} -> {got} (want {want})", file=sys.stderr)
                return 1
        print(f"load-prod-cdk-ssm self-test OK ({len(keys)} candidate CDK keys discovered, env gate 6/6).")
        return 0

    if args.format == "shell":
        if not args.out or not args.values_out:
            print("FATAL: --format shell needs --out and --values-out.", file=sys.stderr)
            return 2
        loaded = load_to_shell(args.prefix, keys, pathlib.Path(args.out), pathlib.Path(args.values_out))
        print(f"Loaded {len(loaded)} CDK parameter(s) from {args.prefix}/*: {', '.join(sorted(loaded))}")
        if not loaded:
            print(f"FATAL: zero CDK parameters loaded from {args.prefix}/*", file=sys.stderr)
            return 2
        if args.manifest_name:
            problems = env_gate_problems(
                loaded,
                keys,
                read_manifest(args.prefix, args.manifest_name),
                [k for k in args.require.split(",") if k],
                [k for k in args.forbid.split(",") if k],
            )
            for p in problems:
                print(f"    GATE FAIL (env): {p}", file=sys.stderr)
            if problems:
                return 2
            print("    gate env: OK")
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
