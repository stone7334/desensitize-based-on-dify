import logging
import operator

from flask import request
from flask_restx import Resource
from pydantic import BaseModel, Field

from controllers.common.schema import register_schema_model
from controllers.console import console_ns
from controllers.console.wraps import account_initialization_required, setup_required
from libs.login import login_required

logger = logging.getLogger(__name__)


def _get_raner_funcs():
    """延迟导入：仅在首次调用时加载 torch/transformers，避免 Dify 启动阻塞"""
    from internal.raner_local.raner_infer import get_all_sensitive_info, raner_predict, regex_pii_extract
    return raner_predict, regex_pii_extract, get_all_sensitive_info


def _format_text_with_entities(text: str, entities: list[dict]) -> str:
    """将原文中的实体用 <【类型】>实体</类型> 标签包裹返回

    按 start 倒序插入，避免坐标偏移。重叠实体取第一个。
    """
    if not entities:
        return text

    sorted_ents = sorted(entities, key=operator.itemgetter("start"), reverse=True)

    result = text
    last_end = len(result) + 1
    for ent in sorted_ents:
        start = ent["start"]
        end = ent["end"]
        if end > last_end:
            continue
        label = f"<【{ent['entity_type']}】>{ent['entity_text']}</【{ent['entity_type']}】>"
        result = result[:start] + label + result[end:]
        last_end = start

    return result


class NerTextPayload(BaseModel):
    text: str = Field(description="Input text for NER extraction", min_length=1)
    format: str = Field(
        default="json",
        description="Return format: 'json' (separate), 'all' (combined), 'text' (formatted)",
    )


register_schema_model(console_ns, NerTextPayload)


@console_ns.route("/inner/raner/ner")
class NerApi(Resource):
    @console_ns.doc("raner_ner_extract")
    @console_ns.doc(description="Extract entities with format parameter")
    @console_ns.expect(console_ns.models[NerTextPayload.__name__])
    @setup_required
    @login_required
    @account_initialization_required
    def post(self):
        """Extract named entities and PII from text using RaNER + regex.

        format parameter controls the response shape:
        - 'json' (default): returns separate entities and pii_entities lists
        - 'all': returns single combined entities list
        - 'text': returns original text with entities wrapped in <【type】> tags

        Returns:
            dict: entity results or formatted text
        """
        args = NerTextPayload.model_validate(request.get_json(silent=True) or {})
        text = args.text
        output_format = args.format

        raner_predict, regex_pii_extract, get_all_sensitive_info = _get_raner_funcs()

        if output_format == "text":
            try:
                all_ents = get_all_sensitive_info(text)
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            formatted = _format_text_with_entities(text, all_ents)
            return {"formatted_text": formatted}, 200

        if output_format == "all":
            try:
                all_ents = get_all_sensitive_info(text)
            except Exception:
                logger.exception("Combined NER extraction failed")
                all_ents = []
            return {"entities": all_ents}, 200

        # default: separate NER entities and PII entities
        try:
            ner_ents = raner_predict(text)
        except Exception:
            logger.exception("RaNER model inference failed")
            ner_ents = []

        try:
            pii_ents = regex_pii_extract(text)
        except Exception:
            logger.exception("Regex PII extraction failed")
            pii_ents = []

        return {
            "entities": ner_ents,
            "pii_entities": pii_ents,
        }, 200
