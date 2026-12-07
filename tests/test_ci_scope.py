import subprocess
from pathlib import Path

import pytest

from scripts.ci_scope import classify, scope_for_merge


@pytest.mark.parametrize(
    ("paths", "expected"),
    [
        ([], "full"),
        (["scrapers/workday.py", "tests/test_workday.py"], "python"),
        (["web/src/routes/+page.svelte", "web/package-lock.json"], "web"),
        (["docs/agent-evals.md", "README.md"], "docs"),
        (["web/src/app.html", "jobs/enrich.py", "README.md"], "mixed"),
        (["db/schema.sql"], "full"),
        (["config.py"], "full"),
        (["requirements.txt"], "full"),
        (["profile.json"], "full"),
        (["seed/companies.json"], "full"),
        ([".github/workflows/ci.yml"], "full"),
        (["scripts/ci_scope.py"], "full"),
        (["scripts/apply_schema.py"], "full"),
        (["jobs/apply/fill.py"], "full"),
        (["jobs/apply/eeo_patterns.json"], "full"),
        (["jobs/apply/draft_prompt.json"], "full"),
        (["tests/fixtures/question_keys.json"], "full"),
        (["tests/test_schema_postgres.py"], "full"),
        (["tests/conftest.py"], "full"),
        (["tests/schema/conftest.py"], "full"),
        (["web/a.ts", "new/thing"], "full"),
        (["web/../jobs/example.py"], "full"),
    ],
)
def test_classify_paths(paths, expected):
    assert classify(paths) == expected


def git(repo, *args):
    return subprocess.check_output(["git", *args], cwd=repo, text=True, stderr=subprocess.PIPE).strip()


@pytest.mark.parametrize(
    ("operation", "expected"),
    [("rename", "mixed"), ("delete", "python"), ("web", "web"), ("same", "full")],
)
def test_scope_uses_complete_merge_diff(tmp_path: Path, operation, expected):
    git(tmp_path, "init", "-b", "base")
    git(tmp_path, "config", "user.email", "test@example.invalid")
    git(tmp_path, "config", "user.name", "CI fixture")
    git(tmp_path, "config", "commit.gpgsign", "false")
    (tmp_path / "jobs").mkdir()
    (tmp_path / "web").mkdir()
    (tmp_path / "jobs/task.py").write_text("print(1)\n", encoding="utf-8")
    (tmp_path / "web/page.ts").write_text("export {};\n", encoding="utf-8")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-m", "base")
    git(tmp_path, "checkout", "-b", "topic")
    if operation == "rename":
        git(tmp_path, "mv", "jobs/task.py", "web/task.py")
    elif operation == "delete":
        git(tmp_path, "rm", "jobs/task.py")
    elif operation == "web":
        (tmp_path / "web/new name.ts").write_text("export {};\n", encoding="utf-8")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "--allow-empty", "-m", "topic")
    head = git(tmp_path, "rev-parse", "HEAD")
    git(tmp_path, "checkout", "base")
    git(tmp_path, "merge", "--no-ff", "--no-edit", "topic")
    merge = git(tmp_path, "rev-parse", "HEAD")
    assert scope_for_merge(tmp_path, merge, head) == expected
    assert scope_for_merge(tmp_path, merge, "f" * 40) == "full"
    assert scope_for_merge(tmp_path, head, head) == "full"


def test_invalid_or_unavailable_diff_enables_full_tests(tmp_path):
    assert scope_for_merge(tmp_path, "main", "HEAD") == "full"
    assert scope_for_merge(tmp_path, "a" * 40, "b" * 40) == "full"
