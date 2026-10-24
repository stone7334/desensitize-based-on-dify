"""Encoding detection / write-back for plain-text (.txt) masking.

Kept in a separate module from :mod:`internal.txt_mask.masker` on purpose:
the console controller process must be able to stream a .txt file for
preview without importing the masker (which pulls in the detection stack /
ModelScope via masking_common → raner_infer).

Write-back strategy (see TXT masking design):
  * The masked copy keeps the SOURCE encoding whenever possible, so legacy
    Windows tools (which often assume GBK for .txt files) open it without
    mojibake.  UTF-8 BOM and UTF-16 BOM/endianness are preserved.
  * If the configured replacement character cannot be expressed in the
    source encoding (e.g. a rare full-width char outside GBK), encode_text()
    falls back to UTF-8 — content correctness always wins over byte-shape.
"""

import logging
import pathlib

logger = logging.getLogger(__name__)

# Ordered trailing line separators recognised by str.splitlines(). "\r\n"
# must be checked before "\r". U+2028/U+2029 are the Unicode line/paragraph
# separators; written with explicit escapes for readability.
_LINE_SEPARATORS = (
    "\r\n",
    "\n",
    "\r",
    "\x0b",
    "\x0c",
    "\x1c",
    "\x1d",
    "\x1e",
    "\x85",
    "\u2028",
    "\u2029",
)

# Internal codec tokens for BOM-marked UTF-16 (Python has no single codec
# that both honours endianness AND (re)writes the BOM — "utf-16" always uses
# native endianness on encode, so we handle the BOM ourselves).
_CODEC_UTF16_LE = "utf-16-le"
_CODEC_UTF16_BE = "utf-16-be"


def split_line_ending(line: str) -> tuple[str, str]:
    """Split a splitlines(keepends=True) line into (content, ending).

    ``"abc\\r\\n"`` → ``("abc", "\\r\\n")``; ``"abc"`` (last line) →
    ``("abc", "")``.
    """
    for sep in _LINE_SEPARATORS:
        if line.endswith(sep):
            return line[: -len(sep)], sep
    return line, ""


def _detect_without_bom(raw: bytes) -> tuple[str, str]:
    """Decode bytes known not to start with a BOM.

    Returns ``(text, writeback_codec)``. Detection order: strict UTF-8 →
    charset_normalizer (the same engine the RAG TextExtractor uses) →
    gb18030 (GBK superset, the de-facto Windows .txt encoding) → latin-1
    (never fails; last resort).
    """
    try:
        return raw.decode("utf-8"), "utf-8"
    except UnicodeDecodeError:
        pass

    # Reuse the knowledge pipeline's encoding detector so .txt behaves like
    # any other uploaded text document. Imported lazily to keep this module
    # importable from the controller without pulling extractor deps.
    try:
        from core.rag.extractor.helpers import detect_file_encodings

        for candidate in detect_file_encodings("", raw):
            encoding = (candidate.encoding or "").lower()
            if not encoding or encoding == "ascii":
                # ASCII is a strict subset of UTF-8; if strict UTF-8 failed
                # above, this candidate can't be right.
                continue
            try:
                text = raw.decode(encoding)
            except (UnicodeDecodeError, LookupError):
                continue
            # If the decoded text carries a leading BOM char the source
            # actually had one (detector reported plain utf-8) — preserve it
            # by switching to the BOM codec and dropping the char (the codec
            # emits the BOM itself, otherwise it would be doubled).
            if encoding == "utf-8" and text.startswith("\ufeff"):
                return text[1:], "utf-8-sig"
            return text, encoding
    except Exception:
        logger.exception("charset-normalizer encoding detection failed")

    try:
        return raw.decode("gb18030"), "gb18030"
    except UnicodeDecodeError:
        pass

    return raw.decode("latin-1"), "latin-1"


def read_text_file(src: str | bytes) -> tuple[str, str]:
    """Read a .txt file and return ``(text, writeback_codec)``.

    Accepts either a disk path or raw bytes so callers can feed us
    ``storage.load_once()`` output without a disk round-trip.

    BOM sniffing takes priority over statistical detection so endianness
    is unambiguous:
      * EF BB BF            → ``utf-8-sig`` (BOM re-emitted on write)
      * FF FE / FE FF       → ``utf-16-le`` / ``utf-16-be`` (BOM re-emitted)
      * otherwise           → strict utf-8 → detector → gb18030 → latin-1
    """
    raw = src if isinstance(src, bytes) else pathlib.Path(src).read_bytes()

    if raw.startswith(b"\xef\xbb\xbf"):
        return raw.decode("utf-8-sig"), "utf-8-sig"
    if raw.startswith(b"\xff\xfe"):
        # The utf-16-le codec does NOT consume the BOM (only the "utf-16"
        # codec does); strip the one leading U+FEFF ourselves — it is
        # re-emitted explicitly by encode_text().
        text = raw.decode(_CODEC_UTF16_LE)
        return text.removeprefix("﻿"), _CODEC_UTF16_LE
    if raw.startswith(b"\xfe\xff"):
        text = raw.decode(_CODEC_UTF16_BE)
        return text.removeprefix("﻿"), _CODEC_UTF16_BE

    return _detect_without_bom(raw)


def encode_text(text: str, codec: str) -> bytes:
    """Encode masked text for disk, preserving the source ``codec`` whenever the
    result stays compatible with the tooling that normally reads that codec.

    The tricky case is the Chinese GB family: charset-normalizer usually
    reports ``gb18030`` for GBK-looking content (gb18030 is a strict superset
    of GBK), and Python's gb18030 codec can encode characters (e.g. U+FFED
    HALFWIDTH BLACK SQUARE) that GBK cannot. Writing such a file as gb18030
    produces bytes that are illegal in GBK, so Windows Notepad / Excel /
    legacy readers — which decode .txt as GBK — render every mask char as
    ``?``.

    Strategy:
      * For ``gbk`` / ``gb18030`` sources, encode as **GBK** (the strict
        Windows-compatible subset). If the configured mask char is not in
        GBK, ``UnicodeEncodeError`` fires and we fall back to UTF-8 — better
        a UTF-8 file modern readers open than a gb18030 file every GBK
        reader mojibakes.
      * For every other codec, encode strictly with the source codec; if the
        mask char cannot be represented, fall back to UTF-8.
      * UTF-16 keeps its BOM and endianness.

    Content correctness always wins over byte-shape preservation.
    """
    if codec == _CODEC_UTF16_LE:
        return b"\xff\xfe" + text.encode(_CODEC_UTF16_LE)
    if codec == _CODEC_UTF16_BE:
        return b"\xfe\xff" + text.encode(_CODEC_UTF16_BE)

    # GB family: prefer the strict GBK subset so legacy Windows readers open
    # the masked file without mojibake. gb18030-only chars (common mask glyphs)
    # are not GBK-representable → fall through to the UTF-8 fallback.
    if codec in ("gbk", "gb18030", "gb2312"):
        try:
            return text.encode("gbk", errors="strict")
        except UnicodeEncodeError:
            logger.warning(
                "masked text contains characters outside GBK (source codec %s); falling back to UTF-8",
                codec,
            )
            return text.encode("utf-8")

    try:
        # Strict: the default error handler for some legacy codecs silently
        # replaces unencodable chars with '?'. We MUST raise so the UTF-8
        # fallback below kicks in instead of leaking '?'s.
        return text.encode(codec, errors="strict")
    except UnicodeEncodeError:
        logger.warning(
            "masked text contains characters outside source codec %s; falling back to UTF-8",
            codec,
        )
        return text.encode("utf-8")
