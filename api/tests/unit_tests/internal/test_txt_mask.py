"""Unit tests for internal.txt_mask (批量文档脱敏 — TXT).

The detection model and DB are mocked: ``get_all_sensitive_info`` is replaced
by a token-search fake and the code_dictionary loaders by deterministic
values, so the tests exercise the TXT-specific plumbing (encoding detection /
write-back, line modelling, batch merging, intra-line splitting, offset
mapping, mask_char_rule sub-ranges, cross-line audit, interrupt) without any
model backend or database.
"""

import pathlib
import re

import pytest

from internal.masking_common import MaskingInterruptedError
from internal.txt_mask import masker as txt_masker
from internal.txt_mask.text_encoding import encode_text, read_text_file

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
    monkeypatch.setattr(txt_masker, "load_text_mask_chars", lambda: (MASK_FULL, MASK_HALF))
    monkeypatch.setattr(txt_masker, "load_mask_char_rules", lambda: {})
    monkeypatch.setattr(txt_masker, "get_all_sensitive_info", _fake_get_all_sensitive_info)
    monkeypatch.setattr(txt_masker, "load_batch_split", lambda: True)
    monkeypatch.setattr(txt_masker, "load_para_split", lambda: True)
    monkeypatch.setattr(txt_masker, "load_batch_max_chars", lambda: 4100)


def _write(tmp_path, raw: bytes, name: str = "sample.txt") -> str:
    path = tmp_path / name
    path.write_bytes(raw)
    return str(path)


def _run(file_path: str, **kwargs):
    return txt_masker.mask_txt_file(
        file_path,
        tenant_id="tenant-1",
        mode="1",
        scope_ctx=None,
        **kwargs,
    )


# ---------------------------------------------------------------------------
# Encoding detection / write-back
# ---------------------------------------------------------------------------


def test_read_utf8_no_bom(tmp_path):
    path = _write(tmp_path, "纯文本abc".encode())
    text, codec = read_text_file(path)
    assert text == "纯文本abc"
    assert codec == "utf-8"


def test_read_utf8_bom_roundtrip(tmp_path):
    path = _write(tmp_path, b"\xef\xbb\xbf" + "开头BOM".encode())
    output, stats = _run(path)
    out_path = str(tmp_path / "out_bom.txt")
    output.save(out_path)
    data = pathlib.Path(out_path).read_bytes()
    assert data.startswith(b"\xef\xbb\xbf")
    assert data.decode("utf-8-sig") == output.text


def test_read_utf16le_bom_roundtrip(tmp_path):
    path = _write(tmp_path, b"\xff\xfe" + "张三电话".encode("utf-16-le"))
    text, codec = read_text_file(path)
    assert text == "张三电话"
    assert codec == "utf-16-le"
    output, _ = _run(path)
    out_path = str(tmp_path / "out_utf16.txt")
    output.save(out_path)
    data = pathlib.Path(out_path).read_bytes()
    assert data.startswith(b"\xff\xfe")
    assert data.decode("utf-16") == output.text


def test_gbk_source_is_written_back_as_gbk(tmp_path):
    content = f"联系人{NAME}，电话{PHONE}\n"
    path = _write(tmp_path, content.encode("gbk"))
    output, stats = _run(path)
    assert output.codec == "gb18030"
    out_path = str(tmp_path / "out_gbk.txt")
    output.save(out_path)
    data = pathlib.Path(out_path).read_bytes()
    # Full-width ＊ and half-width * both exist in GBK, so the source codec
    # is preserved and bytes decode cleanly as GBK.
    decoded = data.decode("gbk")
    assert decoded == f"联系人{MASK_FULL * 2}，电话{MASK_HALF * 11}\n"
    assert stats["text_entities_count"] == 2


def test_encode_fallback_to_utf8_when_source_codec_cannot_represent_mask():
    # ASCII cannot encode the full-width replacement char → UTF-8 fallback.
    assert encode_text(MASK_FULL, "ascii") == MASK_FULL.encode()
    assert encode_text("abc", "ascii") == b"abc"


# ---------------------------------------------------------------------------
# Line endings / structure
# ---------------------------------------------------------------------------


def test_line_endings_preserved_crlf_lf_cr(tmp_path):
    content = f"a{NAME}\r\nb{NAME}\nc{NAME}\r"
    path = _write(tmp_path, content.encode())
    output, _ = _run(path)
    assert output.text == f"a{MASK_FULL * 2}\r\nb{MASK_FULL * 2}\nc{MASK_FULL * 2}\r"


def test_equal_length_keeps_line_count_and_offsets(tmp_path):
    lines = [f"line{i}:{NAME}" for i in range(5)]
    content = "\n".join(lines)
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert len(output.text.splitlines()) == 5
    for ent in stats["text_entities"]:
        assert "mask_start" in ent
        assert "mask_end" in ent
        assert ent["mask_end"] - ent["mask_start"] == len(NAME)


def test_blank_lines_keep_paragraph_index(tmp_path):
    # Line 0 has the name, line 1 is blank, line 2 has the phone.
    content = f"{NAME}\n\n{PHONE}\n"
    path = _write(tmp_path, content.encode())
    _, stats = _run(path)
    by_type = {e["entity_type"]: e for e in stats["text_entities"]}
    assert by_type["人名"]["location"]["paragraph_index"] == 0
    assert by_type["手机号码"]["location"]["paragraph_index"] == 2
    assert by_type["人名"]["location"]["in_table"] is False


