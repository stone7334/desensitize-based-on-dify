# 自研（非 Dify 上游）文件清单

- 仓库：`d:/DEV/dify114/dify`
- 对比基线：`a8d380bcaf`（origin/main，Dify 上游最后一次同步点，2026-05-27）
- 当前提交：`b0c46ac091`
- 统计：自研新增 **288** 个文件（已剔除 46 个不纳入许可的文件）；修改过的 Dify 原版文件 **183** 个；删除的 Dify 原版文件 **14** 个

> 结论：新增（A）文件属于自研代码，可纳入 LICENSE-PROPRIETARY.txt 单独授权；
> 修改（M）/删除（D）的 Dify 原版文件仍属 Dify 衍生代码，不能改授专有许可。

## 统计

| 分类 | 文件数 |
| --- | --- |
| 许可证与声明文件 | 2 |
| 后端 · 脱敏引擎 / 检测推理（api/internal） | 47 |
| 后端 · 数据库迁移（api/migrations） | 50 |
| 后端 · 数据模型（api/models） | 11 |
| 后端 · API 控制器（api/controllers） | 8 |
| 后端 · 业务服务（api/services） | 7 |
| 后端 · Celery 异步任务（api/tasks） | 3 |
| 后端 · 报告模板（api/templates） | 1 |
| 后端 · 单元测试（api/tests） | 13 |
| 后端 · 开发调试脚本 / 工具模块 | 3 |
| 前端 · 页面路由（web/app/**/page.tsx 等） | 46 |
| 前端 · 业务组件 | 76 |
| 前端 · service 接口层 | 7 |
| 前端 · 常量与按钮权限 | 1 |
| 前端 · 国际化文案 | 3 |
| 前端 · 静态资源 | 1 |
| 项目文档 | 8 |
| 数据库脚本（sql） | 1 |
| 需排除（非自研） | 3 |
| **自研合计（不含需排除项）** | **288** |

## 许可证与声明文件（2）

```text
LICENSE-PROPRIETARY.txt
NOTICE
```

## 后端 · 脱敏引擎 / 检测推理（api/internal）（47）

```text
api/internal/__init__.py
api/internal/audio_mask/__init__.py
api/internal/audio_mask/masker.py
api/internal/csv_mask/__init__.py
api/internal/csv_mask/masker.py
api/internal/docx_mask/masker.py
api/internal/face_mask/__init__.py
api/internal/face_mask/detector.py
api/internal/face_mask/mosaic.py
api/internal/face_mask/processor.py
api/internal/html_mask/__init__.py
api/internal/html_mask/masker.py
api/internal/image_detect.py
api/internal/image_mask/__init__.py
api/internal/image_mask/burn_in.py
api/internal/image_mask/masker.py
api/internal/masking_common.py
api/internal/memprivacy/__init__.py
api/internal/memprivacy/memprivacy_infer.py
api/internal/memprivacy/mode_utils.py
api/internal/memprivacy/prompt_assembler.py
api/internal/memprivacy/prompt_factory_data.py
api/internal/memprivacy/prompts/detect.default.txt
api/internal/memprivacy/prompts/detect.skeleton.txt
api/internal/memprivacy/prompts/detect.skeleton_20260909bak.txt
api/internal/memprivacy/prompts/detect.txt
api/internal/ollama_plugin_config.py
api/internal/paddle_ocr/__init__.py
api/internal/paddle_ocr/ocr_infer.py
api/internal/pdf_mask/__init__.py
api/internal/pdf_mask/masker.py
api/internal/pptx_mask/__init__.py
api/internal/pptx_mask/masker.py
api/internal/qwen_vl/__init__.py
api/internal/qwen_vl/prompts/detect.default.txt
api/internal/qwen_vl/prompts/detect.txt
api/internal/qwen_vl/qwen_vl_infer.py
api/internal/raner_local/__init__.py
api/internal/raner_local/raner_infer.py
api/internal/raner_local/raner_model_config.py
api/internal/txt_mask/__init__.py
api/internal/txt_mask/masker.py
api/internal/txt_mask/text_encoding.py
api/internal/video_mask/__init__.py
api/internal/video_mask/masker.py
api/internal/xlsx_mask/__init__.py
api/internal/xlsx_mask/masker.py
```

## 后端 · 数据库迁移（api/migrations）（50）

