"""db/schema.sql on a real, throwaway PostgreSQL: the security rules are checked by running them as the web role.

test_schema_security.py only reads the SQL text; this applies it (twice, as every deploy does) and tries forbidden
writes as a signed-in user. Needs SCHEMA_TEST_DATABASE_URL pointing at a local database it may change (CI starts
one); it refuses any other host, so it can never touch staging or production.
"""

import json
import os
import uuid
from urllib.parse import urlsplit

import psycopg
import pytest

import config
from db import queries

URL = os.environ.get("SCHEMA_TEST_DATABASE_URL", "")

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not URL, reason="SCHEMA_TEST_DATABASE_URL is not set"),
]


@pytest.fixture(scope="module")
def db():
    assert urlsplit(URL).hostname in ("localhost", "127.0.0.1"), "schema tests run only against a local database"
    conn = psycopg.connect(URL, autocommit=True)
    with conn.cursor() as cur:
        # Supabase's web roles and its default grants, which the schema then narrows down.
        cur.execute(
            """
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                    CREATE ROLE authenticated NOLOGIN;
                END IF;
            END $$;
            GRANT USAGE ON SCHEMA public TO anon, authenticated;
            ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
            """
        )
        schema = queries.SCHEMA_PATH.read_text()
        cur.execute(schema)
        cur.execute(schema)  # idempotent: CI applies it on every push to main
        cur.execute("GRANT USAGE ON SCHEMA auth TO authenticated")

        ids: dict[str, object] = {}
        for who in ("a", "b"):
            auth_id = uuid.uuid4()
            cur.execute("INSERT INTO auth.users (id, email) VALUES (%s, %s)", (auth_id, f"{auth_id}@example.com"))
            cur.execute(
                """
                INSERT INTO users (auth_user_id, email, profile_filters, screening_defaults, gdpr_consent_at)
                VALUES (%s, %s, '{}', '{}', NOW()) RETURNING id
                """,
                (auth_id, f"{auth_id}@example.com"),
            )
            ids[f"{who}_auth"], ids[f"{who}_user"] = auth_id, cur.fetchone()[0]
        cur.execute(
            "INSERT INTO companies (name, ats_platform, ats_identifier) VALUES ('Co', 'greenhouse', %s) RETURNING id",
            (f"co-{uuid.uuid4()}",),
        )
        ids["company"] = cur.fetchone()[0]
        cur.execute(
            "INSERT INTO job_postings (external_id, company_id, title) VALUES ('j1', %s, 'Junior Dev') RETURNING id",
            (ids["company"],),
        )
        ids["job"] = cur.fetchone()[0]
        for who in ("a", "b"):
            cur.execute(
                "INSERT INTO applications (user_id, job_posting_id, status) VALUES (%s, %s, 'manual_apply') RETURNING id",
                (ids[f"{who}_user"], ids["job"]),
            )
            ids[f"{who}_app"] = cur.fetchone()[0]
    yield conn, ids
    conn.close()


def run_as(conn, auth_id, sql: str, params: tuple = ()) -> int:
    """One statement as the signed-in web user `auth_id`, rolled back afterwards. Returns the rows it changed."""
    with conn.cursor() as cur, conn.transaction():
        cur.execute("SET LOCAL ROLE authenticated")
        cur.execute("SELECT set_config('request.jwt.claim.sub', %s, true)", (str(auth_id),))
        cur.execute(sql, params)
        changed = cur.rowcount
        raise psycopg.Rollback()
    return changed


def test_a_user_may_mark_their_own_application_applied(db):
    conn, ids = db
    assert (
        run_as(conn, ids["a_auth"], "UPDATE applications SET status = 'submitted' WHERE id = %s", (ids["a_app"],)) == 1
    )


def test_a_user_cannot_touch_another_users_application(db):
    conn, ids = db
    assert (
        run_as(conn, ids["a_auth"], "UPDATE applications SET status = 'submitted' WHERE id = %s", (ids["b_app"],)) == 0
    )


@pytest.mark.parametrize(
    "assignment",
    ["attempts = 99", "status = 'submitting'", "applied_at = NOW()"],
)
def test_a_user_may_change_only_the_status_and_only_between_allowed_states(db, assignment):
    conn, ids = db
    with pytest.raises(psycopg.errors.RaiseException):
        run_as(conn, ids["a_auth"], f"UPDATE applications SET {assignment} WHERE id = %s", (ids["a_app"],))


