import sys
import types

from internal import image_detect


def _install_fake_ocr(monkeypatch, available: bool, capture: dict):
    def fake_via_ocr(img_bytes, image_url, mode, tenant_id):
        capture["called"] = "ocr"
        capture["args"] = (img_bytes, image_url, mode, tenant_id)
        return [{"type": "ocr-entity"}]

    fake_module = types.SimpleNamespace(
        detect_image_sensitive_entities_via_ocr=fake_via_ocr,
        is_ocr_available=lambda: available,
    )
    monkeypatch.setitem(sys.modules, "internal.paddle_ocr.ocr_infer", fake_module)


def test_detect_via_ocr_when_available(monkeypatch):
    capture: dict = {}
    _install_fake_ocr(monkeypatch, available=True, capture=capture)

    result = image_detect.detect_image_entities(b"png-bytes", "image.png", engine="ocr", mode="1", tenant_id="tenant-1")

    assert capture["called"] == "ocr"
    assert capture["args"] == (b"png-bytes", "image.png", "1", "tenant-1")
    assert result == [{"type": "ocr-entity"}]


def test_detect_falls_back_to_vl_when_ocr_unavailable(monkeypatch):
    _install_fake_ocr(monkeypatch, available=False, capture={})

    captured: dict = {}

    def fake_vl(img_bytes, image_url):
        captured["args"] = (img_bytes, image_url)
        return [{"type": "vl-entity"}]

    monkeypatch.setattr(image_detect, "detect_image_sensitive_entities", fake_vl)

    result = image_detect.detect_image_entities(b"png-bytes", "image.png", engine="ocr", mode="1", tenant_id="tenant-1")

    assert captured["args"] == (b"png-bytes", "image.png")
    assert result == [{"type": "vl-entity"}]


def test_detect_vl_engine_goes_directly_to_vl(monkeypatch):
    captured: dict = {}

    def fake_vl(img_bytes, image_url):
        captured["args"] = (img_bytes, image_url)
        return [{"type": "vl-entity"}]

    monkeypatch.setattr(image_detect, "detect_image_sensitive_entities", fake_vl)

    result = image_detect.detect_image_entities(b"png-bytes", "image.png", engine="vl", mode="2", tenant_id="tenant-1")

    assert captured["args"] == (b"png-bytes", "image.png")
    assert result == [{"type": "vl-entity"}]


def test_get_image_engine_returns_configured_value(monkeypatch):
    fake_module = types.SimpleNamespace(get_image_detection_engine=lambda: "ocr")
    monkeypatch.setitem(sys.modules, "controllers.console.raner.ner", fake_module)

    assert image_detect.get_image_engine() == "ocr"


def test_get_image_engine_returns_none_on_failure(monkeypatch):
    def raise_error():
        raise RuntimeError("boom")

    fake_module = types.SimpleNamespace(get_image_detection_engine=raise_error)
    monkeypatch.setitem(sys.modules, "controllers.console.raner.ner", fake_module)

    assert image_detect.get_image_engine() is None
