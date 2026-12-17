"""Unit test for the unmatched-entity backfill in video frame detection.

Model-detected entities that match no OCR line (row filtered by
``_row_too_small`` or mis-recognized by OCR so exact matching fails) must NOT
be silently dropped: they are appended to the report with
``frame_unmatched=True`` and no time anchor / bbox, so the sidebar still
lists them.  All heavy dependencies (OCR, detection model, DB settings) are
monkeypatched — the test exercises only the backfill / dedup bookkeeping in
``internal.video_mask.masker._detect_frames_batch``.
"""

import types

import pytest

from internal.paddle_ocr import ocr_infer
from internal.raner_local import raner_infer
from internal.video_mask import masker


def _line(text: str):
    """Minimal OcrLine stand-in: text + quad + char boxes."""
    return types.SimpleNamespace(
        text=text,
        quad=[(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)],
        char_boxes=None,
    )


def _page(lines: list[str]):
    return types.SimpleNamespace(
        lines=[_line(t) for t in lines],
        image_width=100.0,
        image_height=100.0,
    )


@pytest.fixture(autouse=True)
def _patch_deps(monkeypatch):
    """Stub OCR + detection + settings so the test needs no model/DB."""
    pages = {
        0: _page(["腾讯会议", "吴昊"]),
        1: _page(["姜婉莹"]),
    }
    monkeypatch.setattr(masker, "_ocr_single_frame", lambda path, *_args: pages.get(int(path)))
    monkeypatch.setattr(ocr_infer, "_load_ocr_models_root", lambda: "D:/test/paddleocr_models")
    monkeypatch.setattr(masker, "load_video_min_row_height_ratio", lambda: 0.0)
    monkeypatch.setattr(masker, "load_ocr_batch_max_chars", lambda: 4100)
    monkeypatch.setattr(masker, "load_ocr_batch_split", lambda: True)
    monkeypatch.setattr(masker, "load_ocr_para_split", lambda: True)
    monkeypatch.setattr(masker, "split_text_by_chars", lambda text, _n: [(0, len(text))])
    monkeypatch.setattr(ocr_infer, "is_ocr_available", lambda: True)

    from internal.memprivacy import memprivacy_infer

    monkeypatch.setattr(memprivacy_infer, "load_memprivacy_scope_context", lambda: None)

    model_entities = [
        # matched on frame 0
        {"entity_text": "吴昊", "entity_type": "姓名", "start": 5, "end": 7, "prob": 0.9},
        # model returned the same name twice (two occurrences in global text)
        {"entity_text": "吴昊", "entity_type": "姓名", "start": 5, "end": 7, "prob": 0.9},
        # matched on frame 1
        {"entity_text": "姜婉莹", "entity_type": "姓名", "start": 8, "end": 11, "prob": 0.9},
        # detected by the model but present in NO OCR line (filtered/misOCR'd)
        {"entity_text": "谭运军", "entity_type": "姓名", "start": 12, "end": 15, "prob": 0.9},
    ]
    monkeypatch.setattr(
        raner_infer,
        "get_all_sensitive_info",
        lambda *a, **k: (model_entities, {}),
    )


def test_unmatched_entities_kept_with_marker():
    frames = [(0, 0, 1000, "0"), (1, 1000, 2000, "1")]
    out, ocr_segments = masker._detect_frames_batch(
        frames,
        "dummy.mp4",
        mode=2,
        tenant_id="t-1",
    )

    matched = [e for e in out if not e.get("frame_unmatched")]
    unmatched = [e for e in out if e.get("frame_unmatched")]

    # Matched: 吴昊 on frame 0 once (model duplicate deduped), 姜婉莹 on frame 1.
    assert sorted((e["entity_text"], e["frame_start_ms"]) for e in matched) == [
        ("吴昊", 0),
        ("姜婉莹", 1000),
    ]
    # Unmatched: 谭运军 kept exactly once, with no anchors/bbox.
    assert [e["entity_text"] for e in unmatched] == ["谭运军"]
    ent = unmatched[0]
    assert ent["frame_start_ms"] is None
    assert ent["frame_end_ms"] is None
    assert ent["image_bbox"] is None
    assert ent["image_char_bboxes"] is None
    assert ent["image_index"] is None
    assert ent["kind"] == "image"

    # The duplicated model copy of 吴昊 must NOT surface as unmatched noise.
    assert not any(e["entity_text"] == "吴昊" for e in unmatched)
    # OCR segments still carry the full per-picture text for the 画面文字 tab.
    assert len(ocr_segments) == 2
