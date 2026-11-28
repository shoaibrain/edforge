#!/usr/bin/env python3
"""Gates the CodeBuild deploy runner applies to every `cdk diff` before a deploy.

  diff-gates.py changes <raw-diff-log>
      Fails on any DynamoDB table destroy or replacement (always), on any other
      DynamoDB change unless ALLOW_DDB_CHANGES=true, and on any IAM change unless
      ALLOW_IAM_CHANGES=true.

  diff-gates.py exports <stack> <new-template.json> <raw-diff-log>
      Fails when an output that the deployed stack exports may change value
      (definition changed, output removed, or it references a resource the diff
      replaces) and another stack imports it: CloudFormation would reject the
      deploy with "Cannot update export ... as it is in use".

  diff-gates.py --self-test

Prints findings only; never prints parameter values.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile

RESOURCE_LINE = re.compile(r"^\[(?P<op>[-~+])\] (?P<type>AWS::[A-Za-z0-9]+::[A-Za-z0-9]+) (?P<rest>.*)$")
REPLACING = re.compile(r"\b(replace|may be replaced)\s*$")
IAM_SECTIONS = ("IAM Statement Changes", "IAM Policy Changes")
DDB_TYPES = ("AWS::DynamoDB::Table", "AWS::DynamoDB::GlobalTable")
ANSI = re.compile(r"\x1b\[[0-9;]*m")


def flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() == "true"


def parse_resources(lines: list[str]) -> list[dict]:
    out = []
    for line in lines:
        line = ANSI.sub("", line)
        m = RESOURCE_LINE.match(line.rstrip("\n"))
        if not m:
            continue
        rest = m.group("rest")
        tokens = REPLACING.sub("", rest).replace(" destroy", "").split()
        out.append(
            {
                "op": m.group("op"),
                "type": m.group("type"),
                "logical_id": tokens[-1] if tokens else "",
                "replace": bool(REPLACING.search(rest)),
                "destroy": m.group("op") == "-",
                "line": line.rstrip("\n"),
            }
        )
    return out


def check_changes(lines: list[str]) -> list[str]:
    problems: list[str] = []
    resources = parse_resources(lines)
    for r in resources:
        if r["type"] not in DDB_TYPES:
            continue
        if r["destroy"] or r["replace"]:
            problems.append(f"DynamoDB table would be destroyed or replaced: {r['line']}")
        elif not flag("ALLOW_DDB_CHANGES"):
            problems.append(f"DynamoDB change needs ALLOW_DDB_CHANGES=true: {r['line']}")

    if not flag("ALLOW_IAM_CHANGES"):
        iam = [r["line"] for r in resources if r["type"].startswith("AWS::IAM::")]
        iam += [f"section: {s}" for s in IAM_SECTIONS if any(s in ANSI.sub("", line) for line in lines)]
        for item in dict.fromkeys(iam):
            problems.append(f"IAM change needs ALLOW_IAM_CHANGES=true: {item}")
    return problems


def referenced_ids(node) -> set[str]:
    ids: set[str] = set()
    if isinstance(node, dict):
        if "Ref" in node and isinstance(node["Ref"], str):
            ids.add(node["Ref"])
        if "Fn::GetAtt" in node:
            target = node["Fn::GetAtt"]
            if isinstance(target, list) and target:
                ids.add(str(target[0]))
            elif isinstance(target, str):
                ids.add(target.split(".")[0])
        for v in node.values():
            ids |= referenced_ids(v)
    elif isinstance(node, list):
        for v in node:
            ids |= referenced_ids(v)
    return ids


def aws_json(args: list[str]) -> tuple[int, dict, str]:
    res = subprocess.run(["aws", *args, "--output", "json"], capture_output=True, text=True)
    try:
        data = json.loads(res.stdout) if res.stdout.strip() else {}
    except json.JSONDecodeError:
        data = {}
    return res.returncode, data, res.stderr


def exports_at_risk(deployed_outputs: dict, exported_keys: dict, new_outputs: dict, replaced: set[str]) -> list[tuple[str, str, str]]:
    risky = []
    for key, export_name in exported_keys.items():
        old = deployed_outputs.get(key)
        new = new_outputs.get(key)
        if new is None:
            risky.append((key, export_name, "output removed"))
        elif old is None or json.dumps(old.get("Value"), sort_keys=True) != json.dumps(new.get("Value"), sort_keys=True):
            risky.append((key, export_name, "output value definition changed"))
        elif referenced_ids(new.get("Value")) & replaced:
            risky.append((key, export_name, "references a resource the diff replaces"))
    return risky


def check_exports(stack: str, template_path: str, lines: list[str]) -> list[str]:
    rc, desc, err = aws_json(["cloudformation", "describe-stacks", "--stack-name", stack])
    if rc != 0:
        if "does not exist" in err:
            return []
        return [f"could not describe stack {stack}"]
    stack_outputs = (desc.get("Stacks") or [{}])[0].get("Outputs") or []
    exported_keys = {o["OutputKey"]: o["ExportName"] for o in stack_outputs if o.get("ExportName")}
    if not exported_keys:
        return []

    rc, tpl, _ = aws_json(["cloudformation", "get-template", "--stack-name", stack, "--template-stage", "Original"])
    body = tpl.get("TemplateBody")
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except json.JSONDecodeError:
            body = {}
    deployed_outputs = (body or {}).get("Outputs", {}) if rc == 0 else {}

    with open(template_path, encoding="utf-8") as fh:
        new_outputs = json.load(fh).get("Outputs", {})
    replaced = {r["logical_id"] for r in parse_resources(lines) if r["replace"] or r["destroy"]}

    problems = []
    for key, export_name, why in exports_at_risk(deployed_outputs, exported_keys, new_outputs, replaced):
        rc, imp, err = aws_json(["cloudformation", "list-imports", "--export-name", export_name])
        if rc != 0 and "is not imported by any stack" in err:
            print(f"    exports: {key} may change ({why}); no importers, safe", flush=True)
            continue
        if rc != 0:
            problems.append(f"could not list importers of output {key} ({why})")
            continue
        importers = imp.get("Imports") or []
        problems.append(f"exported output {key} may change ({why}) and is imported by: {', '.join(importers)}")
    return problems


def report(name: str, problems: list[str]) -> int:
    if problems:
        for p in problems:
            print(f"    GATE FAIL ({name}): {p}", flush=True)
        return 1
    print(f"    gate {name}: OK", flush=True)
    return 0


def self_test() -> int:
    diff = [
        "Resources\n",
        "[~] AWS::Lambda::Function IdentityFn IdentityFn1234 \n",
        "[~] AWS::ApiGateway::RestApi Api ApiABCD replace\n",
        "[+] AWS::Lambda::Permission ApiPerm ApiPerm99\n",
    ]
    os.environ.pop("ALLOW_IAM_CHANGES", None)
    os.environ.pop("ALLOW_DDB_CHANGES", None)
    cases = [
        ("clean diff passes", diff, []),
        ("table replace always fails", diff + ["[~] AWS::DynamoDB::Table Ident IdentT0 replace\n"], ["destroyed or replaced"]),
        ("table destroy always fails", ["[-] AWS::DynamoDB::Table Ident IdentT0 destroy\n"], ["destroyed or replaced"]),
        ("table modify needs flag", ["[~] AWS::DynamoDB::Table Ident IdentT0 \n"], ["ALLOW_DDB_CHANGES"]),
        ("iam resource needs flag", ["[+] AWS::IAM::Policy P P1\n"], ["ALLOW_IAM_CHANGES"]),
        ("iam section needs flag", ["IAM Statement Changes\n"], ["ALLOW_IAM_CHANGES"]),
        ("coloured table replace fails", ["\x1b[33m[~]\x1b[39m AWS::DynamoDB::Table A B replace\n"], ["destroyed or replaced"]),
    ]
    failed = 0
    for name, lines, expect in cases:
        got = check_changes(lines)
        ok = (not expect and not got) or (expect and all(any(e in g for g in got) for e in expect))
        if not ok:
            print(f"FAIL: {name}: {got}", file=sys.stderr)
            failed += 1

    os.environ["ALLOW_DDB_CHANGES"] = "true"
    os.environ["ALLOW_IAM_CHANGES"] = "true"
    if check_changes(["[~] AWS::DynamoDB::Table Ident IdentT0 \n", "IAM Statement Changes\n"]):
        print("FAIL: flags do not allow modify/IAM", file=sys.stderr)
        failed += 1
    if not check_changes(["[~] AWS::DynamoDB::Table Ident IdentT0 replace\n"]):
        print("FAIL: flag must never allow a table replacement", file=sys.stderr)
        failed += 1
    os.environ.pop("ALLOW_DDB_CHANGES")
    os.environ.pop("ALLOW_IAM_CHANGES")

    deployed = {"ApiUrl": {"Value": {"Ref": "ApiABCD"}}, "TableName": {"Value": {"Ref": "T1"}}, "Gone": {"Value": "x"}}
    exported = {"ApiUrl": "E-Api", "TableName": "E-Table", "Gone": "E-Gone"}
    new = {"ApiUrl": {"Value": {"Ref": "ApiABCD"}}, "TableName": {"Value": {"Fn::GetAtt": ["T2", "Arn"]}}}
    risky = {k: why for k, _, why in exports_at_risk(deployed, exported, new, {"ApiABCD"})}
    expect = {
        "ApiUrl": "references a resource the diff replaces",
        "TableName": "output value definition changed",
        "Gone": "output removed",
    }
    if risky != expect:
        print(f"FAIL: exports_at_risk: {risky}", file=sys.stderr)
        failed += 1
    if exports_at_risk(deployed, exported, dict(deployed), set()):
        print("FAIL: unchanged exports flagged", file=sys.stderr)
        failed += 1

    if failed:
        return 1
    print("diff-gates self-test OK")
    return 0


def main(argv: list[str]) -> int:
    if argv[:1] == ["--self-test"]:
        return self_test()
    if len(argv) == 2 and argv[0] == "changes":
        with open(argv[1], encoding="utf-8", errors="replace") as fh:
            return report("changes", check_changes(fh.readlines()))
    if len(argv) == 4 and argv[0] == "exports":
        with open(argv[3], encoding="utf-8", errors="replace") as fh:
            return report("exports", check_exports(argv[1], argv[2], fh.readlines()))
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
