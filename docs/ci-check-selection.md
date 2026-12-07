# Which checks run on a pull request?

| Change | Application tests |
| --- | --- |
| Python-only in classified job, scraper, script or test files | Python lint and tests |
| Web-only | Web tests and Python web-scaffold checks |
| Both | Both suites |
| Markdown under `docs/` or the root README only | No application suite |
| DB, shared data or config, workflow, classifier, or any unknown path | All suites, including PostgreSQL |

Seed validation and the dependency audit keep their existing rules. The setup job compares the merge commit tested by
GitHub with its base parent and checks both names when a file moves. If the merge or diff can't be confirmed, run all
suites. Main pushes still run the full workflow before the same deployment steps. The existing GitHub Actions bot
job selection is unchanged. No branch protection rules have changed.

Run the routing tests locally with `python -m pytest tests/test_ci_scope.py`. When something becomes a cross-language
input, make its path use the full scope and add an example to the routing tests. New unknown paths already run everything.
