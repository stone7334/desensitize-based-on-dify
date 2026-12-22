"""Read/write the Ollama plugin's hard-coded HTTP read timeout.

The ``langgenius/ollama`` plugin hard-codes ``timeout=(10, 300)`` in its
``requests`` calls (``models/llm/llm.py`` plus rerank / text_embedding). The
value is not exposed as a credential field or environment variable, so the
only way to change it without forking the plugin is to patch the installed
plugin files.

Installed plugins live under the shared plugin storage root (``/app/storage``
in Docker, overridable with ``OLLAMA_PLUGIN_STORAGE_ROOT``):

- ``cwd/langgenius/ollama-<version>@<hash>/`` — extracted working copy
- ``plugin_packages/langgenius/ollama:<version>@<hash>`` — cached plugin zip

Both are rewritten and stale bytecode is dropped so a re-extract keeps the
patch. An already-running plugin worker does not re-read the files: the
plugin daemon must be restarted for a new value to take effect.

Upper-layer caps still apply: api ``PLUGIN_DAEMON_TIMEOUT`` and plugin daemon
``PLUGIN_MAX_EXECUTION_TIMEOUT`` (both default 600s) bound any larger value.
"""

from __future__ import annotations

import logging
import os
import re
import zipfile
from pathlib import Path

logger = logging.getLogger(__name__)

OLLAMA_TIMEOUT_CODE_TYPE = "ollamatimeout"
DEFAULT_OLLAMA_TIMEOUT = 300
MIN_OLLAMA_TIMEOUT = 30
MAX_OLLAMA_TIMEOUT = 3600

_TARGET_FILES = (
    "models/llm/llm.py",
    "models/rerank/rerank.py",
    "models/text_embedding/text_embedding.py",
)
_TIMEOUT_PATTERN = re.compile(r"timeout=\(10,\s*(\d+)\)")
_TIMEOUT_PATTERN_BYTES = re.compile(rb"timeout=\(10,\s*(\d+)\)")


class OllamaPluginTimeoutError(RuntimeError):
    """Raised when the installed Ollama plugin cannot be located or patched."""


def plugin_storage_root() -> Path:
    """Return the plugin storage root reachable from the api process.

    In Docker the api container mounts the same storage volume at
    ``/app/storage`` as ``plugin_daemon``. Local dev runs the api process on
    the host, so ``OLLAMA_PLUGIN_STORAGE_ROOT`` (api config / env) can point
    at the host directory bind-mounted as plugin_daemon's ``/app/storage``.
    """
    from configs import dify_config

    configured = getattr(dify_config, "OLLAMA_PLUGIN_STORAGE_ROOT", None)
    raw = (
        configured
        or os.environ.get("OLLAMA_PLUGIN_STORAGE_ROOT")
        or os.environ.get("PLUGIN_STORAGE_LOCAL_ROOT")
        or "/app/storage"
    )
    return Path(raw)


def _extracted_plugin_dirs(root: Path) -> list[Path]:
    base = root / "cwd" / "langgenius"
    if not base.is_dir():
        return []
    return sorted(p for p in base.glob("ollama-*") if p.is_dir())


def _package_files(root: Path) -> list[Path]:
    base = root / "plugin_packages" / "langgenius"
    if not base.is_dir():
        return []
    return sorted(p for p in base.glob("ollama:*") if p.is_file())


def _replace_timeout(text: str, timeout: int) -> tuple[str, int]:
    return _TIMEOUT_PATTERN.subn(f"timeout=(10, {timeout})", text)


def read_plugin_timeout() -> int | None:
    """Return the read timeout currently written in the installed plugin.

    Checks the extracted working copy first, then the cached plugin zip
    package. Returns ``None`` when the plugin or the timeout expression
    cannot be found.
    """
    root = plugin_storage_root()
    for plugin_dir in _extracted_plugin_dirs(root):
        target = plugin_dir / _TARGET_FILES[0]
        if not target.is_file():
            continue
        try:
            match = _TIMEOUT_PATTERN.search(target.read_text(encoding="utf-8"))
        except OSError:
            logger.warning("Failed to read Ollama plugin file %s", target, exc_info=True)
            continue
        if match:
            return int(match.group(1))
    for package in _package_files(root):
        try:
            with zipfile.ZipFile(package, "r") as zf:
                for name in zf.namelist():
                    if not name.endswith(_TARGET_FILES[0]):
                        continue
                    match = _TIMEOUT_PATTERN_BYTES.search(zf.read(name))
                    if match:
                        return int(match.group(1))
        except (OSError, zipfile.BadZipFile):
            logger.warning("Failed to inspect Ollama plugin package %s", package, exc_info=True)
    return None


def _clear_bytecode(py_file: Path) -> None:
    pycache = py_file.parent / "__pycache__"
    if not pycache.is_dir():
        return
    for pyc in pycache.glob(f"{py_file.stem}.*.pyc"):
        try:
            pyc.unlink()
        except OSError:
            logger.warning("Failed to remove stale bytecode %s", pyc, exc_info=True)


def _patch_extracted(plugin_dir: Path, timeout: int) -> int:
    replaced = 0
    for rel in _TARGET_FILES:
        target = plugin_dir / rel
        if not target.is_file():
            continue
        try:
            original = target.read_text(encoding="utf-8")
            updated, count = _replace_timeout(original, timeout)
            if count:
                target.write_text(updated, encoding="utf-8")
                replaced += count
            _clear_bytecode(target)
        except OSError as exc:
            raise OllamaPluginTimeoutError(f"写入 Ollama 插件文件失败（{target}）：{exc}") from exc
    return replaced


def _patch_package(package: Path, timeout: int) -> int:
    replaced = 0
    tmp = package.with_name(f"{package.name}.tmp")
    replacement = f"timeout=(10, {timeout})".encode()
    try:
        with zipfile.ZipFile(package, "r") as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
            for item in zin.infolist():
                data = zin.read(item.filename)
                if item.filename.endswith(_TARGET_FILES):
                    data, count = _TIMEOUT_PATTERN_BYTES.subn(replacement, data)
                    replaced += count
                zout.writestr(item, data)
        os.replace(tmp, package)
    except (OSError, zipfile.BadZipFile) as exc:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
        raise OllamaPluginTimeoutError(f"写入 Ollama 插件包失败（{package}）：{exc}") from exc
    return replaced


def apply_plugin_timeout(timeout: int) -> int:
    """Rewrite the installed Ollama plugin read timeout to ``timeout`` seconds.

    Patches every matching timeout expression in the extracted working copies
    and cached zip packages. Returns the number of replacements made; raises
    :class:`OllamaPluginTimeoutError` when the plugin is missing or no
    ``timeout=(10, N)`` expression is found.
    """
    root = plugin_storage_root()
    plugin_dirs = _extracted_plugin_dirs(root)
    packages = _package_files(root)
    if not plugin_dirs and not packages:
        raise OllamaPluginTimeoutError(
            f"未找到已安装的 Ollama 插件（存储目录：{root}），请确认插件已安装"
        )

    replaced = 0
    for plugin_dir in plugin_dirs:
        replaced += _patch_extracted(plugin_dir, timeout)
    for package in packages:
        replaced += _patch_package(package, timeout)
    if replaced == 0:
        raise OllamaPluginTimeoutError("未在 Ollama 插件文件中找到 timeout=(10, N) 配置，请确认插件版本")
    logger.info(
        "Patched Ollama plugin timeout to %ss (%d occurrence(s), storage=%s)",
        timeout,
        replaced,
        root,
    )
    return replaced
