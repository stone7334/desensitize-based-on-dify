"""Tests for the detection-only "segment only, no index" toggle.

Covers the code_dictionary-backed flag helpers and the IndexingRunner
finalise path that completes segments/documents without touching any vector
or keyword index.
"""

import types
from unittest.mock import MagicMock

import pytest
from sqlalchemy.dialects import postgresql

from core.indexing_runner import IndexingRunner
from internal.masking_common import (
    SEGMENT_ONLY_METADATA_KEY,
    is_segment_only_document,
    load_segment_only_enabled,
)
from models.dataset import DocumentSegment
from models.enums import IndexingStatus, SegmentStatus

# ---------------------------------------------------------------------------
# is_segment_only_document
# ---------------------------------------------------------------------------


def test_is_segment_only_document_true_only_for_explicit_marker():
    assert is_segment_only_document({SEGMENT_ONLY_METADATA_KEY: True}) is True
    assert is_segment_only_document({SEGMENT_ONLY_METADATA_KEY: "true"}) is False
    assert is_segment_only_document({SEGMENT_ONLY_METADATA_KEY: False}) is False
    assert is_segment_only_document({"other": 1}) is False
    assert is_segment_only_document(None) is False
    assert is_segment_only_document({}) is False


# ---------------------------------------------------------------------------
# load_segment_only_enabled
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    ("code_name", "expected"),
    [
        ("1", True),
        (" 1 ", True),
        ("true", True),
        ("YES", True),
        ("on", True),
        ("0", False),
        ("false", False),
        ("off", False),
        ("", False),
    ],
)
def test_load_segment_only_enabled_parses_truthy_values(monkeypatch, code_name, expected):
    fake_session = MagicMock()
    fake_session.scalar.return_value = types.SimpleNamespace(code_name=code_name)
    monkeypatch.setattr("extensions.ext_database.db.session", fake_session)

    assert load_segment_only_enabled() is expected


def test_load_segment_only_enabled_defaults_false_when_row_missing(monkeypatch):
    fake_session = MagicMock()
    fake_session.scalar.return_value = None
    monkeypatch.setattr("extensions.ext_database.db.session", fake_session)

    assert load_segment_only_enabled() is False


# ---------------------------------------------------------------------------
# IndexingRunner._finalize_segment_only
# ---------------------------------------------------------------------------

def test_finalize_segment_only_completes_segments_and_document(monkeypatch):
    runner = IndexingRunner()
    document = types.SimpleNamespace(id="doc-1")

    fake_session = MagicMock()
    monkeypatch.setattr("core.indexing_runner.db.session", fake_session)

    status_calls = []

    def fake_update_status(document_id, after_indexing_status, extra_update_params=None):
        status_calls.append((document_id, after_indexing_status, extra_update_params))

    monkeypatch.setattr(runner, "_update_document_index_status", fake_update_status)

    runner._finalize_segment_only(document)  # type: ignore[arg-type]

    # One UPDATE targeting document_segments rows still in INDEXING.
    assert fake_session.execute.call_count == 1
    stmt = fake_session.execute.call_args.args[0]
    assert stmt.table.name == DocumentSegment.__tablename__
    compiled = stmt.compile(dialect=postgresql.dialect())
    assert compiled.params["status"] == SegmentStatus.COMPLETED
    assert compiled.params["enabled"] is True
    assert "completed_at" in compiled.params
    fake_session.commit.assert_called_once()

    # Document is marked COMPLETED with zero tokens, no vector data involved.
    assert len(status_calls) == 1
    doc_id, after_status, extra = status_calls[0]
    assert doc_id == "doc-1"
    assert after_status == IndexingStatus.COMPLETED
    assert extra is not None