```text
api/migrations/versions/2026_08_07_1430-a3f7c2e91b4d_add_sensitive_regex_rules.py
api/migrations/versions/2026_08_08_0900-c5f0a2b3d4e6_add_code_dictionary.py
api/migrations/versions/2026_08_10_1030-e8b1f4a2c7d9_add_sensitive_entities_memprivacy.py
api/migrations/versions/2026_08_16_2330-a9f2c5d4e6b8_add_sensitive_entities_memprivacy_17b.py
api/migrations/versions/2026_08_17_0000-b3d8a7c2e9f4_alter_sensitive_entities_cols_to_jsonb.py
api/migrations/versions/2026_08_22_0000-c4e5a7b8f9d1_add_detection_task_tables.py
api/migrations/versions/2026_08_23_0000-d7e8f9a0b1c2_add_indexing_progress_fields.py
api/migrations/versions/2026_08_27_0000_a1b2c3d4e5f6_add_token_and_time_fields.py
api/migrations/versions/2026_08_27_0001_b1c2d3e4f5a6_add_token_and_time_to_files.py
api/migrations/versions/2026_08_27_0002_c2d3e4f5a6b7_add_rate_snapshot_fields.py
api/migrations/versions/2026_08_28_0001_d3e4f5a6b7c8_add_completion_tokens_and_latency.py
api/migrations/versions/2026_08_28_0002_e4f5a6b7c8d9_add_task_generation_rate_totals.py
api/migrations/versions/2026_08_29_0000_f0a1b2c3d4e5_add_detection_token_usage.py
api/migrations/versions/2026_09_01_0000_zz123abc456d_add_sensitive_entities_image.py
api/migrations/versions/2026_09_05_1200-e7b2c9d4f1a8_add_memprivacy_scope_types.py
api/migrations/versions/2026_09_06_1800-f8a3c1d5e2b9_memprivacy_prompt_assembly.py
api/migrations/versions/2026_09_06_1900-b9c4d7e2f5a1_add_detection_task_kind.py
api/migrations/versions/2026_09_09_2100-add_ui_disabled_to_memprivacy_scope_types.py
api/migrations/versions/2026_09_12_1200-c1d2e3f4a5b6_memprivacy_db_prompt.py
api/migrations/versions/2026_09_13_1200-d4e5f6a7b8c9_add_mask_char_rule_to_memprivacy_scope_types.py
api/migrations/versions/2026_09_14_0000-a5b6c7d8e9f0_add_doc_masking_task_tables.py
api/migrations/versions/2026_09_15_0000-b6c7d8e9f0a1_add_masked_entity_detail_columns.py
api/migrations/versions/2026_09_16_0000-c7d8e9f0a1b2_add_paragraph_progress_to_doc_masking_tasks.py
api/migrations/versions/2026_10_10_0000-e9b2c4d6f8a1_add_custom_roles.py
api/migrations/versions/2026_10_14_1000-d3a5b7c9e1f2_add_detection_task_file_entities.py
api/migrations/versions/2026_10_19_0000-c8d9eaf0b1c3_add_transcript_segments_to_doc_masking_task_files.py
api/migrations/versions/2026_10_20_0000-d1e2f3a4b5c6_add_current_stage_to_doc_masking_tasks.py
api/migrations/versions/2026_10_21_0000-e5f6a7b8c9d0_add_progress_history_to_doc_masking_task_files.py
api/migrations/versions/2026_10_21_0100-f6a7b8c9d0e1_add_frame_ocr_segments_to_doc_masking_task_files.py
api/migrations/versions/2026_10_22_0000-b7c3d9e1f2a4_add_user_upload_tables.py
api/migrations/versions/2026_10_22_0100-c8d4e5f6a7b8_add_folder_kind.py
api/migrations/versions/2026_10_22_0200-d9e5f7a8b9c0_add_allowed_exts_uploadcfg.py
api/migrations/versions/2026_10_24_0000-e2f3a4b5c6d7_add_delete_audit_logs.py
api/migrations/versions/2026_10_25_0000-b3c4d5e6f7a8_add_llm_usage_to_doc_masking_task_files.py
api/migrations/versions/2026_10_30_0000-a7b8c9d0e1f2_add_file_grading_records.py
api/migrations/versions/2026_11_03_0000-ik001103add01_add_identifier_kind_to_memprivacy_scope_types.py
api/migrations/versions/2026_11_03_0010-ik001103add02_insert_missing_scope_types.py
api/migrations/versions/2026_11_04_0000-b1b2c3d4e5f6_add_audio_video_cols_to_detection_task_files.py
api/migrations/versions/2026_11_05_0000-8f7e6d5c4b3a_add_stage_progress_to_detection_tasks.py
api/migrations/versions/2026_11_05_0100-9a8b7c6d5e4f_add_data_source_to_file_grading_records.py
api/migrations/versions/2026_11_05_0200-b2c3d4e5f6a7_add_gb_level_to_file_grading_records.py
api/migrations/versions/2026_12_08_0000-c9d0e1f2a3b4_add_sensitive_entities_openai.py
api/migrations/versions/2026_12_09_0000-d0e1f2a3b4c5_add_sensitive_entities_ollama.py
api/migrations/versions/2026_12_09_0100-e1f2a3b4c5d6_widen_task_mode_columns.py
api/migrations/versions/2026_12_15_0000-f3a4b5c6d7e8_add_raner_model_key.py
api/migrations/versions/2026_12_16_0000-b7c8d9e0f1a2_add_memprivacy_scope_snapshots.py
api/migrations/versions/2026_12_17_0000-c8d9e0f1a2b3_add_doc_masking_file_image_engine.py
api/migrations/versions/2026_12_17_0001-d9e0f1a2b3c4_add_doc_masking_file_audio_model.py
api/migrations/versions/2026_12_17_0002-e0f1a2b3c4d5_add_doc_masking_file_face_model.py
api/migrations/versions/2026_12_18_0000-f1a2b3c4d5e6_add_custom_role_buttons.py
```

