"""Greenhouse Boards API v1 question schema reader, for remote fill plans. Nothing here submits an application:
Greenhouse accepts applications only with the employer's API key (#48).

- GET https://boards-api.greenhouse.io/v1/boards/{token}/jobs/{id}?questions=true
"""

from __future__ import annotations

import logging
from typing import Any
from urllib.parse import parse_qs, urlparse

import httpx

from jobs.apply.base import (
    QuestionOption,
    QuestionType,
    ScreeningQuestion,
)
from models import JobPosting

logger = logging.getLogger(__name__)


def extract_greenhouse_identifiers(posting: JobPosting) -> tuple[str, str]:
    """Extract (board_token, job_id) from job posting record or URL."""
    job_id = str(posting.get("external_id") or "").strip()
    board_token = str(posting.get("ats_identifier") or "").strip()

    if board_token and job_id:
        return board_token, job_id

    url = posting.get("url") or ""
    if url:
        parsed = urlparse(url)
        path_parts = [p for p in parsed.path.strip("/").split("/") if p]
        # Example: https://boards.greenhouse.io/stripe/jobs/123456 or /embed/job_app?for=stripe&token=123456
        if "greenhouse.io" in parsed.netloc:
            query_params = parse_qs(parsed.query)
            if "for" in query_params and not board_token:
                board_token = query_params["for"][0]
            if "token" in query_params and not job_id:
                job_id = query_params["token"][0]

            if not (board_token and job_id):
                if len(path_parts) >= 3 and path_parts[1] == "jobs":
                    if not board_token:
                        board_token = path_parts[0]
                    if not job_id:
                        job_id = path_parts[2]
                elif len(path_parts) >= 1 and not board_token and path_parts[0] != "embed":
                    board_token = path_parts[0]

    return board_token, job_id


class GreenhouseSubmitter:
    """Reads a Greenhouse posting and its screening questions (the name predates #48; it no longer submits)."""

    def __init__(self, client: httpx.AsyncClient | None = None) -> None:
        self.client = client

    async def fetch_questions(self, posting: JobPosting) -> list[ScreeningQuestion]:
        """Fetch and parse live screening questions for Greenhouse job opening."""
        return self.parse_questions(await self.fetch_job(posting))

    async def fetch_job(self, posting: JobPosting) -> dict[str, Any]:
        """The public job JSON with its questions; `content` is the escaped-HTML description (#59)."""
        board_token, job_id = extract_greenhouse_identifiers(posting)
        if not board_token or not job_id:
            raise ValueError(f"Missing Greenhouse board_token or job_id in posting: {posting.get('title')}")

        url = f"https://boards-api.greenhouse.io/v1/boards/{board_token}/jobs/{job_id}"
        params = {"questions": "true"}

        async def _fetch(cli: httpx.AsyncClient) -> httpx.Response:
            return await cli.get(url, params=params, timeout=15.0)

        if self.client:
            resp = await _fetch(self.client)
        else:
            async with httpx.AsyncClient() as cli:
                resp = await _fetch(cli)

        resp.raise_for_status()
        data = resp.json()
        if not isinstance(data, dict):  # a list or null would break parse_questions with AttributeError
            raise ValueError(f"Greenhouse job JSON is {type(data).__name__}, not an object")
        return data

    @staticmethod
    def parse_questions(data: dict[str, Any]) -> list[ScreeningQuestion]:
        """Parse the `questions` and the EEOC `compliance` questions of a job JSON from `fetch_job`."""
        raw_questions = list(data.get("questions") or [])
        # shortcut: `compliance` is assumed to hold {"questions": [...]} shaped like `questions`, with no `id` (seen
        # only in summary, 2026-11-23); `demographic_questions` (newer boards) is not read. Check a live job JSON.
        for section in data.get("compliance") or []:
            if isinstance(section, dict):
                raw_questions += [q for q in section.get("questions") or [] if isinstance(q, dict)]

        parsed_questions: list[ScreeningQuestion] = []
        for q in raw_questions:
            q_id = q.get("id") or 0
            label = (q.get("label") or "").strip()
            required = bool(q.get("required", False))
            fields = q.get("fields") or []

            raw_field_name: str | None = None
            q_type = QuestionType.SHORT_TEXT
            options: list[QuestionOption] = []

            if fields:
                primary_field = fields[0]
                raw_field_name = primary_field.get("name")
                field_type = primary_field.get("type", "input_text")

                if field_type == "textarea":
                    q_type = QuestionType.LONG_TEXT
                elif field_type == "multi_value_single_select":
                    q_type = QuestionType.SINGLE_SELECT
                    for v in primary_field.get("values") or []:
                        opt_id = v.get("value") if "value" in v else v.get("id")
                        opt_label = v.get("label") or str(opt_id)
                        options.append(QuestionOption(id=opt_id, label=opt_label))
                elif field_type == "multi_value_multi_select":
                    q_type = QuestionType.MULTI_SELECT
                    for v in primary_field.get("values") or []:
                        opt_id = v.get("value") if "value" in v else v.get("id")
                        opt_label = v.get("label") or str(opt_id)
                        options.append(QuestionOption(id=opt_id, label=opt_label))
                elif field_type == "input_file":
                    q_type = QuestionType.FILE
                elif field_type == "boolean":
                    q_type = QuestionType.BOOLEAN
                else:
                    q_type = QuestionType.SHORT_TEXT

            if not raw_field_name:
                raw_field_name = f"question_{q_id}"

            parsed_questions.append(
                ScreeningQuestion(
                    id=q_id,
                    label=label,
                    question_type=q_type,
                    required=required,
                    options=options,
                    raw_field_name=raw_field_name,
                    description=q.get("description"),
                )
            )

        return parsed_questions
