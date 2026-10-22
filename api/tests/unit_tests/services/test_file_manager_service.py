"""Unit tests for file_manager_service and upload_session_service pure logic.

Covers the parts that don't require a live database:

- :func:`_validate_folder_name` — folder-name rejection rules
- :func:`FileManagerService.make_file_storage_key` / ``make_chunk_storage_key``
  — storage-key layout invariants
- :func:`get_size_limit_mb_for_ext` / :func:`enforce_size_limit` — the
  DOC_SIZE / VIDEO_SIZE / AUDIO_SIZE bucketing driven by file extension
- :func:`get_upload_limits` cache-fallback behaviour when the
  code_dictionary rows are missing

The DB-touching CRUD paths (folder CRUD, file CRUD, session state
machine) are covered by integration tests; here we only assert the pure
helpers stay honest.
"""

from unittest.mock import patch

import pytest

from services import file_manager_service as fms
from services import upload_session_service as uss


def _limits(**overrides: int) -> dict[str, int]:
    """Build a limits dict from the service defaults with test overrides."""
    return {**fms._DEFAULT_LIMITS, **overrides}


# ---------------------------------------------------------------------------
# Folder-name validation
# ---------------------------------------------------------------------------


class TestValidateFolderName:
    def test_strips_surrounding_whitespace(self):
        assert fms._validate_folder_name("  hello  ") == "hello"

    def test_rejects_empty(self):
        with pytest.raises(ValueError, match="不能为空"):
            fms._validate_folder_name("   ")

    def test_rejects_dot_and_dotdot(self):
        with pytest.raises(ValueError):
            fms._validate_folder_name(".")
        with pytest.raises(ValueError):
            fms._validate_folder_name("..")

    def test_rejects_path_separators(self):
        with pytest.raises(ValueError):
            fms._validate_folder_name("a/b")
        with pytest.raises(ValueError):
            fms._validate_folder_name("a\\b")

    def test_rejects_control_characters(self):
        with pytest.raises(ValueError):
            fms._validate_folder_name("a\x00b")
        with pytest.raises(ValueError):
            fms._validate_folder_name("a\x1fb")

    def test_rejects_overlong(self):
        with pytest.raises(ValueError, match="过长"):
            fms._validate_folder_name("x" * 256)

    def test_accepts_chinese(self):
        assert fms._validate_folder_name("我的文件夹") == "我的文件夹"


# ---------------------------------------------------------------------------
# Storage-key layout
# ---------------------------------------------------------------------------


class TestStorageKeys:
    def test_file_key_scoped_by_tenant_and_owner(self):
        key = fms.FileManagerService.make_file_storage_key(
            tenant_id="t-1", owner_id="u-1", ext="pdf"
        )
        assert key.startswith("user_uploads/t-1/u-1/")
        assert key.endswith(".pdf")
        # UUID segment between prefix and extension
        uuid_part = key.rsplit("/", 1)[1][: -len(".pdf")]
        assert len(uuid_part) == 36  # uuid4 canonical form

    def test_chunk_key_zero_padded(self):
        key = fms.FileManagerService.make_chunk_storage_key(
            session_id="s-1", chunk_index=7
        )
        assert key == "user_uploads_chunks/s-1/000007"

    def test_chunk_key_large_index(self):
        key = fms.FileManagerService.make_chunk_storage_key(
            session_id="s-1", chunk_index=123456
        )
        assert key == "user_uploads_chunks/s-1/123456"


# ---------------------------------------------------------------------------
# Size-limit categorisation
# ---------------------------------------------------------------------------


class TestSizeLimitForExt:
    """Bucket assignment for the three uploadcfg rows."""

    @pytest.fixture(autouse=True)
    def _reset_limits_cache(self):
        # Each test starts with a clean cache so get_upload_limits is
        # forced through the patched DB lookup.
        fms._limits_cache["expires_at"] = 0.0
        fms._limits_cache["values"] = dict(fms._DEFAULT_LIMITS)
        yield
        fms._limits_cache["expires_at"] = 0.0
        fms._limits_cache["values"] = dict(fms._DEFAULT_LIMITS)

    def _stub_limits(self, overrides: dict[str, int]):
        values = dict(fms._DEFAULT_LIMITS)
        values.update(overrides)
        return patch.object(fms, "get_upload_limits", return_value=values)

    def test_video_goes_to_video_bucket(self):
        with self._stub_limits({"VIDEO_SIZE": 200}):
            # Patch the symbol imported into upload_session_service.
            with patch.object(uss, "get_upload_limits", return_value=_limits(VIDEO_SIZE=200)):
                limit, label = uss.get_size_limit_mb_for_ext("mp4")
                assert limit == 200
                assert label == "视频"

    def test_audio_goes_to_audio_bucket(self):
        with patch.object(uss, "get_upload_limits", return_value=_limits(AUDIO_SIZE=75)):
            limit, label = uss.get_size_limit_mb_for_ext("mp3")
            assert limit == 75
            assert label == "音频"

    def test_document_goes_to_doc_bucket(self):
        with patch.object(uss, "get_upload_limits", return_value=_limits(DOC_SIZE=25)):
            limit, label = uss.get_size_limit_mb_for_ext("pdf")
            assert limit == 25
            assert label == "文档"

    def test_unknown_extension_falls_back_to_doc_bucket(self):
        with patch.object(uss, "get_upload_limits", return_value=_limits()):
            limit, label = uss.get_size_limit_mb_for_ext("zip")
            assert limit == 10
            assert label == "文档"

    def test_extension_matching_is_case_insensitive(self):
        with patch.object(uss, "get_upload_limits", return_value=_limits()):
            limit, _ = uss.get_size_limit_mb_for_ext("MP4")
            assert limit == 100


class TestEnforceSizeLimit:
    def test_allows_exactly_at_limit(self):
        with patch.object(uss, "get_upload_limits", return_value=_limits()):
            uss.enforce_size_limit(ext="pdf", size_bytes=10 * 1024 * 1024)

    def test_rejects_one_byte_over(self):
        with patch.object(uss, "get_upload_limits", return_value=_limits()):
            with pytest.raises(ValueError, match="超出上限"):
                uss.enforce_size_limit(ext="pdf", size_bytes=10 * 1024 * 1024 + 1)


# ---------------------------------------------------------------------------
# get_upload_limits fallback (no DB rows)
# ---------------------------------------------------------------------------


class TestGetUploadLimits:
    def test_defaults_used_when_db_returns_nothing(self):
        # Force cache expiry, then stub the SQL call to return no rows.
        fms._limits_cache["expires_at"] = 0.0

        class _StubScalars:
            def all(self):
                return []

        with patch.object(fms.db, "session") as mock_session:
            mock_session.scalars.return_value = _StubScalars()
            values = fms.get_upload_limits(force_refresh=True)
        assert values == fms._DEFAULT_LIMITS
