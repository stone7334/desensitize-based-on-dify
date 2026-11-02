"""Render a file-grading report payload to PDF bytes via xhtml2pdf.

Chinese glyphs use reportlab's built-in CID font ``STSong-Light`` — no
font files are shipped.  The HTML template lives at
``templates/file_grading_report.html`` and only uses the CSS subset that
xhtml2pdf supports (tables, borders, background-color, width %).
"""

import html
import io
import string
from pathlib import Path
from typing import Any

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from xhtml2pdf import pisa

_TEMPLATE_PATH = Path(__file__).resolve().parent.parent / "templates" / "file_grading_report.html"

# Grade badge colours (mirrors the frontend grading palette).
GRADE_COLORS = {
    "PL4": "#B42318",
    "PL3-3": "#D92D20",
    "PL3-2": "#F04438",
    "PL3-1": "#F79009",
    "PL2": "#12B76A",
    "PL1": "#667085",
}

_font_registered = False


def _ensure_cjk_font() -> None:
    global _font_registered
    if not _font_registered:
        pdfmetrics.registerFont(UnicodeCIDFont("STSong-Light"))
        _font_registered = True


def _esc(value: Any) -> str:
    return html.escape("" if value is None else str(value))


def _type_rows(report: dict[str, Any]) -> str:
    rows = report.get("type_distribution") or []
    if not rows:
        return '<tr><td colspan="3" class="empty">无</td></tr>'
    return "".join(
        "<tr>"
        f"<td>{_esc(item.get('type'))}</td>"
        f"<td>{_esc(item.get('level'))}</td>"
        f"<td>{_esc(item.get('count'))}</td>"
        "</tr>"
        for item in rows
    )


def _detail_rows(report: dict[str, Any]) -> str:
    rows = report.get("detail") or []
    if not rows:
        return '<tr><td colspan="4" class="empty">无</td></tr>'
    return "".join(
        "<tr>"
        f"<td>{_esc(item.get('type'))}</td>"
        f"<td>{_esc(item.get('level'))}</td>"
        f"<td>{_esc(item.get('count'))}</td>"
        f"<td>{_esc(item.get('sample'))}</td>"
        "</tr>"
        for item in rows
    )


def _rule_rows(report: dict[str, Any], grade: str) -> str:
    return "".join(
        "<tr>"
        f'<td class="{("hit" if rule.get("grade") == grade else "")}">{_esc(rule.get("grade"))}</td>'
        f'<td class="{("hit" if rule.get("grade") == grade else "")}">{_esc(rule.get("description"))}</td>'
        "</tr>"
        for rule in report.get("rules") or []
    )


def render_grading_report_pdf(report: dict[str, Any]) -> bytes:
    """Render one report dict (from ``get_grading_report``) to PDF bytes."""
    _ensure_cjk_font()

    grade = str(report.get("grade") or "")
    template = string.Template(_TEMPLATE_PATH.read_text(encoding="utf-8"))
    page = template.safe_substitute(
        report_no=_esc(report.get("report_no")),
        file_name=_esc(report.get("file_name")),
        file_path=_esc(report.get("file_path")),
        ext=_esc(report.get("ext")),
        detected_at=_esc(report.get("detected_at") or "-"),
        graded_at=_esc(report.get("graded_at") or "-"),
        grade=_esc(grade),
        grade_color=GRADE_COLORS.get(grade, "#667085"),
        entity_count=_esc(report.get("entity_count")),
        pl4_count=_esc(report.get("pl4_count")),
        pl3_count=_esc(report.get("pl3_count")),
        pl2_count=_esc(report.get("pl2_count")),
        suggestion=_esc(report.get("suggestion")),
        type_rows=_type_rows(report),
        detail_rows=_detail_rows(report),
        rule_rows=_rule_rows(report, grade),
    )

    buffer = io.BytesIO()
    pisa.CreatePDF(io.BytesIO(page.encode("utf-8")), dest=buffer, encoding="utf-8")
    return buffer.getvalue()
