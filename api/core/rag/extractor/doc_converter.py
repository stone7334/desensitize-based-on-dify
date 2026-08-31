"""
Convert legacy Microsoft Word .doc files to .docx using LibreOffice headless.

Boundaries and invariants:
- Only used on the dataset upload path (``FileService.upload_file`` with ``source="datasets"``),
  so every stored/recorded artifact is already a .docx and downstream parsing (python-docx
  via ``WordExtractor``) and original-file preview (docx-preview) reuse the .docx pipeline.
  The ``.doc`` branch in ``ExtractProcessor`` (external Unstructured service) is never
  reached for dataset uploads converted here.
- Standard library only (``subprocess`` + ``tempfile``) — no new Python dependencies,
  offline-friendly for air-gapped production deployments.
- Each conversion runs LibreOffice with its own ``UserInstallation`` profile inside a
  per-call temp directory, so concurrent conversions never fight over LibreOffice's
  singleton profile lock.
- Failures raise :class:`DocConversionError` with messages distinguishing "soffice binary
  not found" from "conversion failed". Encrypted or corrupted .doc files typically make
  soffice exit with code 0 while producing no output, so the existence of the output file
  — not the exit code — is the authoritative success signal.
- Output lifecycle contract: :func:`convert_doc_to_docx` writes into a caller-owned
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

_CONVERSION_TIMEOUT_SECONDS = 60
_STDERR_EXCERPT_LIMIT = 500


class DocConversionError(ValueError):
    """Raised when a legacy .doc file cannot be converted to .docx."""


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


def convert_doc_to_docx(file_path: str | Path, output_dir: str | Path) -> str:
    """Convert a legacy .doc file to .docx with LibreOffice headless.

    :param file_path: path to the source .doc file.
    :param output_dir: caller-owned directory receiving the converted ``<input stem>.docx``.
        The output must NOT live in a temp dir this function cleans up — any temp dir
        created here is deleted on return, which would make the returned path unreadable
        (the exact bug this contract prevents: ``is_file()`` passes inside the function,
        the caller's ``read_bytes()`` then fails after cleanup).
    :return: path to the converted .docx file inside ``output_dir``; the caller owns its
        lifecycle.
    :raises DocConversionError: when the source file is missing, the soffice binary cannot
        be found, the conversion times out, or no .docx output is produced.
    """
    input_path = Path(file_path).resolve()
    if not input_path.is_file():
        raise DocConversionError(f".doc file not found: {input_path}")

    soffice_path = _resolve_soffice_path()

    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Isolated LibreOffice profile in a per-call temp dir (safe to delete once soffice
    # exits) so concurrent conversions never fight over LibreOffice's singleton
    # profile lock. The converted output goes to the caller-owned ``output_dir``.
    with tempfile.TemporaryDirectory(prefix="dify_doc_convert_", ignore_cleanup_errors=True) as temp_dir:
        temp_path = Path(temp_dir)
        profile_uri = (temp_path / "lo_profile").as_uri()
        # Stage the source under a per-call unique ASCII name so soffice only ever
        # sees ASCII paths: non-ASCII stems would otherwise risk locale-dependent
        # mangling of the derived output filename ("<input stem>.docx") that we
        # match below. The output is renamed back to the original stem afterwards,
        # preserving the "<input stem>.docx" contract.
        staged_name = f"doc_in_{uuid.uuid4().hex}"
        staged_path = temp_path / f"{staged_name}.doc"
        shutil.copy2(input_path, staged_path)
        command = [
            soffice_path,
            "--headless",
            "--convert-to",
            "docx",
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
                f".doc → .docx conversion timed out after {_CONVERSION_TIMEOUT_SECONDS}s"
            ) from exc

        # soffice writes "<staged name>.docx" into --outdir.
        raw_output_path = out_dir / f"{staged_name}.docx"
        if not raw_output_path.is_file():
            stderr_excerpt = (completed.stderr or completed.stdout or "").strip()
            detail = f": {stderr_excerpt[-_STDERR_EXCERPT_LIMIT:]}" if stderr_excerpt else ""
            raise DocConversionError(
                f".doc → .docx conversion failed (exit code {completed.returncode})."
                f" The file may be encrypted or corrupted{detail}"
            )

        # Restore the "<input stem>.docx" contract (no-op when the stem is ASCII-safe).
        output_path = out_dir / f"{input_path.stem}.docx"
        if output_path != raw_output_path:
            raw_output_path.replace(output_path)

        logger.info("Converted .doc to .docx: %s -> %s", input_path, output_path)
        return str(output_path)


def convert_doc_bytes_to_docx_bytes(content: bytes) -> bytes:
    """Convert raw .doc bytes to .docx bytes.

    Convenience wrapper around :func:`convert_doc_to_docx` for upload hooks that hold
    the file in memory: bytes are spilled to a temp .doc file with a fixed ASCII name
    (so the output path is deterministic), converted into the same caller-owned temp
    dir, and read back — all inside one scope so nothing is deleted prematurely.
    """
    with tempfile.TemporaryDirectory(prefix="dify_doc_upload_") as temp_dir:
        input_path = Path(temp_dir) / "input.doc"
        input_path.write_bytes(content)
        output_path = convert_doc_to_docx(input_path, output_dir=temp_dir)
        return Path(output_path).read_bytes()
