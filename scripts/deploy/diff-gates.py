#!/usr/bin/env python3
"""Gates the CodeBuild deploy runner applies to every `cdk diff` before a deploy.

  diff-gates.py changes <raw-diff-log>
      Fails on any DynamoDB table destroy or replacement (always), on any other
      DynamoDB change unless ALLOW_DDB_CHANGES=true, on the destroy or
      replacement of any other stateful or user-visible resource (always), on
      the destroy of any custom resource and the replacement of one that is not
      allowlisted (always), and on any IAM or security group change unless
      ALLOW_IAM_CHANGES=true. Other custom resource changes are listed.

  diff-gates.py exports <stack> <new-template.json> <raw-diff-log>
      Fails when an output that the deployed stack exports may change value or
      stop being exported (definition changed, output or its Export removed, or
      it references a resource the diff replaces) and another stack imports it:
      CloudFormation would reject the deploy with "Cannot update export ... as
      it is in use".

  diff-gates.py classify <raw-diff-log>
      Prints `noop`, `function-only` or `other`. `function-only` means every
      changed resource is an in-place update of a Lambda function or of an
      allowlisted custom resource, and there is no IAM or security group
      section. The webhook bridge auto-deploys only noop and function-only
      diffs; anything else waits for the owner.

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

RESOURCE_LINE = re.compile(
    r"^\[(?P<op>[-~+])\] (?P<type>AWS::[A-Za-z0-9]+::[A-Za-z0-9]+|Custom::[A-Za-z0-9_.@-]+) (?P<rest>.*)$"
)
REPLACING = re.compile(r"\b(replace|may be replaced)\s*$")
GUARDED_SECTIONS = ("IAM Statement Changes", "IAM Policy Changes", "Security Group Changes")
DDB_TYPES = ("AWS::DynamoDB::Table", "AWS::DynamoDB::GlobalTable")
# Losing or replacing one of these loses data or changes an identifier that
# clients or other stacks hold (user pool and client ids, bucket and queue
# contents, keys, the event bus).
STATEFUL_TYPES = (
    "AWS::Cognito::UserPool",
    "AWS::Cognito::UserPoolClient",
    "AWS::S3::Bucket",
    "AWS::KMS::Key",
    "AWS::SQS::Queue",
    "AWS::Events::EventBus",
)
# A replaced function gets a new name, which breaks the API stage variables
# that name it. Removing a function is allowed.
REPLACE_GUARDED_TYPES = ("AWS::Lambda::Function",)
# A custom resource runs its handler on create, update and delete; a destroy
# runs onDelete (CreateTenantMapping's would delete the tenant mapping row).
# Replacement is allowed only for these logical ids, whose fixed physical id
# means cdk's "may be replaced" never actually replaces them.
CUSTOM_REPLACE_ALLOWLIST = (
    # tenant-template-stack-basic: re-stamps codeCommitId on every deploy.
    "CreateTenantMappingA61F466B",
)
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

    for r in resources:
        if r["type"] in STATEFUL_TYPES and (r["destroy"] or r["replace"]):
            problems.append(f"stateful resource would be destroyed or replaced: {r['line']}")
        elif r["type"] in REPLACE_GUARDED_TYPES and r["replace"]:
            problems.append(f"Lambda function would be replaced (new name): {r['line']}")
        elif r["type"].startswith("Custom::"):
            if r["destroy"]:
                problems.append(f"custom resource would be destroyed (runs its delete handler): {r['line']}")
            elif r["replace"] and r["logical_id"] not in CUSTOM_REPLACE_ALLOWLIST:
                problems.append(f"custom resource would be replaced and is not allowlisted: {r['line']}")

    if not flag("ALLOW_IAM_CHANGES"):
        iam = [r["line"] for r in resources if r["type"].startswith("AWS::IAM::")]
        iam += [f"section: {s}" for s in GUARDED_SECTIONS if any(s in ANSI.sub("", line) for line in lines)]
        for item in dict.fromkeys(iam):
            problems.append(f"IAM or security group change needs ALLOW_IAM_CHANGES=true: {item}")
    return problems


CHANGE_LINE = re.compile(r"^\[[-~+]\] ")
# The commit stamp (props.commitId, set from the git SHA) changes with every
# commit, so this output differs in every tenant-template diff.
COMMIT_STAMP_OUTPUT = re.compile(r"^\[~\] Output S3SourceVersion\b")


def classify(lines: list[str]) -> str:
    clean = [ANSI.sub("", line) for line in lines]
    if any(s in line for s in GUARDED_SECTIONS for line in clean):
        return "other"
    changed = [line for line in clean if CHANGE_LINE.match(line) and not COMMIT_STAMP_OUTPUT.match(line)]
    if not changed:
        return "noop"
    resources = parse_resources(changed)
    if len(resources) != len(changed):
        return "other"
    has_function = False
    for r in resources:
        if r["op"] != "~":
            return "other"
        if r["type"] == "AWS::Lambda::Function" and not r["replace"]:
            has_function = True
            continue
        if r["type"].startswith("Custom::") and r["logical_id"] in CUSTOM_REPLACE_ALLOWLIST:
            continue
        return "other"
    # Only the tenant-mapping row (it records the commit) changed: nothing to ship.
    return "function-only" if has_function else "noop"


def custom_notes(lines: list[str]) -> list[str]:
    return [
        f"custom resource change (its handler runs): {r['line']}"
        for r in parse_resources(lines)
        if r["type"].startswith("Custom::") and not r["destroy"]
        and (not r["replace"] or r["logical_id"] in CUSTOM_REPLACE_ALLOWLIST)
    ]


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
        elif "Export" not in new:
            risky.append((key, export_name, "export removed from the output"))
        elif old is not None and json.dumps(old.get("Export"), sort_keys=True) != json.dumps(new.get("Export"), sort_keys=True):
            risky.append((key, export_name, "export name definition changed"))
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
        ("security group section needs flag", ["Security Group Changes\n"], ["ALLOW_IAM_CHANGES"]),
        ("lambda replace fails", ["[~] AWS::Lambda::Function Fn Fn1 replace\n"], ["Lambda function would be replaced"]),
        ("lambda destroy passes", ["[-] AWS::Lambda::Function Fn Fn1 destroy\n"], []),
        ("lambda modify passes", ["[~] AWS::Lambda::Function Fn Fn1 \n"], []),
        ("queue modify passes", ["[~] AWS::SQS::Queue Q Q1 \n"], []),
        ("allowlisted custom may-be-replaced passes",
         ["[~] Custom::AWS CreateTenantMapping/Resource CreateTenantMappingA61F466B may be replaced\n"], []),
        ("custom replace not allowlisted fails",
         ["[~] Custom::AWS Other/Resource OtherABC123 may be replaced\n"], ["not allowlisted"]),
        ("custom destroy fails even when allowlisted",
         ["[-] Custom::AWS CreateTenantMapping/Resource CreateTenantMappingA61F466B destroy\n"], ["custom resource would be destroyed"]),
        ("custom modify passes", ["[~] Custom::SesIdentityPolicy Pol PolABC \n"], []),
        ("custom add passes", ["[+] Custom::CDKBucketDeployment Dep DepABC\n"], []),
    ]
    for t in STATEFUL_TYPES:
        for op, suffix in (("-", " destroy"), ("~", " replace"), ("~", " may be replaced")):
            cases.append((f"{t} {suffix.strip()} fails", [f"[{op}] {t} X X1{suffix}\n"], ["stateful resource would be destroyed or replaced"]))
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
    if not check_changes(["[~] AWS::Cognito::UserPoolClient C C1 replace\n"]):
        print("FAIL: flags must never allow a stateful replacement", file=sys.stderr)
        failed += 1
    if not check_changes(["[~] Custom::AWS X X1 replace\n"]):
        print("FAIL: flags must never allow a non-allowlisted custom replacement", file=sys.stderr)
        failed += 1
    os.environ.pop("ALLOW_DDB_CHANGES")
    os.environ.pop("ALLOW_IAM_CHANGES")

    def out(value, name):
        return {"Value": value, "Export": {"Name": name}}

    deployed = {"ApiUrl": out({"Ref": "ApiABCD"}, "E-Api"), "TableName": out({"Ref": "T1"}, "E-Table"), "Gone": out("x", "E-Gone")}
    exported = {"ApiUrl": "E-Api", "TableName": "E-Table", "Gone": "E-Gone"}
    new = {"ApiUrl": out({"Ref": "ApiABCD"}, "E-Api"), "TableName": out({"Fn::GetAtt": ["T2", "Arn"]}, "E-Table")}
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
    with_export = {"Out": {"Value": "v", "Export": {"Name": "E-Out"}}}
    dropped = {"Out": {"Value": "v"}}
    renamed = {"Out": {"Value": "v", "Export": {"Name": "E-Out-2"}}}
    got_dropped = exports_at_risk(with_export, {"Out": "E-Out"}, dropped, set())
    got_renamed = exports_at_risk(with_export, {"Out": "E-Out"}, renamed, set())
    if [w for _, _, w in got_dropped] != ["export removed from the output"]:
        print(f"FAIL: dropped export: {got_dropped}", file=sys.stderr)
        failed += 1
    if [w for _, _, w in got_renamed] != ["export name definition changed"]:
        print(f"FAIL: renamed export: {got_renamed}", file=sys.stderr)
        failed += 1

    notes = custom_notes([
        "[~] Custom::AWS CreateTenantMapping/Resource CreateTenantMappingA61F466B may be replaced\n",
        "[~] Custom::AWS Other/Resource OtherABC123 may be replaced\n",
        "[~] Custom::SesIdentityPolicy Pol PolABC \n",
    ])
    if len(notes) != 2 or any("OtherABC123" in n for n in notes):
        print(f"FAIL: custom_notes: {notes}", file=sys.stderr)
        failed += 1

    classify_cases = [
        ("empty diff is noop", ["Resources\n", "There were no differences\n"], "noop"),
        ("function update", ["Resources\n", "[~] AWS::Lambda::Function IdentityFn IdentityFn1234 \n",
                             "[~] Custom::AWS CreateTenantMapping/Resource CreateTenantMappingA61F466B may be replaced\n"], "function-only"),
        ("coloured function update", ["\x1b[33m[~]\x1b[39m AWS::Lambda::Function A B \n"], "function-only"),
        ("function replace", ["[~] AWS::Lambda::Function A B replace\n"], "other"),
        ("function added", ["[+] AWS::Lambda::Function A B\n"], "other"),
        ("function removed", ["[-] AWS::Lambda::Function A B destroy\n"], "other"),
        ("api change", ["[~] AWS::Lambda::Function A B \n", "[~] AWS::ApiGateway::RestApi Api ApiABCD \n"], "other"),
        ("table change", ["[~] AWS::DynamoDB::Table T T1 \n"], "other"),
        ("iam section", ["[~] AWS::Lambda::Function A B \n", "IAM Statement Changes\n"], "other"),
        ("other custom", ["[~] Custom::SesIdentityPolicy Pol PolABC \n"], "other"),
        ("unparsed change line", ["[~] Output Foo\n"], "other"),
        ("commit stamp and its mapping row alone are noop", ["Resources\n", "[~] Custom::AWS CreateTenantMapping/Resource CreateTenantMappingA61F466B may be replaced\n", "Outputs\n", "[~] Output S3SourceVersion\n"], "noop"),
        ("commit stamp alone is noop", ["Outputs\n", "[~] Output S3SourceVersion\n", " └─ [~] Value\n"], "noop"),
        ("commit stamp with a function update", ["Resources\n", "[~] AWS::Lambda::Function A B \n", "Outputs\n", "[~] Output S3SourceVersion\n"], "function-only"),
        ("commit stamp does not hide another output", ["[~] Output S3SourceVersion\n", "[~] Output TenantWellKnownUrl\n"], "other"),
        ("commit stamp does not hide a table change", ["[~] Output S3SourceVersion\n", "[~] AWS::DynamoDB::Table T T1 \n"], "other"),
    ]
    for name, lines, expect in classify_cases:
        got = classify(lines)
        if got != expect:
            print(f"FAIL: classify {name}: {got} != {expect}", file=sys.stderr)
            failed += 1

    if failed:
        return 1
    print(f"diff-gates self-test OK ({len(cases)} change cases, export cases)")
    return 0


def main(argv: list[str]) -> int:
    if argv[:1] == ["--self-test"]:
        return self_test()
    if len(argv) == 2 and argv[0] == "changes":
        with open(argv[1], encoding="utf-8", errors="replace") as fh:
            lines = fh.readlines()
        for note in custom_notes(lines):
            print(f"    note: {note}", flush=True)
        return report("changes", check_changes(lines))
    if len(argv) == 2 and argv[0] == "classify":
        with open(argv[1], encoding="utf-8", errors="replace") as fh:
            print(classify(fh.readlines()))
        return 0
    if len(argv) == 4 and argv[0] == "exports":
        with open(argv[3], encoding="utf-8", errors="replace") as fh:
            return report("exports", check_exports(argv[1], argv[2], fh.readlines()))
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
