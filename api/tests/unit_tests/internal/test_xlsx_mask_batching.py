"""Unit tests for cross-row batched xlsx masking (大表横向分批).

The real detector is replaced by a fake that finds Chinese mobile numbers
in the submitted batch text and records every call, so batching decisions
(call counts, batch boundaries), row-boundary entity dropping, failure
bisection and per-cell masking can all be asserted without models.
"""

import re

import pytest
from openpyxl import Workbook

from internal.xlsx_mask import masker
from internal.xlsx_mask.masker import XlsxSegmentSettings, mask_workbook

_PHONE_RE = re.compile(r"1\d{10}")
_MASKED_PHONE = "*" * 11


def _phone_entities(text: str) -> list[dict]:
    return [
        {
            "entity_text": m.group(),
            "start": m.start(),
            "end": m.end(),
            "entity_type": "PHONE",
            "code": "PHONE",
        }
        for m in _PHONE_RE.finditer(text)
    ]


def _make_settings(**overrides) -> XlsxSegmentSettings:
    base = {
        "global_enable": True,
        "header_rows": 0,
        "merged_cell": "top_left",
        "delimiter": "\n",
        "cell_fallback_enable": True,
        "text_only": True,
        "skip_blank": True,
        "skip_formula_number": True,
        "mask_rule_source": "reuse",
        "formula_cell": "to_stellar",
        "multilevel_header": "join",
        "col_name_placeholder": True,
        "batch_split": True,
        "batch_max_chars": 5000,
    }
    base.update(overrides)
    return XlsxSegmentSettings(**base)


def _make_workbook(rows_by_sheet: list[list[list[str]]]):
    wb = Workbook()
    first = True
    for rows in rows_by_sheet:
        ws = wb.active if first else wb.create_sheet()
        first = False
        for row in rows:
            ws.append(row)
    return wb


@pytest.fixture(autouse=True)
def _isolate_pipeline(monkeypatch):
    """Neutralise image/DB side effects — these tests exercise text only."""
    monkeypatch.setattr(masker, "_get_image_engine", lambda: None)
    monkeypatch.setattr(masker, "get_mask_mode", lambda: "black")
    monkeypatch.setattr(masker, "load_mask_char_rules", lambda: {})


def _install_fake_detector(monkeypatch, behavior):
    """``behavior(text, call_no)`` returns entities or raises."""
    calls: list[str] = []

    def fake(text, mode=None, tenant_id=None, scope_ctx=None):
        call_no = len(calls)
        calls.append(text)
        return behavior(text, call_no)

    monkeypatch.setattr(masker, "get_all_sensitive_info", fake)
    return calls


def _run(wb, settings):
    ticks: list[tuple[int, int]] = []
    text_details, _image_details, _images_masked = mask_workbook(
        wb,
        mode="1",
        tenant_id="tenant-test",
        scope_ctx=None,
        progress_cb=lambda done, total: ticks.append((done, total)),
        settings=settings,
    )
    return text_details, ticks


# ---------------------------------------------------------------------------
# Happy-path batching
# ---------------------------------------------------------------------------


def test_small_rows_merge_into_single_call(monkeypatch):
    calls = _install_fake_detector(monkeypatch, lambda text, n: _phone_entities(text))
    wb = _make_workbook([[
        ["张三", "13811111111"],
        ["李四", "13822222222"],
        ["王五", "13833333333"],
    ]])

    details, ticks = _run(wb, _make_settings())

    assert len(calls) == 1  # all three rows share one model call
    assert "13811111111" in calls[0]
    assert "13833333333" in calls[0]
    # every row masked in its own cell
    ws = wb.active
    assert ws.cell(row=1, column=2).value == _MASKED_PHONE
    assert ws.cell(row=2, column=2).value == _MASKED_PHONE
    assert ws.cell(row=3, column=2).value == _MASKED_PHONE
    assert ws.cell(row=1, column=1).value == "张三"  # non-entity text intact
    # progress counts detection units (model calls); one batch = one unit
    assert ticks[0] == (0, 1)
    assert ticks[-1] == (1, 1)
    assert {d["location"]["row"] for d in details} == {0, 1, 2}


def test_char_cap_splits_on_row_boundary(monkeypatch):
    # 2000 / 2000 / 4000-char rows with max 5000 → [row1+row2], [row3]
    calls = _install_fake_detector(monkeypatch, lambda text, n: _phone_entities(text))
    rows = [
        ["13811111111" + "a" * 1989],
        ["13822222222" + "b" * 1989],
        ["13833333333" + "c" * 3989],
    ]
    wb = _make_workbook([rows])

    _details, _ticks = _run(wb, _make_settings(batch_max_chars=5000))

    assert len(calls) == 2
    assert "13811111111" in calls[0]
    assert "13822222222" in calls[0]
    assert "13833333333" in calls[1]
    assert "13811111111" not in calls[1]
    ws = wb.active
    assert ws.cell(row=1, column=1).value.startswith(_MASKED_PHONE)
    assert ws.cell(row=3, column=1).value.startswith(_MASKED_PHONE)


def test_tail_batch_flushed_at_sheet_end(monkeypatch):
    # Rows nowhere near the cap must still be emitted when the sheet ends.
    calls = _install_fake_detector(monkeypatch, lambda text, n: _phone_entities(text))
    wb = _make_workbook([[["13811111111"]]])

    details, ticks = _run(wb, _make_settings(batch_max_chars=5000))

    assert len(calls) == 1
    assert ticks[-1] == (1, 1)
    assert len(details) == 1


