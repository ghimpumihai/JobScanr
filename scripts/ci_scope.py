"""Choose an intentionally conservative test scope for a GitHub pull request."""

import os
import re
import subprocess
from collections.abc import Iterable
from pathlib import Path, PurePosixPath

SHA = re.compile(r"[0-9a-f]{40}")
PYTHON_DIRS = {"jobs", "scrapers", "scripts", "tests"}
FULL = "full"


def classify(paths: Iterable[str]) -> str:
    areas = set()
    seen = False
    for path in paths:
        seen = True
        parsed = PurePosixPath(path)
        # Git emits repo-relative paths. Unexpected input is not a reason to skip tests.
        if not path or parsed.is_absolute() or ".." in parsed.parts or "\\" in path:
            return FULL
        root = parsed.parts[0] if parsed.parts else ""
        if (root == "docs" and parsed.suffix == ".md") or path == "README.md":
            continue
        if root == "web":
            areas.add("web")
        elif (
            root in PYTHON_DIRS
            and parsed.suffix == ".py"
            and parsed.name != "conftest.py"
            and not path.startswith(("jobs/apply/", "tests/test_schema_"))
            and path not in {"scripts/ci_scope.py", "scripts/apply_schema.py"}
        ):
            areas.add("python")
        else:
            return FULL
    if not seen:
        return FULL
    if not areas:
        return "docs"
    return areas.pop() if len(areas) == 1 else "mixed"


def scope_for_merge(repo: Path, merge_sha: str, expected_head: str) -> str:
    """Diff the tested merge tree against its base, not a truncated PR file list."""
    if not SHA.fullmatch(merge_sha) or not SHA.fullmatch(expected_head):
        return FULL
    try:
        # checkout's PR commit should have exactly two parents: the tested base and event head.
        parents = subprocess.check_output(["git", "show", "-s", "--format=%P", merge_sha], cwd=repo).decode().split()
        if len(parents) != 2 or not SHA.fullmatch(parents[0]) or parents[1] != expected_head:
            return FULL
        output = subprocess.check_output(
            ["git", "diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", parents[0], merge_sha, "--"],
            cwd=repo,
        )
        if not output or not output.endswith(b"\0"):
            return FULL
        return classify(output[:-1].decode("utf-8").split("\0"))
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return FULL


if __name__ == "__main__":
    scope = scope_for_merge(Path.cwd(), os.environ.get("GITHUB_SHA", ""), os.environ.get("CI_PR_HEAD", ""))
    print(f"PR test scope: {scope}")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output_file:
        output_file.write(f"scope={scope}\n")
