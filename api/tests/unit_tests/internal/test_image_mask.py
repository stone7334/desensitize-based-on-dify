"""Unit tests for ``internal.image_mask.masker``.

All detection/burning engines are mocked: ``detect_image_entities`` and
``burn_masked_image`` are replaced by deterministic fakes so the tests never
touch the model services. The focus is on the masker's own contracts:
output-path naming, format-preserving save, entity-detail schema, the
multi-page TIFF guard, and interrupt/error propagation.
"""

import io
import json
import os

import pytest
from PIL import Image

from internal.image_mask import masker as image_masker
from internal.masking_common import MaskingDetectionError, MaskingInterruptedError


def _png_bytes(color=(255, 0, 0), size=(10, 10)) -> bytes:
    """Return PNG bytes of a solid-colour RGB image."""
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _write_image(path: str, fmt: str, **kwargs) -> None:
    img = Image.new("RGB", (10, 10), "white")
    img.save(path, format=fmt, **kwargs)


def _patch_engines(monkeypatch, entities=None, burned=None):
    monkeypatch.setattr(image_masker, "get_image_engine", lambda: "vl")
    monkeypatch.setattr(image_masker, "get_mask_mode", lambda: "blackout")
    monkeypatch.setattr(image_masker, "load_mask_char_rules", lambda: {})
    monkeypatch.setattr(
        image_masker,
        "detect_image_entities",
        lambda *a, **k: entities if entities is not None else [],
    )
    # burn_masked_image is imported at module top-level, so patch the
    # masker-module reference (not burn_in's).
    monkeypatch.setattr(
        image_masker,
        "burn_masked_image",
        lambda *a, **k: burned if burned is not None else _png_bytes((0, 0, 0)),
    )


def _sample_entity() -> dict:
    return {
        "entity_text": "13800138000",
        "entity_type": "手机号码",
        "code": "P205",
        "prob": 0.99,
        "image_bbox": [100, 100, 400, 200],
        "image_char_bboxes": [[100, 100, 130, 200], [130, 100, 160, 200]],
    }


# ---------------------------------------------------------------------------
# Output path naming
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("ext", ["jpg", "jpeg", "png", "bmp", "webp", "tif", "tiff"])
def test_build_path_preserves_extension(ext):
    src = os.path.join("D:", "docs", f"photo.{ext}")
    out = image_masker.build_masked_output_path(src)
    assert out.endswith(f".{ext}")
    assert "_脱敏_" in out
    assert out.startswith(os.path.join("D:", "docs", "photo_脱敏_"))


# ---------------------------------------------------------------------------
# ImageMaskedOutput.save — format preservation
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(("ext", "fmt"), [
    ("jpg", "JPEG"),
    ("jpeg", "JPEG"),
    ("png", "PNG"),
    ("bmp", "BMP"),
    ("webp", "WEBP"),
    ("tif", "TIFF"),
    ("tiff", "TIFF"),
])
def test_save_writes_source_format(tmp_path, ext, fmt):
    burned = _png_bytes((0, 0, 0))
    original = _png_bytes((255, 255, 255))
    out = image_masker.ImageMaskedOutput(burned, original, ext)
    path = str(tmp_path / f"out.{ext}")
    out.save(path)
    saved = Image.open(path)
    assert saved.format == fmt


def test_save_falls_back_to_original_when_nothing_burned(tmp_path):
    burned = None
    original = _png_bytes((128, 128, 128))
    out = image_masker.ImageMaskedOutput(burned, original, "png")
    path = str(tmp_path / "out.png")
    out.save(path)
    saved = Image.open(path)
    assert saved.getpixel((0, 0)) == (128, 128, 128)


def test_tiff_preserves_compression(tmp_path):
    # Set up the captured compression the way mask_image_file does.
    image_masker._tiff_compression_by_ext.clear()
    image_masker._tiff_compression_by_ext["tif"] = "tiff_lzw"
    burned = _png_bytes((0, 0, 0))
    out = image_masker.ImageMaskedOutput(burned, burned, "tif")
    path = str(tmp_path / "out.tif")
    out.save(path)
    saved = Image.open(path)
    assert saved.info.get("compression") == "tiff_lzw"
    image_masker._tiff_compression_by_ext.clear()


# ---------------------------------------------------------------------------
# mask_image_file — happy path
# ---------------------------------------------------------------------------