## 后端 · 数据模型（api/models）（11）

```text
api/models/code_dictionary.py
api/models/custom_role.py
api/models/delete_audit.py
api/models/detection_task.py
api/models/doc_masking_task.py
api/models/file_grading.py
api/models/memprivacy_prompt_level.py
api/models/memprivacy_scope_snapshot.py
api/models/memprivacy_scope_type.py
api/models/sensitive_regex_rule.py
api/models/user_upload.py
```

## 后端 · API 控制器（api/controllers）（8）

```text
api/controllers/console/raner/__init__.py
api/controllers/console/raner/detection_task_files.py
api/controllers/console/raner/detection_tasks.py
api/controllers/console/raner/doc_masking_tasks.py
api/controllers/console/raner/file_grading.py
api/controllers/console/raner/file_manager.py
api/controllers/console/raner/ner.py
api/controllers/console/workspace/custom_roles.py
```

## 后端 · 业务服务（api/services）（7）

```text
api/services/custom_role_service.py
api/services/delete_audit_service.py
api/services/file_grading_service.py
api/services/file_manager_service.py
api/services/gbt_constants.py
api/services/gbt_grading_service.py
api/services/upload_session_service.py
```

## 后端 · Celery 异步任务（api/tasks）（3）

```text
api/tasks/detection_task.py
api/tasks/doc_masking_task.py
api/tasks/offline_detection_task.py
```

## 后端 · 报告模板（api/templates）（1）

```text
api/templates/file_grading_report.html
```

## 后端 · 单元测试（api/tests）（13）

```text
api/tests/unit_tests/internal/__init__.py
api/tests/unit_tests/internal/test_csv_mask.py
api/tests/unit_tests/internal/test_face_mask.py
api/tests/unit_tests/internal/test_image_detect.py
api/tests/unit_tests/internal/test_image_mask.py
api/tests/unit_tests/internal/test_mode_utils.py
api/tests/unit_tests/internal/test_pdf_mask.py
api/tests/unit_tests/internal/test_pptx_mask.py
api/tests/unit_tests/internal/test_segment_only_index.py
api/tests/unit_tests/internal/test_txt_mask.py
api/tests/unit_tests/internal/test_video_frame_unmatched.py
api/tests/unit_tests/internal/test_xlsx_mask_batching.py
api/tests/unit_tests/services/test_file_manager_service.py
```

## 后端 · 开发调试脚本 / 工具模块（3）

```text
api/_test_gbt.py
api/core/rag/extractor/doc_converter.py
api/dev/memprivacy_prompt_zero_diff.py
```

## 前端 · 页面路由（web/app/**/page.tsx 等）（46）