def test_no_entities_file_byte_identical(tmp_path):
    raw = "普通文本，没有敏感内容。\n第二行。\n".encode()
    path = _write(tmp_path, raw)
    output, stats = _run(path)
    out_path = str(tmp_path / "clean.txt")
    output.save(out_path)
    assert pathlib.Path(out_path).read_bytes() == raw
    assert stats["text_entities_count"] == 0
    assert stats["image_entities_count"] == 0
    assert stats["images_masked_count"] == 0
    assert stats["image_entities"] == []


# ---------------------------------------------------------------------------
# Batching / intra-line splitting
# ---------------------------------------------------------------------------


def test_consecutive_lines_merged_into_single_model_call(tmp_path, monkeypatch):
    calls = []

    def _counting(text, mode, tenant_id, scope_ctx=None):
        calls.append(text)
        return _fake_get_all_sensitive_info(text, mode, tenant_id, scope_ctx)

    monkeypatch.setattr(txt_masker, "get_all_sensitive_info", _counting)
    content = f"{NAME}\n{PHONE}\n"
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert len(calls) == 1  # two short lines merged into one batch
    assert calls[0] == f"{NAME}\n{PHONE}"
    assert MASK_FULL * 2 in output.text
    assert MASK_HALF * 11 in output.text
    assert stats["text_entities_count"] == 2


def test_long_line_intra_split_still_masks_correctly(tmp_path, monkeypatch):
    # Force small slices: spaces are soft boundaries, each token (11 chars +
    # separator) lands in its own slice but all slices share one line index.
    monkeypatch.setattr(txt_masker, "load_batch_max_chars", lambda: 12)
    monkeypatch.setattr(txt_masker, "load_batch_split", lambda: False)
    content = " ".join([PHONE] * 4)
    path = _write(tmp_path, content.encode())
    output, stats = _run(path)
    assert output.text == " ".join([MASK_HALF * 11] * 4)
    assert len(stats["text_entities"]) == 4
    for ent in stats["text_entities"]:
        assert ent["location"]["paragraph_index"] == 0


def test_cross_line_entity_audit_only(tmp_path, monkeypatch):
    spanning = "AAA\nBBB"

    def _span_fake(text, mode, tenant_id, scope_ctx=None):
        idx = text.find(spanning)
        if idx == -1:
            return []
        return [
            {
                "start": idx,
                "end": idx + len(spanning),
                "entity_text": spanning,
                "entity_type": "跨行类型",
                "code": "P999",
            }
        ]

    monkeypatch.setattr(txt_masker, "get_all_sensitive_info", _span_fake)
    path = _write(tmp_path, spanning.encode())
    output, stats = _run(path)
    assert stats["text_entities_count"] == 1
    ent = stats["text_entities"][0]
    assert "mask_start" not in ent  # audit only
    assert output.text == spanning  # nothing masked


# ---------------------------------------------------------------------------
# mask_char_rule sub-ranges
# ---------------------------------------------------------------------------


def test_mask_char_rule_masks_only_last_four(tmp_path, monkeypatch):
    monkeypatch.setattr(txt_masker, "load_mask_char_rules", lambda: {"code:P104": "-4,-1"})
    content = f"电话{PHONE} ok"
    path = _write(tmp_path, content.encode())
    output, _ = _run(path)
    assert output.text == f"电话1380000{MASK_HALF * 4} ok"


def test_bad_mask_char_rule_fails_closed(tmp_path, monkeypatch):
    # "5,3" parses but produces lo > hi on an 11-char phone → mask the whole
    # entity rather than leaking it.
    monkeypatch.setattr(txt_masker, "load_mask_char_rules", lambda: {"code:P104": "5,3"})
    content = PHONE
    path = _write(tmp_path, content.encode())
    output, _ = _run(path)
    assert output.text == MASK_HALF * 11


# ---------------------------------------------------------------------------
# Interrupt / failure / output naming
# ---------------------------------------------------------------------------


def test_interrupt_raises_before_return(tmp_path):
    path = _write(tmp_path, f"{NAME}\n{PHONE}\n".encode())
    with pytest.raises(MaskingInterruptedError):
        _run(path, should_stop_cb=lambda: True)


def test_detection_failure_propagates(tmp_path, monkeypatch):
    def _boom(text, mode, tenant_id, scope_ctx=None):
        raise RuntimeError("model down")

    monkeypatch.setattr(txt_masker, "get_all_sensitive_info", _boom)
    path = _write(tmp_path, f"{NAME}\n".encode())
    with pytest.raises(RuntimeError, match="model down"):
        _run(path)


def test_progress_callbacks(tmp_path):
    ticks = []
    path = _write(tmp_path, f"{NAME}\n{PHONE}\n".encode())
    _run(path, progress_cb=lambda done, total: ticks.append((done, total)))
    assert ticks[0] == (0, 1)
    assert ticks[-1] == (1, 1)


def test_build_masked_output_path_naming(tmp_path):
    path = str(tmp_path / "report.txt")
    out = txt_masker.build_masked_output_path(path)
    assert re.search(r"report_脱敏_\d{8}_\d{6}\.txt$", out)
    assert out.endswith(".txt")
