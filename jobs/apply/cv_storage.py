"""In-memory Supabase Storage retrieval of candidate CVs (for drafted answers). Zero-disk: reads into io.BytesIO."""

from __future__ import annotations

import io
import mimetypes
import os

import httpx

import config

MIME_TYPE_MAP = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/msword",
}


def get_content_type_for_filename(filename: str) -> str:
    """Resolve MIME type from file extension with fallback to standard mimetypes."""
    _, ext = os.path.splitext(filename.lower())
    if ext in MIME_TYPE_MAP:
        return MIME_TYPE_MAP[ext]
    guessed, _ = mimetypes.guess_type(filename)
    return guessed or "application/octet-stream"


def safe_object_path(storage_path: str, owner_id: str) -> str:
    """Return a normalized object path that is provably inside the owner's folder.

    The worker reads/writes with the service-role key, which bypasses storage RLS, so the path must be
    bound to the owner here: first segment == owner auth UUID, no empty/dot segments, no encoded or
    backslash tricks.
    """
    if not storage_path or not storage_path.strip():
        raise ValueError("storage_path must not be empty")
    if not owner_id or not str(owner_id).strip():
        raise ValueError("owner_id is required to bind a storage path to its owner")
    clean = storage_path.lstrip("/")
    segments = clean.split("/")
    if len(segments) < 2 or any(seg in ("", ".", "..") for seg in segments):
        raise ValueError("storage_path must be <owner>/<file> without empty or dot segments")
    if any(ch in clean for ch in ("\\", "%", "?", "#")) or any(ord(ch) < 32 for ch in clean):
        raise ValueError("storage_path contains forbidden characters")
    if segments[0].lower() != str(owner_id).strip().lower():
        raise ValueError("storage_path is outside the owner's folder")
    return clean


def download_resume_stream(
    storage_path: str,
    bucket: str = "resumes",
    client: httpx.Client | None = None,
    supabase_url: str | None = None,
    service_role_key: str | None = None,
    owner_id: str | None = None,
) -> tuple[io.BytesIO, str, str]:
    """Download candidate CV directly into an in-memory stream without disk storage.

    Returns:
        tuple[io.BytesIO, str, str]: (in_memory_stream, filename, content_type)
    """
    base_url = (config.SUPABASE_URL if supabase_url is None else supabase_url).rstrip("/")
    api_key = config.SUPABASE_SERVICE_ROLE_KEY if service_role_key is None else service_role_key

    if not base_url or not api_key:
        raise ValueError("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured for storage operations")

    clean_path = safe_object_path(storage_path, owner_id or "")
    url = f"{base_url}/storage/v1/object/authenticated/{bucket}/{clean_path}"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "apikey": api_key,
    }

    filename = os.path.basename(clean_path)
    content_type = get_content_type_for_filename(filename)

    def _fetch(cli: httpx.Client) -> bytes:
        resp = cli.get(url, headers=headers, timeout=15.0)
        resp.raise_for_status()
        return resp.content

    if client:
        content = _fetch(client)
    else:
        with httpx.Client() as cli:
            content = _fetch(cli)

    stream = io.BytesIO(content)
    stream.seek(0)
    return stream, filename, content_type