```text
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dashboard/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataAudit/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataAudit/detail-drawer.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataAudit/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/shared/FieldsPanel.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/shared/RelatedTablesPanel.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/shared/RelationTree.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/shared/types.ts
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/tabs/ChainViewTab.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/tabs/ConfigTab.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/tabs/OverviewTab.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/dataRelationViewer/tabs/SegmentsTab.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/detectionTasks/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/detectionTasks/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/docMasking/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/docMasking/preview/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/documents/[documentId]/model-comparison/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/documents/[documentId]/model-comparison/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/documents/[documentId]/model-comparison/types.ts
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGrading/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGrading/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGradingFiles/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGradingFiles/gbt/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGradingFiles/gbt/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGradingFiles/gbt/trace-url.ts
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGradingFiles/grade-stamp.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileGradingFiles/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileManager/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileManager/preview/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/fileManager/uploads/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/client.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/comparison.ts
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/consensus-bar.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/entity-list.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/file-picker.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/model-score-cards.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/type-matrix.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/types.ts
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/modelComparison/use-comparison-data.ts
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/offlineDetection/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/offlineDetection/preview/page.tsx
web/app/(commonLayout)/datasets/(datasetDetailLayout)/[datasetId]/sensitiveDetection/page.tsx
web/app/(commonLayout)/model-reference/page.tsx
```

## 前端 · 业务组件（76）

```text
web/app/components/base/image-gallery/bbox-entities-context.tsx
web/app/components/base/image-gallery/bbox-utils.ts
web/app/components/datasets/common/segment-only.ts
web/app/components/datasets/dashboard/index.tsx
web/app/components/datasets/doc-masking/components/audio-file-compare.tsx
web/app/components/datasets/doc-masking/components/doc-masking-header.tsx
web/app/components/datasets/doc-masking/components/doc-masking-sidebar.tsx
web/app/components/datasets/doc-masking/components/docx-highlight.ts
web/app/components/datasets/doc-masking/components/html-file-compare.tsx
web/app/components/datasets/doc-masking/components/image-file-compare.tsx
web/app/components/datasets/doc-masking/components/masking-entity-sidebar.tsx
web/app/components/datasets/doc-masking/components/masking-file-compare.tsx
web/app/components/datasets/doc-masking/components/masking-local-file-list.tsx
web/app/components/datasets/doc-masking/components/pdf-file-compare.tsx
web/app/components/datasets/doc-masking/components/style.module.css
web/app/components/datasets/doc-masking/components/txt-file-compare.tsx
web/app/components/datasets/doc-masking/components/xlsx-file-compare.tsx
web/app/components/datasets/doc-masking/components/xlsx-highlight.ts
web/app/components/datasets/doc-masking/index.tsx
web/app/components/datasets/documents/detail/completed/common/bbox-layer.tsx
web/app/components/datasets/documents/detail/completed/common/image-entity-block.tsx
web/app/components/datasets/documents/detail/components/ner-highlight-text.module.css
web/app/components/datasets/documents/detail/components/ner-highlight-text.tsx
web/app/components/datasets/documents/detail/components/sensitive-entity-list.tsx
web/app/components/datasets/documents/detail/hooks/sensitive-detection-context.ts
web/app/components/datasets/documents/detail/hooks/use-sensitive-detection.tsx
web/app/components/datasets/documents/detail/hooks/use-sensitive-entity-label.ts
web/app/components/datasets/documents/detail/original-file-preview-panel.tsx
web/app/components/datasets/documents/detail/utils/parse-ner-text.ts
web/app/components/datasets/documents/detail/utils/sensitive-entity-configs.ts
web/app/components/datasets/file-manager/conflict-dialog.tsx
web/app/components/datasets/file-manager/file-list.tsx
web/app/components/datasets/file-manager/folder-tree.tsx
web/app/components/datasets/file-manager/hooks/upload-pump.ts
web/app/components/datasets/file-manager/hooks/use-fsa-directory.ts
web/app/components/datasets/file-manager/image-preview.tsx
web/app/components/datasets/file-manager/index.tsx
web/app/components/datasets/file-manager/media-preview.tsx
web/app/components/datasets/file-manager/quota-bar.tsx
web/app/components/datasets/file-manager/upload-split-button.tsx
web/app/components/datasets/file-manager/uploads-list.tsx
web/app/components/datasets/hooks/use-detection-mode-label.ts
web/app/components/datasets/offline-detection/components/file-history-modal.tsx
web/app/components/datasets/offline-detection/components/offline-file-header.tsx
web/app/components/datasets/offline-detection/components/style.module.css
web/app/components/datasets/offline-detection/index.tsx
web/app/components/datasets/sensitive-detection/components/detection-sidebar.tsx
web/app/components/datasets/sensitive-detection/components/local-file-header.tsx
web/app/components/datasets/sensitive-detection/components/local-file-list.tsx
web/app/components/datasets/sensitive-detection/components/local-file-tree.tsx
web/app/components/datasets/sensitive-detection/components/sensitive-detection-summary.tsx
web/app/components/datasets/sensitive-detection/components/style.module.css
web/app/components/datasets/sensitive-detection/hooks/use-local-file-page-state.ts
web/app/components/datasets/sensitive-detection/index.tsx
web/app/components/datasets/settings/form/components/audio-detection-section.tsx
web/app/components/datasets/settings/form/components/face-detection-section.tsx
web/app/components/datasets/settings/form/components/image-detection-section.tsx
web/app/components/datasets/settings/form/components/memprivacy-scope-section.tsx
web/app/components/datasets/settings/form/components/sensitive-model-section.tsx
web/app/components/datasets/settings/form/components/sensitive-regex-rules-section.tsx
web/app/components/datasets/settings/form/components/text-mask-style-section.tsx
web/app/components/datasets/settings/form/components/upload-storage-section.tsx
web/app/components/datasets/settings/form/components/video-detection-section.tsx
web/app/components/datasets/settings/form/components/word-pdf-segment-section.tsx
web/app/components/datasets/settings/form/components/xlsx-segment-section.tsx
web/app/components/datasets/settings/use-button-permission.ts
web/app/components/header/account-setting/members-page/edit-member-modal.tsx
web/app/components/header/account-setting/members-page/role-utils.ts
web/app/components/header/account-setting/roles-page/index.tsx
web/app/components/header/account-setting/roles-page/menu-labels.ts
web/app/components/header/account-setting/roles-page/role-form.tsx
web/app/components/header/dataset-dashboard-nav/index.tsx
web/app/components/header/document-manage-nav/index.tsx
web/app/components/header/file-masking-nav/index.tsx
web/app/components/header/offline-detection-nav/index.tsx
web/app/components/header/upload-detection-nav/index.tsx
```