def test_resume_path_must_stay_in_the_users_own_folder(db):
    conn, ids = db
    sql = "UPDATE users SET resume_storage_path = %s WHERE id = %s"
    assert run_as(conn, ids["a_auth"], sql, (f"{ids['a_auth']}/cv.pdf", ids["a_user"])) == 1
    for path in (f"{ids['b_auth']}/cv.pdf", f"{ids['a_auth']}/../{ids['b_auth']}/cv.pdf"):
        with pytest.raises(psycopg.errors.RaiseException):
            run_as(conn, ids["a_auth"], sql, (path, ids["a_user"]))


def test_a_user_cannot_redirect_their_digest_to_another_address(db):
    conn, ids = db
    # email is not on the allow-list of columns a user may write (the trigger is a second line of defence).
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        run_as(conn, ids["a_auth"], "UPDATE users SET email = 'victim@example.com' WHERE id = %s", (ids["a_user"],))


def test_profile_filters_must_be_an_object(db):
    conn, ids = db
    sql = "UPDATE users SET profile_filters = %s::jsonb WHERE id = %s"
    assert run_as(conn, ids["a_auth"], sql, (json.dumps({"locations": ["Berlin"]}), ids["a_user"])) == 1
    with pytest.raises(psycopg.errors.CheckViolation):
        run_as(conn, ids["a_auth"], sql, ("[1]", ids["a_user"]))


def test_web_users_cannot_write_the_shared_catalog(db):
    conn, ids = db
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        run_as(conn, ids["a_auth"], "UPDATE job_postings SET title = 'x' WHERE id = %s", (ids["job"],))


def test_only_accounts_with_a_users_row_can_read_the_shared_catalog(db):
    conn, ids = db
    stranger = uuid.uuid4()  # signed in with Google, but has no users row
    with conn.cursor() as cur:
        cur.execute("INSERT INTO auth.users (id, email) VALUES (%s, %s)", (stranger, f"{stranger}@example.com"))
    for table in ("companies", "job_postings"):
        assert run_as(conn, ids["a_auth"], f"SELECT id FROM {table}") >= 1
        assert run_as(conn, stranger, f"SELECT id FROM {table}") == 0


def test_any_signed_in_account_gets_its_own_users_row(db):
    conn, _ = db
    newcomer = uuid.uuid4()  # signed in with Google for the first time
    with conn.cursor() as cur:
        cur.execute("INSERT INTO auth.users (id, email) VALUES (%s, %s)", (newcomer, f"{newcomer}@example.com"))
    with conn.cursor() as cur, conn.transaction():
        cur.execute("SET LOCAL ROLE authenticated")
        cur.execute("SELECT set_config('request.jwt.claim.sub', %s, true)", (str(newcomer),))
        cur.execute("SELECT ensure_user_row()")
        cur.execute("SELECT ensure_user_row()")  # every sign-in calls it
        cur.execute("SELECT auth_user_id, email FROM users")  # RLS: only their own row is visible
        assert cur.fetchall() == [(newcomer, f"{newcomer}@example.com")]
        cur.execute("SELECT count(*) FROM job_postings")
        assert cur.fetchone()[0] >= 1
        raise psycopg.Rollback()


def test_touch_seen_jobs_refreshes_last_seen_at(db, monkeypatch):
    conn, ids = db
    with conn.cursor() as cur:
        cur.execute("UPDATE job_postings SET last_seen_at = NOW() - INTERVAL '40 days' WHERE id = %s", (ids["job"],))
    monkeypatch.setattr(config, "DATABASE_URL", URL)
    try:
        assert queries.touch_seen_jobs([{"external_id": "j1", "company_id": ids["company"]}]) == 1
    finally:
        queries.close_pool()
    with conn.cursor() as cur:
        cur.execute("SELECT last_seen_at > NOW() - INTERVAL '1 minute' FROM job_postings WHERE id = %s", (ids["job"],))
        assert cur.fetchone()[0] is True


