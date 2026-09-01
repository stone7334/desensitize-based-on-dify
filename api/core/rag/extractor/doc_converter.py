"""
Convert legacy Microsoft Office binary formats using LibreOffice headless.

Currently covered:
- Word ``.doc`` → ``.docx``
- Excel ``.xls`` → ``.xlsx``

Boundaries and invariants:
- Only used on the dataset upload path (``FileService.upload_file``), so every
  stored/recorded artifact is already an OOXML file and downstream parsing
  (python-docx / openpyxl-based extractors) and original-file preview
  (docx-preview / Univer) reuse the modern-format pipeline. The legacy
  ``.doc``/``.xls`` branches in ``ExtractProcessor`` (external Unstructured
  service) are never reached for dataset uploads converted here.
- Standard library only (``subprocess`` + ``tempfile``) — no new Python dependencies,
  offline-friendly for air-gapped production deployments.
- Each conversion runs LibreOffice with its own ``UserInstallation`` profile inside a
  per-call temp directory, so concurrent conversions never fight over LibreOffice's
  singleton profile lock.
- Failures raise :class:`DocConversionError` with messages distinguishing "soffice binary
  not found" from "conversion failed". Encrypted or corrupted legacy files typically make
  soffice exit with code 0 while producing no output, so the existence of the output file
  — not the exit code — is the authoritative success signal.
- Output lifecycle contract: the ``convert_*`` functions write into a caller-owned
  ``output_dir``. Temp dirs created inside this module only hold the LibreOffice profile
  and are deleted on return, so converted output must never be placed there.
"""

import logging
import shutil
import subprocess
import tempfile
import uuid
from pathlib import Path

from configs import dify_config

logger = logging.getLogger(__name__)

DOCX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

_CONVERSION_TIMEOUT_SECONDS = 60
_STDERR_EXCERPT_LIMIT = 500


class DocConversionError(ValueError):
    """Raised when a legacy binary Office file cannot be converted to its OOXML counterpart."""


def _resolve_soffice_path() -> str:
    """Resolve the soffice executable from ``DOC_CONVERT_SOFFICE_PATH``.

    Supports both an absolute/relative path to the binary and a bare command name
    resolved via PATH (the production Linux default). Raises :class:`DocConversionError`
    when the binary cannot be located.
    """
    configured = dify_config.DOC_CONVERT_SOFFICE_PATH
    resolved = shutil.which(configured)
    if not resolved:
        raise DocConversionError(
            f"LibreOffice soffice executable not found (DOC_CONVERT_SOFFICE_PATH={configured!r})."
            " Install LibreOffice or set DOC_CONVERT_SOFFICE_PATH to the soffice binary path."
        )
    return resolved