## 前端 · service 接口层（7）

```text
web/service/knowledge/detection-tasks.ts
web/service/knowledge/doc-masking-tasks.ts
web/service/knowledge/file-grading.ts
web/service/knowledge/file-manager.ts
web/service/knowledge/ner.ts
web/service/knowledge/sensitive-detection.ts
web/service/use-custom-roles.ts
```

## 前端 · 常量与按钮权限（1）

```text
web/constants/settings-button-permissions.ts
```

## 前端 · 国际化文案（3）

```text
web/i18n/en-US/file-grading.json
web/i18n/zh-Hans/file-grading.json
web/i18n/zh-Hant/file-grading.json
```

## 前端 · 静态资源（1）

```text
web/public/gbt/gbt-grading-trace.html
```

## 项目文档（8）

```text
README-dify.md
docs/contact.md
docs/demo-env.md
docs/features.md
docs/license.md
docs/local-run.md
docs/security.md
docs/thanks-dify.md
```

## 数据库脚本（sql）（1）

```text
sql/2026_10_24_rename_system_folder.sql
```

## 数据操作（3）

```text
api/internal/memprivacy/prompts/backups/detect.txt.20260906-pre-structured  # 提示词历史备份
api/internal/memprivacy/prompts/backups/mpstatic_20260926_pre-thirdparty-name-fix.restore.sql  # 数据回滚备份脚本
api/internal/memprivacy/prompts/backups/mpstatic_20260926_pre-thirdparty-name-fix.snapshot.json  # 数据快照备份
```



## 其他说明

- 修改过的 Dify 原版文件（183 个，例如 `web/app/components/datasets/documents/detail/*`、
  `api/services/*`、`web/service/*`）只能继续适用 Dify 许可证，即使其中包含自研逻辑。

## 复现命令

```bash
cd d:/DEV/dify114/dify
git diff --name-status --diff-filter=A a8d380bcaf HEAD   # 自研新增文件
git diff --name-status --diff-filter=M a8d380bcaf HEAD   # 被修改的 Dify 原版文件
git diff --name-status --diff-filter=D a8d380bcaf HEAD   # 被删除的 Dify 原版文件
```