def test_submitted_today_in_the_digest_follows_the_day_the_role_was_applied_to(db, monkeypatch):
    conn, ids = db
    # (created, applied) as offsets from the start of today, so the order does not depend on the clock and no row
    # slips into yesterday near midnight. Each role was applied to after it was staged.
    rows = {
        "staged_earlier_applied_today": ("-3 days 9 hours", "20 minutes"),
        "applied_yesterday": ("-5 days", "-1 day 10 hours"),
        "legacy_created_today": ("10 minutes", None),  # from before applied_at was recorded
        "legacy_created_earlier": ("-2 days", None),
    }
    apps: dict[str, tuple[int, object]] = {}
    jobs: list[int] = []
    with conn.cursor() as cur:
        try:
            for name, (created, applied) in rows.items():
                cur.execute(
                    "INSERT INTO job_postings (external_id, company_id, title) VALUES (%s, %s, %s) RETURNING id",
                    (f"digest-{uuid.uuid4()}", ids["company"], name),
                )
                jobs.append(cur.fetchone()[0])
                cur.execute(
                    """
                    INSERT INTO applications (user_id, job_posting_id, status, created_at, applied_at)
                    VALUES (%s, %s, 'submitted', CURRENT_DATE + %s::interval, CURRENT_DATE + %s::interval)
                    RETURNING id, created_at
                    """,
                    (ids["a_user"], jobs[-1], created, applied),
                )
                app_id, created_at = cur.fetchone()
                apps[name] = (app_id, created_at)

            monkeypatch.setattr(config, "DATABASE_URL", URL)
            try:
                activity = queries.get_user_recent_application_activity(ids["a_user"])
            finally:
                queries.close_pool()
        finally:
            cur.execute("DELETE FROM applications WHERE id = ANY(%s)", ([a for a, _ in apps.values()],))
            cur.execute("DELETE FROM job_postings WHERE id = ANY(%s)", (jobs,))

    ours = {app_id for app_id, _ in apps.values()}
    submitted = [
        (r["application_id"], r["created_at"]) for r in activity["submitted_today"] if r["application_id"] in ours
    ]
    # Newest application first, and the digest still shows when each role was first staged.
    assert submitted == [apps["staged_earlier_applied_today"], apps["legacy_created_today"]]


def test_the_daily_cap_of_remote_sessions_is_enforced_by_the_database(db):
    conn, ids = db
    insert = "INSERT INTO remote_apply_sessions (application_id, user_id, provider) VALUES (%s, %s, 'browserbase')"
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO remote_apply_sessions (application_id, user_id, provider, status) "
            "SELECT %s, %s, 'browserbase', 'expired' FROM generate_series(1, 5)",
            (ids["a_app"], ids["a_user"]),
        )
    try:
        with pytest.raises(psycopg.errors.RaiseException):
            run_as(conn, ids["a_auth"], insert, (ids["a_app"], ids["a_user"]))
        assert run_as(conn, ids["b_auth"], insert, (ids["b_app"], ids["b_user"])) == 1  # the cap is per user
    finally:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM remote_apply_sessions WHERE user_id IN (%s, %s)", (ids["a_user"], ids["b_user"]))


# Every column the Settings page writes (web/src/routes/(app)/settings/+page.server.ts), in the shapes it writes them.
SETTINGS_WRITES = [
    "screening_defaults = '{}'::jsonb, profile_filters = '{}'::jsonb, resume_data = '{}'::jsonb",
    "resume_storage_path = '{auth}/cv.pdf', resume_filename = 'cv.pdf', resume_content_type = 'application/pdf', "
    "resume_uploaded_at = NOW()",
    "auto_apply_mode = 'disabled'",
    "llm_drafts_enabled = TRUE",
]


@pytest.mark.parametrize("assignment", SETTINGS_WRITES)
def test_what_settings_writes_stays_writable(db, assignment):
    conn, ids = db
    sql = f"UPDATE users SET {assignment.replace('{auth}', str(ids['a_auth']))} WHERE id = %s"
    assert run_as(conn, ids["a_auth"], sql, (ids["a_user"],)) == 1


@pytest.mark.parametrize(
    "assignment",
    [
        "auth_user_id = gen_random_uuid()",
        "gdpr_consent_at = NOW()",
        "max_apps_per_company = 99",
        "resume_confirmed_at = NOW()",
        "created_at = NOW()",
    ],
)
def test_a_user_cannot_write_columns_outside_the_allow_list(db, assignment):
    conn, ids = db
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        run_as(conn, ids["a_auth"], f"UPDATE users SET {assignment} WHERE id = %s", (ids["a_user"],))


