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

## Maintaining the classifier

When adding or moving tests or fixtures, check `scripts/ci_scope.py` in the same PR. If a new path or shared dependency is not covered by the existing rule, update the classifier and add a routing case to `tests/test_ci_scope.py`. Include the test, fixtures, configuration and inputs from the other stack. If the current rule already covers them, say so in the PR rather than adding a redundant rule. Use full CI when the dependencies are unclear.

## Batching releases

For a batch of feature PRs, use `dev` as the integration branch only after it has a full CI run and is confirmed not to trigger deployment or production sync. Test the combined changes there, then open a `dev` to `main` release PR. Keep both long-lived branches. Delete a merged feature branch only after verifying the merge and confirming its tip hasn't moved and no other PR uses it.
