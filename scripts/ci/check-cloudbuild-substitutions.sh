#!/usr/bin/env bash
# Cloud Build treats an unescaped $NAME or ${NAME} in a config as a
# substitution and rejects the whole build before any step runs when it is not
# a built-in or a declared _USER_VARIABLE (2026-12-16: "key in the template
# BASE is not a valid built-in substitution"). Shell variables must be written
# $$NAME. $(...) and lowercase names are not substitutions.
set -euo pipefail
cd "$(dirname "$0")/../.."
python3 - "$@" <<'PY'
import re, sys, pathlib
BUILTIN = {"PROJECT_ID","BUILD_ID","PROJECT_NUMBER","LOCATION","REPO_NAME","REPO_FULL_NAME","BRANCH_NAME","TAG_NAME",
           "REVISION_ID","COMMIT_SHA","SHORT_SHA","REF_NAME","TRIGGER_NAME","TRIGGER_BUILD_CONFIG_PATH",
           "SERVICE_ACCOUNT_EMAIL","SERVICE_ACCOUNT","GIT_ENTRY_POINT",
           "_HEAD_BRANCH","_BASE_BRANCH","_PR_NUMBER","_HEAD_REPO_URL","_HEAD_REPO_NAME","_BASE_REPO_URL"}
files = sys.argv[1:] or sorted(str(p) for p in pathlib.Path('.').glob('cloudbuild*.yaml'))
bad = []
for f in files:
    text = pathlib.Path(f).read_text()
    declared = set(re.findall(r'^\s{2}(_[A-Z0-9_]+):', text, re.M))
    for n, line in enumerate(text.splitlines(), 1):
        if line.lstrip().startswith('#'):
            continue
        for m in re.finditer(r'(?<!\$)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}|([A-Z_][A-Z0-9_]*))', line):
            name = m.group(1) or m.group(2)
            if not re.fullmatch(r'[A-Z_][A-Z0-9_]*', name):
                continue
            if name in BUILTIN or name in declared:
                continue
            bad.append(f"{f}:{n}: ${name} is not a built-in or declared substitution; write $${name} for a shell variable")
if bad:
    print("\n".join(bad), file=sys.stderr)
    sys.exit(1)
print("cloudbuild substitutions OK:", ", ".join(files))
PY