def test_authenticated_has_no_table_wide_privileges_on_the_tables_the_schema_locks_down(db):
    """Every REVOKE/GRANT ran: a skipped one would leave Supabase's default ALL grants in place."""
    conn, _ = db
    with conn.cursor() as cur:
        cur.execute(
            """
            SELECT table_name, privilege_type FROM information_schema.table_privileges
            WHERE grantee = 'authenticated' AND table_schema = 'public'
              AND table_name IN ('users', 'remote_apply_sessions', 'user_answers', 'companies', 'job_postings',
                                 'application_fill_plans')
              AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
            """
        )
        # Only user_answers keeps a table-wide privilege: DELETE of one's own saved answers, bounded by its policy.
        assert cur.fetchall() == [("user_answers", "DELETE")]
        cur.execute(
            """
            SELECT column_name FROM information_schema.column_privileges
            WHERE grantee = 'authenticated' AND table_name = 'remote_apply_sessions' AND privilege_type = 'UPDATE'
            """
        )
        assert "started_at" not in {r[0] for r in cur.fetchall()}


def test_a_finished_fill_session_cannot_be_reopened(db):
    conn, ids = db
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO remote_apply_sessions (application_id, user_id, provider, status) "
            "VALUES (%s, %s, 'browserbase', 'expired') RETURNING id",
            (ids["b_app"], ids["b_user"]),
        )
        row = cur.fetchone()[0]
    try:
        with pytest.raises(psycopg.errors.RaiseException, match="finished"):
            run_as(conn, ids["b_auth"], "UPDATE remote_apply_sessions SET status = 'open' WHERE id = %s", (row,))
    finally:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM remote_apply_sessions WHERE id = %s", (row,))


def test_an_open_fill_session_can_still_be_closed_by_its_owner(db):
    conn, ids = db
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO remote_apply_sessions (application_id, user_id, provider) "
            "VALUES (%s, %s, 'browserbase') RETURNING id",
            (ids["b_app"], ids["b_user"]),
        )
        row = cur.fetchone()[0]
    try:
        assert (
            run_as(conn, ids["b_auth"], "UPDATE remote_apply_sessions SET status = 'abandoned' WHERE id = %s", (row,))
            == 1
        )
    finally:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM remote_apply_sessions WHERE id = %s", (row,))


# fill-fact-answers: users save their own answers from the answer panel.
SAVE_ANSWER = "INSERT INTO user_answers (user_id, question, question_key, answer) VALUES (%s, %s, %s, %s)"


def test_a_user_may_save_their_own_answer_but_not_another_users(db):
    conn, ids = db
    assert run_as(conn, ids["a_auth"], SAVE_ANSWER, (ids["a_user"], "Notice period?", "notice period", "1 month")) == 1
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        run_as(conn, ids["a_auth"], SAVE_ANSWER, (ids["b_user"], "Notice period?", "notice period", "1 month"))


def test_saved_answers_keep_their_length_limits(db):
    conn, ids = db
    with pytest.raises(psycopg.errors.CheckViolation):
        run_as(conn, ids["a_auth"], SAVE_ANSWER, (ids["a_user"], "Q", "q", "x" * 1001))
    with pytest.raises(psycopg.errors.CheckViolation):
        run_as(conn, ids["a_auth"], SAVE_ANSWER, (ids["a_user"], "q" * 501, "q", "a"))


def test_a_user_cannot_set_other_columns_when_saving(db):
    conn, ids = db
    sql = "INSERT INTO user_answers (user_id, question, question_key, answer, first_seen_at) VALUES (%s, 'Q', 'q', 'a', NOW())"
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        run_as(conn, ids["a_auth"], sql, (ids["a_user"],))


def test_the_saved_answers_cap_is_enforced_for_users_by_the_database(db):
    conn, ids = db
    with conn.cursor() as cur:
        cur.execute(
            "INSERT INTO user_answers (user_id, question, question_key) "
            "SELECT %s, 'Q' || n, 'q' || n FROM generate_series(1, 200) AS n",
            (ids["a_user"],),
        )  # the backend is not capped by the trigger
    try:
        with pytest.raises(psycopg.errors.RaiseException, match="cap"):
            run_as(conn, ids["a_auth"], SAVE_ANSWER, (ids["a_user"], "New?", "new", "a"))
        assert run_as(conn, ids["b_auth"], SAVE_ANSWER, (ids["b_user"], "New?", "new", "a")) == 1  # per user
        # Another user's 200 rows stay invisible.
        with conn.cursor() as cur, conn.transaction():
            cur.execute("SET LOCAL ROLE authenticated")
            cur.execute("SELECT set_config('request.jwt.claim.sub', %s, true)", (str(ids["b_auth"]),))
            cur.execute("SELECT count(*) FROM user_answers WHERE user_id = %s", (ids["a_user"],))
            assert cur.fetchone()[0] == 0
    finally:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM user_answers WHERE user_id IN (%s, %s)", (ids["a_user"], ids["b_user"]))
