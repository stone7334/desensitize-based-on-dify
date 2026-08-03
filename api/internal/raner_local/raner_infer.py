import sys
import types

# Compatibility shim: modelscope 1.39.0 requires transformers.onnx.OnnxConfig,
# which was removed in transformers >= 4.35. Inject a minimal shim before importing modelscope.
if "transformers.onnx" not in sys.modules:
    _onnx_mod = types.ModuleType("transformers.onnx")

    class _OnnxConfig:
        pass

    _onnx_mod.OnnxConfig = _OnnxConfig
    sys.modules["transformers.onnx"] = _onnx_mod

import re

from modelscope.pipelines import pipeline
from modelscope.utils.constant import Tasks

MODEL_PATH = "D:/models/raner_ner/raner_named-entity-recognition_chinese-base-generic"

_ner_pipeline = None

# Entity type mapping: RaNER English labels -> Chinese display names
ENTITY_TYPE_MAP = {
    "PER": "人名",
    "LOC": "地名",
    "GPE": "地名",
    "ORG": "组织机构",
}


def _get_pipeline():
    """懒加载：首次调用时才加载模型，避免 Dify 启动阻塞"""
    global _ner_pipeline
    if _ner_pipeline is None:
        _ner_pipeline = pipeline(
            task=Tasks.named_entity_recognition,
            model=MODEL_PATH,
        )
    return _ner_pipeline


def raner_predict(text: str):
    """调用本地 RaNER pipeline 抽取实体，返回带起止坐标的实体列表"""
    ner_pipeline = _get_pipeline()
    result = ner_pipeline(text)
    entities = []
    for ent in result.get("output", []):
        raw_type = ent["type"]
        cn_type = ENTITY_TYPE_MAP.get(raw_type, raw_type)
        entities.append({
            "entity_text": ent["span"],
            "entity_type": cn_type,
            "start": int(ent["start"]),
            "end": int(ent["end"]),
        })
    return entities


def regex_pii_extract(text: str):
    """正则捕获结构化敏感信息：手机号/身份证/邮箱/银行卡"""
    rules = {
        "手机号码": r"1[3-9]\d{9}",
        "身份证号": r"[1-9]\d{5}(18|19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]",
        "银行卡号": r"\d{16,19}",
        "邮箱": r"[a-zA-Z0-9_\-]+@[a-zA-Z0-9_\-]+(\.[a-zA-Z0-9_\-]+)+",
    }
    res = []
    for name, pat in rules.items():
        for match in re.finditer(pat, text):
            res.append({
                "entity_text": match.group(),
                "entity_type": name,
                "start": match.start(),
                "end": match.end(),
            })
    return res


def get_all_sensitive_info(text: str):
    """合并 RaNER 实体 + 正则隐私数据，统一返回"""
    ner_ents = raner_predict(text)
    reg_ents = regex_pii_extract(text)
    return ner_ents + reg_ents
