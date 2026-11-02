"""Unit tests for internal.csv_mask (批量文档脱敏 — CSV).

The detection model and DB are mocked: ``get_all_sensitive_info`` is replaced
by a token-search fake and the code_dictionary loaders by deterministic
values, so the tests exercise the CSV-specific plumbing (delimiter sniffing,
RFC 4180 scanning, row-level batching, raw-offset mapping, quoting / line
ending preservation, mask_char_rule sub-ranges, interrupt) without any model
backend or database.
"""

import pathlib
import re

import pytest

from internal.csv_mask import masker as csv_masker
from internal.masking_common import MaskingInterruptedError

MASK_FULL = "＊"
MASK_HALF = "*"
PHONE = "13800001111"
NAME = "张三"


def _fake_get_all_sensitive_info(text, mode, tenant_id, scope_ctx=None):
    """Token-search fake: reports PHONE / NAME occurrences as entities."""
    entities = []
    for token, etype in ((PHONE, "手机号码"), (NAME, "人名")):
        start = text.find(token)
        while start != -1:
            entities.append(
                {
                    "start": start,
                    "end": start + len(token),
                    "entity_text": token,
                    "entity_type": etype,
                    "code": "P104" if etype == "手机号码" else "P201",
                }
            )
            start = text.find(token, start + 1)
    return entities


@pytest.fixture(autouse=True)
def _patch_common(monkeypatch):
    """Pin replacement chars / settings / detection fake (no DB, no model)."""
    monkeypatch.setattr(csv_masker, "load_text_mask_chars", lambda: (MASK_FULL, MASK_HALF))
    monkeypatch.setattr(csv_masker, "load_mask_char_rules", lambda: {})
    monkeypatch.setattr(csv_masker, "get_all_sensitive_info", _fake_get_all_sensitive_info)
    monkeypatch.setattr(csv_masker, "load_batch_split", lambda: True)
    monkeypatch.setattr(csv_masker, "load_batch_max_chars", lambda: 4100)


def _write(tmp_path, raw: bytes, name: str = "sample.csv") -> str:
    path = tmp_path / name
    path.write_bytes(raw)
    return str(path)


def _run(file_path: str, **kwargs):
    return csv_masker.mask_csv_file(
        file_path,
        tenant_id="tenant-1",
        mode="1",
        scope_ctx=None,
        **kwargs,
    )


# ---------------------------------------------------------------------------
# Structure preservation
# ---------------------------------------------------------------------------


def test_quoted_comma_and_crlf_preserved(tmp_path):
    content = f'姓名,备注,电话\r\n"{NAME},朋友",备注,{PHONE}\r\n'
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert output.text == f'姓名,备注,电话\r\n"{MASK_FULL * 2},朋友",备注,{MASK_HALF * 11}\r\n'
    assert stats["text_entities_count"] == 2


def test_escaped_quotes_preserved(tmp_path):
    content = f'"他说""你好""",{PHONE}\n'
    path = _write(tmp_path, content.encode())
    output, _ = _run(path)
    assert output.text == f'"他说""你好""",{MASK_HALF * 11}\n'


def test_semicolon_delimiter_sniffed(tmp_path):
    content = f"姓名;电话\n{NAME};{PHONE}\n"
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert output.text == f"姓名;电话\n{MASK_FULL * 2};{MASK_HALF * 11}\n"
    assert stats["text_entities_count"] == 2


def test_no_entities_file_byte_identical(tmp_path):
    raw = "普通文本,没有敏感内容\r\n第二行,ok\r\n".encode()
    path = _write(tmp_path, raw)
    output, stats = _run(path)
    out_path = str(tmp_path / "clean.csv")
    output.save(out_path)
    assert pathlib.Path(out_path).read_bytes() == raw
    assert stats["image_entities_count"] == 0
    assert stats["images_masked_count"] == 0
    assert stats["image_entities"] == []


def test_equal_length_and_row_count_preserved(tmp_path):
    content = f"a,b\n{NAME},{PHONE}\n"
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert len(output.text) == len(content)
    assert output.text.count("\n") == content.count("\n")
    assert stats["text_entities_count"] == 2
    for ent in stats["text_entities"]:
        assert "mask_start" in ent["location"]
        assert ent["location"]["mask_end"] - ent["location"]["mask_start"] > 0


def test_blank_rows_keep_byte_layout(tmp_path):
    content = f"{NAME}\r\n\r\n{PHONE}\r\n"
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert output.text == f"{MASK_FULL * 2}\r\n\r\n{MASK_HALF * 11}\r\n"
    assert len(stats["text_entities"]) == 2