def _convert_with_soffice(
    file_path: str | Path,
    output_dir: str | Path,
    *,
    source_ext: str,
    target_ext: str,
) -> str:
    """Convert a legacy binary Office file to its OOXML counterpart via soffice headless.

    Shared engine behind :func:`convert_doc_to_docx` and :func:`convert_xls_to_xlsx`.
    LibreOffice derives the target filter from the ``--convert-to`` extension
    (``docx`` → "MS Word 2007 XML", ``xlsx`` → "Calc MS Excel 2007 XML").

    :param file_path: path to the source file.
    :param output_dir: caller-owned directory receiving the converted ``<input stem>.<target_ext>``.
        The output must NOT live in a temp dir this function cleans up — any temp dir
        created here is deleted on return, which would make the returned path unreadable
        (the exact bug this contract prevents: ``is_file()`` passes inside the function,
        the caller's ``read_bytes()`` then fails after cleanup).
    :return: path to the converted file inside ``output_dir``; the caller owns its lifecycle.
    :raises DocConversionError: when the source file is missing, the soffice binary cannot
        be found, the conversion times out, or no output file is produced.
    """
    conversion_label = f".{source_ext} → .{target_ext}"
    input_path = Path(file_path).resolve()
    if not input_path.is_file():
        raise DocConversionError(f".{source_ext} file not found: {input_path}")

    soffice_path = _resolve_soffice_path()

    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Isolated LibreOffice profile in a per-call temp dir (safe to delete once soffice
    # exits) so concurrent conversions never fight over LibreOffice's singleton
    # profile lock. The converted output goes to the caller-owned ``output_dir``.
    with tempfile.TemporaryDirectory(prefix="dify_office_convert_", ignore_cleanup_errors=True) as temp_dir:
        temp_path = Path(temp_dir)
        profile_uri = (temp_path / "lo_profile").as_uri()
        # Stage the source under a per-call unique ASCII name so soffice only ever
        # sees ASCII paths: non-ASCII stems would otherwise risk locale-dependent
        # mangling of the derived output filename ("<input stem>.<target_ext>") that we
        # match below. The output is renamed back to the original stem afterwards,
        # preserving the "<input stem>.<target_ext>" contract.
        staged_name = f"convert_in_{uuid.uuid4().hex}"
        staged_path = temp_path / f"{staged_name}.{source_ext}"
        shutil.copy2(input_path, staged_path)
        command = [
            soffice_path,
            "--headless",
            "--convert-to",
            target_ext,
            "--outdir",
            str(out_dir),
            f"-env:UserInstallation={profile_uri}",
            str(staged_path),
        ]
        try:
            completed = subprocess.run(
                command,
                capture_output=True,
                # soffice emits UTF-8 diagnostics; never let the OS default codec
                # (e.g. GBK on Windows) crash the output reader thread.
                encoding="utf-8",
                errors="replace",
                timeout=_CONVERSION_TIMEOUT_SECONDS,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            raise DocConversionError(
                f"{conversion_label} conversion timed out after {_CONVERSION_TIMEOUT_SECONDS}s"
            ) from exc

        # soffice writes "<staged name>.<target_ext>" into --outdir.
        raw_output_path = out_dir / f"{staged_name}.{target_ext}"
        if not raw_output_path.is_file():
            stderr_excerpt = (completed.stderr or completed.stdout or "").strip()
            detail = f": {stderr_excerpt[-_STDERR_EXCERPT_LIMIT:]}" if stderr_excerpt else ""
            raise DocConversionError(
                f"{conversion_label} conversion failed (exit code {completed.returncode})."
                f" The file may be encrypted or corrupted{detail}"
            )

        # Restore the "<input stem>.<target_ext>" contract (no-op when the stem is ASCII-safe).
        output_path = out_dir / f"{input_path.stem}.{target_ext}"
        if output_path != raw_output_path:
            raw_output_path.replace(output_path)

        logger.info("Converted %s: %s -> %s", conversion_label, input_path, output_path)
        return str(output_path)


def _convert_bytes_with_soffice(content: bytes, *, source_ext: str, target_ext: str) -> bytes:
    """Convert raw legacy-format bytes to OOXML bytes.

    Convenience wrapper for upload hooks that hold the file in memory: bytes are
    spilled to a temp file with a fixed ASCII name (so the output path is
    deterministic), converted into the same caller-owned temp dir, and read back —
    all inside one scope so nothing is deleted prematurely.
    """
    with tempfile.TemporaryDirectory(prefix="dify_office_upload_") as temp_dir:
        input_path = Path(temp_dir) / f"input.{source_ext}"
        input_path.write_bytes(content)
        output_path = _convert_with_soffice(
            input_path, output_dir=temp_dir, source_ext=source_ext, target_ext=target_ext
        )
        return Path(output_path).read_bytes()


def convert_doc_to_docx(file_path: str | Path, output_dir: str | Path) -> str:
    """Convert a legacy .doc file to .docx with LibreOffice headless.

    :param file_path: path to the source .doc file.
    :param output_dir: caller-owned directory receiving the converted ``<input stem>.docx``.
    :return: path to the converted .docx file inside ``output_dir``; the caller owns its
        lifecycle.
    :raises DocConversionError: when the source file is missing, the soffice binary cannot
        be found, the conversion times out, or no .docx output is produced.
    """
    return _convert_with_soffice(file_path, output_dir, source_ext="doc", target_ext="docx")


def convert_doc_bytes_to_docx_bytes(content: bytes) -> bytes:
    """Convert raw .doc bytes to .docx bytes."""
    return _convert_bytes_with_soffice(content, source_ext="doc", target_ext="docx")


def convert_xls_to_xlsx(file_path: str | Path, output_dir: str | Path) -> str:
    """Convert a legacy .xls file to .xlsx with LibreOffice headless.

    :param file_path: path to the source .xls file.
    :param output_dir: caller-owned directory receiving the converted ``<input stem>.xlsx``.
    :return: path to the converted .xlsx file inside ``output_dir``; the caller owns its
        lifecycle.
    :raises DocConversionError: when the source file is missing, the soffice binary cannot
        be found, the conversion times out, or no .xlsx output is produced.
    """
    return _convert_with_soffice(file_path, output_dir, source_ext="xls", target_ext="xlsx")


def convert_xls_bytes_to_xlsx_bytes(content: bytes) -> bytes:
    """Convert raw .xls bytes to .xlsx bytes."""
    return _convert_bytes_with_soffice(content, source_ext="xls", target_ext="xlsx")