def test_mask_returns_stats_and_entity_details(tmp_path, monkeypatch):
    entities = [_sample_entity()]
    _patch_engines(monkeypatch, entities=entities, burned=_png_bytes((0, 0, 0)))

    src = str(tmp_path / "pic.png")
    _write_image(src, "PNG")

    output, stats = image_masker.mask_image_file(src, "tenant", "1")

    assert stats["text_entities_count"] == 0
    assert stats["image_entities_count"] == 1
    assert stats["images_masked_count"] == 1
    assert stats["text_entities"] == []
    assert len(stats["image_entities"]) == 1
    detail = stats["image_entities"][0]
    assert detail["kind"] == "image"
    assert detail["image_index"] == 0
    assert detail["image_part"] == src
    assert detail["entity_text"] == "13800138000"
    assert detail["image_bbox"] == [100, 100, 400, 200]

    out_path = str(tmp_path / "pic_masked.png")
    output.save(out_path)
    assert Image.open(out_path).format == "PNG"


def test_mask_bytes_input_uses_json_safe_image_label(monkeypatch):
    """Bytes input must never leak raw file bytes into the entity details.

    The doc-masking task always hands this masker in-memory bytes, and the
    resulting entities are persisted as JSONB — so every entity field,
    including the image label, has to be JSON-serialisable. Regression: the
    label used to be ``file_path`` itself (bytes), which made the JSONB
    update fail with "Object of type bytes is not JSON serializable".
    """
    _patch_engines(monkeypatch, burned=_png_bytes((0, 0, 0)))
    captured: dict[str, object] = {}

    def _fake_detect(img_bytes, image_url, *args, **kwargs):
        captured["image_url"] = image_url
        return [_sample_entity()]

    monkeypatch.setattr(image_masker, "detect_image_entities", _fake_detect)

    _, stats = image_masker.mask_image_file(_png_bytes(), "tenant", "1", file_ext="png")

    # The label handed to the engine (copied into every entity's
    # ``image_url``) and the detail's ``image_part`` must both be strings.
    assert isinstance(captured["image_url"], str)
    detail = stats["image_entities"][0]
    assert isinstance(detail["image_part"], str)
    # The whole entity list must survive the JSONB write unchanged.
    json.dumps(stats["image_entities"])


def test_mask_no_entities_returns_original_copy(tmp_path, monkeypatch):
    _patch_engines(monkeypatch, entities=[], burned=None)

    src = str(tmp_path / "pic.jpg")
    _write_image(src, "JPEG", quality=95)

    output, stats = image_masker.mask_image_file(src, "tenant", "1")

    assert stats["image_entities_count"] == 0
    assert stats["images_masked_count"] == 0
    # Output must still exist (original copy), never None/orphan.
    out_path = str(tmp_path / "pic_masked.jpg")
    output.save(out_path)
    saved = Image.open(out_path)
    assert saved.format == "JPEG"


# ---------------------------------------------------------------------------
# mask_image_file — guards
# ---------------------------------------------------------------------------

def test_unsupported_extension_raises(tmp_path, monkeypatch):
    _patch_engines(monkeypatch)
    src = str(tmp_path / "pic.gif")
    _write_image(src, "GIF")
    with pytest.raises(MaskingDetectionError, match="不支持的图片格式"):
        image_masker.mask_image_file(src, "tenant", "1")


def test_multipage_tiff_rejected(tmp_path, monkeypatch):
    _patch_engines(monkeypatch)
    src = str(tmp_path / "multi.tif")
    img1 = Image.new("RGB", (10, 10), "red")
    img2 = Image.new("RGB", (10, 10), "blue")
    img1.save(src, format="TIFF", save_all=True, append_images=[img2])

    with pytest.raises(MaskingDetectionError, match="多页 TIFF"):
        image_masker.mask_image_file(src, "tenant", "1")


def test_single_page_tiff_accepted(tmp_path, monkeypatch):
    entities = [_sample_entity()]
    _patch_engines(monkeypatch, entities=entities, burned=_png_bytes((0, 0, 0)))
    src = str(tmp_path / "single.tif")
    _write_image(src, "TIFF", compression="tiff_lzw")

    output, stats = image_masker.mask_image_file(src, "tenant", "1")
    assert stats["image_entities_count"] == 1
    out_path = str(tmp_path / "single_masked.tif")
    output.save(out_path)
    assert Image.open(out_path).format == "TIFF"


def test_interrupt_before_detection_raises(tmp_path, monkeypatch):
    _patch_engines(monkeypatch, entities=[_sample_entity()])
    src = str(tmp_path / "pic.png")
    _write_image(src, "PNG")

    with pytest.raises(MaskingInterruptedError):
        image_masker.mask_image_file(
            src, "tenant", "1", should_stop_cb=lambda: True,
        )


def test_progress_cb_called(tmp_path, monkeypatch):
    _patch_engines(monkeypatch, entities=[_sample_entity()], burned=_png_bytes())
    src = str(tmp_path / "pic.png")
    _write_image(src, "PNG")

    ticks = []
    image_masker.mask_image_file(
        src, "tenant", "1", progress_cb=lambda p, t: ticks.append((p, t)),
    )
    assert ticks == [(0, 1), (1, 1)]