# ---------------------------------------------------------------------------
# Encoding
# ---------------------------------------------------------------------------


def test_gbk_source_is_written_back_as_gbk(tmp_path):
    content = f"姓名,电话\r\n{NAME},{PHONE}\r\n"
    path = _write(tmp_path, content.encode("gbk"))
    output, stats = _run(path)
    assert output.codec == "gb18030"
    out_path = str(tmp_path / "out_gbk.csv")
    output.save(out_path)
    decoded = pathlib.Path(out_path).read_bytes().decode("gbk")
    assert decoded == f"姓名,电话\r\n{MASK_FULL * 2},{MASK_HALF * 11}\r\n"
    assert stats["text_entities_count"] == 2


def test_utf8_bom_roundtrip(tmp_path):
    path = _write(tmp_path, b"\xef\xbb\xbf" + f"{NAME},{PHONE}\n".encode())
    output, _ = _run(path)
    out_path = str(tmp_path / "out_bom.csv")
    output.save(out_path)
    data = pathlib.Path(out_path).read_bytes()
    assert data.startswith(b"\xef\xbb\xbf")
    assert data.decode("utf-8-sig") == f"{MASK_FULL * 2},{MASK_HALF * 11}\n"


# ---------------------------------------------------------------------------
# Batching / mask rules / boundaries
# ---------------------------------------------------------------------------


def test_consecutive_rows_merged_into_single_model_call(tmp_path, monkeypatch):
    calls = []

    def _counting(text, mode, tenant_id, scope_ctx=None):
        calls.append(text)
        return _fake_get_all_sensitive_info(text, mode, tenant_id, scope_ctx)

    monkeypatch.setattr(csv_masker, "get_all_sensitive_info", _counting)
    content = f"{NAME},x\n{PHONE},y\n"
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert len(calls) == 1  # two short rows merged into one batch
    assert calls[0] == f"{NAME}\nx\n{PHONE}\ny"
    assert MASK_FULL * 2 in output.text
    assert MASK_HALF * 11 in output.text
    assert stats["text_entities_count"] == 2


def test_mask_char_rule_masks_only_last_four(tmp_path, monkeypatch):
    monkeypatch.setattr(csv_masker, "load_mask_char_rules", lambda: {"code:P104": "-4,-1"})
    content = f"电话,{PHONE}\n"
    path = _write(tmp_path, content.encode())
    output, _ = _run(path)
    assert output.text == f"电话,1380000{MASK_HALF * 4}\n"


def test_entity_spanning_cells_audit_only(tmp_path, monkeypatch):
    spanning = f"{NAME}\n{PHONE}"

    def _span_fake(text, mode, tenant_id, scope_ctx=None):
        idx = text.find(spanning)
        if idx == -1:
            return []
        return [
            {
                "start": idx,
                "end": idx + len(spanning),
                "entity_text": spanning,
                "entity_type": "跨单元格类型",
                "code": "P999",
            }
        ]

    monkeypatch.setattr(csv_masker, "get_all_sensitive_info", _span_fake)
    content = f"{NAME},{PHONE}\n"
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert output.text == content  # nothing masked
    assert stats["text_entities_count"] == 1
    assert "mask_start" not in stats["text_entities"][0]["location"]


# ---------------------------------------------------------------------------
# Interrupt / failure / progress / naming
# ---------------------------------------------------------------------------


def test_interrupt_raises_before_return(tmp_path):
    path = _write(tmp_path, f"{NAME},{PHONE}\n".encode())
    with pytest.raises(MaskingInterruptedError):
        _run(path, should_stop_cb=lambda: True)


def test_detection_failure_propagates(tmp_path, monkeypatch):
    def _boom(text, mode, tenant_id, scope_ctx=None):
        raise RuntimeError("model down")

    monkeypatch.setattr(csv_masker, "get_all_sensitive_info", _boom)
    path = _write(tmp_path, f"{NAME},x\n".encode())
    with pytest.raises(RuntimeError, match="model down"):
        _run(path)


def test_progress_callbacks(tmp_path):
    ticks = []
    path = _write(tmp_path, f"{NAME},x\n{PHONE},y\n".encode())
    _run(path, progress_cb=lambda done, total: ticks.append((done, total)))
    assert ticks[0] == (0, 1)
    assert ticks[-1] == (1, 1)


def test_build_masked_output_path_naming(tmp_path):
    path = str(tmp_path / "report.csv")
    out = csv_masker.build_masked_output_path(path)
    assert re.search(r"report_脱敏_\d{8}_\d{6}\.csv$", out)