def test_batches_never_cross_sheets(monkeypatch):
    calls = _install_fake_detector(monkeypatch, lambda text, n: _phone_entities(text))
    wb = _make_workbook([
        [["s1-a", "13811111111"], ["s1-b", "13822222222"]],
        [["s2-a", "13844444444"], ["s2-b", "13855555555"]],
    ])

    _details, _ticks = _run(wb, _make_settings(batch_max_chars=5000))

    assert len(calls) == 2  # one flush per worksheet
    assert "13811111111" in calls[0]
    assert "13844444444" not in calls[0]
    assert "13844444444" in calls[1]
    assert "13811111111" not in calls[1]


# ---------------------------------------------------------------------------
# Row-boundary safety
# ---------------------------------------------------------------------------


def test_entity_straddling_row_boundary_is_dropped(monkeypatch):
    def behavior(text, call_no):
        ents = _phone_entities(text)
        # Fabricate one entity that spans the doubled "\n\n" row boundary.
        boundary = text.find("\n\n")
        if boundary >= 0:
            start = max(0, boundary - 2)
            end = min(len(text), boundary + 3)
            ents.append({
                "entity_text": text[start:end],
                "start": start,
                "end": end,
                "entity_type": "BOGUS",
                "code": "BOGUS",
            })
        return ents

    _install_fake_detector(monkeypatch, behavior)
    wb = _make_workbook([[
        ["13811111111"],
        ["cd"],
    ]])

    details, _ticks = _run(wb, _make_settings())

    # legitimate same-row entity kept; cross-row bogus entity gone
    assert [d.get("code") for d in details] == ["PHONE"]
    ws = wb.active
    assert ws.cell(row=1, column=1).value == _MASKED_PHONE
    assert ws.cell(row=2, column=1).value == "cd"  # boundary leak masked nothing


def test_entities_report_own_row_and_col(monkeypatch):
    calls = _install_fake_detector(monkeypatch, lambda text, n: _phone_entities(text))
    wb = _make_workbook([[
        ["x", "13811111111"],
        ["y", "z", "13822222222"],
    ]])

    details, _ticks = _run(wb, _make_settings())

    locations = sorted((d["location"]["row"], d["location"]["col"]) for d in details)
    assert locations == [(0, 1), (1, 2)]


# ---------------------------------------------------------------------------
# Failure handling
# ---------------------------------------------------------------------------


def test_failed_batch_bisects_on_row_boundaries(monkeypatch):
    # First call (4 rows merged) fails; the two half-batches then succeed.
    calls = _install_fake_detector(
        monkeypatch,
        lambda text, n: (_ for _ in ()).throw(RuntimeError("boom")) if n == 0
        else _phone_entities(text),
    )
    wb = _make_workbook([[
        ["13811111111"], ["13822222222"], ["13833333333"], ["13844444444"],
    ]])

    details, ticks = _run(wb, _make_settings(batch_max_chars=50000))

    assert len(calls) == 3  # 1 failed whole batch + 2 successful halves
    assert len(details) == 4
    ws = wb.active
    assert [ws.cell(row=i, column=1).value for i in range(1, 5)] == [_MASKED_PHONE] * 4
    assert ticks[-1] == (1, 1)  # one batch = one detection unit


def test_oversize_row_detected_whole_then_split(monkeypatch):
    # One row of three ~4000-char cells (12k total) exceeds the 5000 cap:
    # the whole-row attempt fails, then internal cell-boundary splitting
    # produces three one-cell sub-batches (a unit is never cut in half).
    def behavior(text, call_no):
        if call_no == 0:
            raise RuntimeError("boom")
        return _phone_entities(text)

    calls = _install_fake_detector(monkeypatch, behavior)
    cell = "13812345678" + "x" * 3989
    assert len(cell) == 4000
    wb = _make_workbook([[[cell, cell, cell]]])

    details, _ticks = _run(wb, _make_settings(batch_max_chars=5000))

    assert len(calls) == 4  # 1 whole + 3 cell-boundary sub-batches
    assert len(details) == 3
    ws = wb.active
    for col in range(1, 4):
        assert ws.cell(row=1, column=col).value.startswith(_MASKED_PHONE)


def test_total_detector_failure_does_not_abort_file(monkeypatch):
    _install_fake_detector(
        monkeypatch,
        lambda text, n: (_ for _ in ()).throw(RuntimeError("always boom")),
    )
    wb = _make_workbook([[
        ["13811111111"], ["13822222222"],
    ]])

    # Every level fails (batch → bisect → row split → per-cell); the file
    # must still finish with original values and full progress.
    details, ticks = _run(wb, _make_settings(batch_max_chars=50000))

    assert details == []
    assert wb.active.cell(row=1, column=1).value == "13811111111"
    assert ticks[-1] == (1, 1)  # one batch = one detection unit


# ---------------------------------------------------------------------------
# Regression: batch_split off stays one call per row
# ---------------------------------------------------------------------------


def test_split_off_keeps_one_call_per_row(monkeypatch):
    calls = _install_fake_detector(monkeypatch, lambda text, n: _phone_entities(text))
    wb = _make_workbook([[
        ["13811111111"], ["13822222222"], ["13833333333"],
    ]])

    _details, _ticks = _run(wb, _make_settings(batch_split=False))

    assert len(calls) == 3
