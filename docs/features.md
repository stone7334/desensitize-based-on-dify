<div align="center">

[![返回首页](https://img.shields.io/badge/%E8%BF%94%E5%9B%9E%E9%A6%96%E9%A1%B5-475569?style=flat-square)](../README.md)
[![项目声明](https://img.shields.io/badge/%E9%A1%B9%E7%9B%AE%E5%A3%B0%E6%98%8E-2563eb?style=flat-square)](thanks-dify.md)
[![本地运行](https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E8%BF%90%E8%A1%8C-0d9488?style=flat-square)](local-run.md)
[![DEMO 环境](https://img.shields.io/badge/DEMO%20%E7%8E%AF%E5%A2%83-7c3aed?style=flat-square)](demo-env.md)
![系统功能 · 当前](https://img.shields.io/badge/%E7%B3%BB%E7%BB%9F%E5%8A%9F%E8%83%BD%20%C2%B7%20%E5%BD%93%E5%89%8D-2563eb?style=flat-square)
[![安全问题](https://img.shields.io/badge/%E5%AE%89%E5%85%A8%E9%97%AE%E9%A2%98-dc2626?style=flat-square)](security.md)
[![License](https://img.shields.io/badge/License-16a34a?style=flat-square)](license.md)
[![联系方式](https://img.shields.io/badge/%E8%81%94%E7%B3%BB%E6%96%B9%E5%BC%8F-475569?style=flat-square)](contact.md)

</div>

---

#### 四、系统功能说明

<small><small><small><small>本系统在 Dify 基础框架之上，围绕“敏感信息检测库”构建了一套面向文档敏感信息识别、脱敏、定级与审计的业务功能。进入任一敏感信息检测库后，页面左侧为功能菜单，按使用场景分为数据与概览、检测与脱敏、定级与分析、审计与可视化、配置与扩展五类。下表「路由」列省略公共前缀 `/datasets/{id}`，完整路径为 `/datasets/{id}` + 路由；为控制列宽，菜单列使用界面菜单简称：上传检测＝文档上传检测（批量任务），敏感检测＝文档敏感信息检测（批次），文档脱敏＝文档敏感信息脱敏（批次），关系视图＝数据关系视图。</small></small></small></small>

<small><small><small><small>**快速定位：** [1. 数据与概览](#1-数据与概览) · [2. 检测与脱敏](#2-检测与脱敏) · [3. 定级与分析](#3-定级与分析) · [4. 审计与可视化](#4-审计与可视化) · [5. 配置与扩展](#5-配置与扩展) · [典型业务流程](#典型业务流程) · [菜单可用性说明](#菜单可用性说明)</small></small></small></small>

##### 1. 数据与概览

| <small><small><small><small>菜单</small></small></small></small> | <small><small><small><small>路由</small></small></small></small> | <small><small><small><small>功能说明</small></small></small></small> |
| --- | --- | --- |
| <small><small><small><small>概览首页</small></small></small></small> | <small><small><small><small>`/dashboard`</small></small></small></small> | <small><small><small><small>检测与脱敏任务数据总览：总任务数、已完成/进行中/失败任务、累计处理文件、文件成功率等统计卡片；近 7 天任务趋势图、任务状态分布环形图、敏感实体类型分布、检测模式分布；支持全部/近 7 天/近 30 天时间筛选、刷新、新建检测任务、查看失败任务及最近任务列表</small></small></small></small> |
| <small><small><small><small>文档管理</small></small></small></small> | <small><small><small><small>`/file‍Manager`</small></small></small></small> | <small><small><small><small>知识库文档的目录化管理：左侧文件夹树（新建/重命名/删除、系统内置目录保护）与存储配额条；支持上传文件、文件夹、文件夹树（同名冲突可选覆盖/跳过/保留两份，支持断点续传与上传队列）、上传历史；文件列表支持搜索、排序、分页、预览、下载、重命名与批量删除</small></small></small></small> |
| <small><small><small><small>文档速检</small></small></small></small> | <small><small><small><small>`/documents`</small></small></small></small> | <small><small><small><small>面向知识库文档的快速检测入口：文档列表展示索引状态与敏感检测状态，支持搜索、筛选、排序、分页与自动轮询；支持添加文档、管理元数据，并可进入文档详情查看分段与检测结果</small></small></small></small> |

##### 2. 检测与脱敏

| <small><small><small><small>菜单</small></small></small></small> | <small><small><small><small>路由</small></small></small></small> | <small><small><small><small>功能说明</small></small></small></small> |
| --- | --- | --- |
| <small><small><small><small>上传检测</small></small></small></small> | <small><small><small><small>`/sensitive‍Detection`</small></small></small></small> | <small><small><small><small>浏览本地目录并选择单个或多个文件创建批量检测任务；支持 RaNER+正则、MemPrivacy-4B、MemPrivacy-1.7B 三种检测模式；提供敏感实体摘要与类型分布、任务侧边栏（开始/停止、文件进度、阶段进度）与结果统计；任务建立后文件清单不可再增删</small></small></small></small> |
| <small><small><small><small>敏感检测</small></small></small></small> | <small><small><small><small>`/offline‍Detection`</small></small></small></small> | <small><small><small><small>对本地文件批量检测，不做结构化解析和上传，仅在服务端保留检测后的敏感信息；复用文档管理目录树（只读）；文件清单展示检测状态、检测次数、开始/结束时间与历史进度，支持文件名预览、搜索排序、创建与运行检测任务</small></small></small></small> |
| <small><small><small><small>文档脱敏</small></small></small></small> | <small><small><small><small>`/doc‍Masking`</small></small></small></small> | <small><small><small><small>对本地文件批量脱敏：文字替换为 `*****`，内嵌图片按遮盖方式烧录，在原文件旁生成 `_脱敏_时间` 副本且不修改原文件；支持多版本管理与删除副本；提供原文/脱敏预览对比（docx、xlsx、pdf、txt、html、图片、音频、视频）、联动滚动、敏感类型侧边栏定位；支持任务创建、开始/停止、进度与阶段展示</small></small></small></small> |
| <small><small><small><small>任务管理</small></small></small></small> | <small><small><small><small>`/detection‍Tasks`</small></small></small></small> | <small><small><small><small>统一管理四类任务（文档速检、文档上传检测批量、文档敏感信息检测批次、文档敏感信息脱敏批次）；支持按任务分类、名称、日期筛选，块/行两种视图，分页与自动轮询；支持任务运行、停止、删除与批量删除；任务详情包含文件进度、音频/视频多阶段进度条、历史进度、Prompt 查看以及 Tokens、生成速率等指标</small></small></small></small> |

##### 3. 定级与分析

###### 3.1 库文件级别分析

<small><small><small><small>路由：`/datasets/{id}/fileGrading`</small></small></small></small>

<small><small><small><small>基于本地脱敏检测结果的多维度定级分析，采用 GB/T 42460-2023 可识别性口径，用于掌握检测库内文件的整体风险分布、定级构成与变化趋势。</small></small></small></small>

| <small><small><small><small>功能项</small></small></small></small> | <small><small><small><small>说明</small></small></small></small> |
| --- | --- |
| <small><small><small><small>统计指标卡片</small></small></small></small> | <small><small><small><small>展示已定级文件数、1 级高风险文件数、敏感信息总数、1 级文件占比、平均每文件敏感项</small></small></small></small> |
| <small><small><small><small>定级分布环形图</small></small></small></small> | <small><small><small><small>按 1–4 级展示文件数量与占比，1 级红色、2 级橙色、3 级绿色、4 级灰色</small></small></small></small> |
| <small><small><small><small>敏感类型分布条形图</small></small></small></small> | <small><small><small><small>按敏感实体类型展示命中数量，无数据时显示空态提示</small></small></small></small> |
| <small><small><small><small>各文件类型定级分布</small></small></small></small> | <small><small><small><small>以堆叠柱状图按扩展名统计各等级文件构成</small></small></small></small> |
| <small><small><small><small>近 14 天定级趋势</small></small></small></small> | <small><small><small><small>以折线图按天展示各等级定级文件数量变化</small></small></small></small> |
| <small><small><small><small>定级判定规则表</small></small></small></small> | <small><small><small><small>列出 1–4 级判定条件及对应文件数，鼠标悬停等级徽标可查看规则说明</small></small></small></small> |
| <small><small><small><small>风险覆盖概览</small></small></small></small> | <small><small><small><small>将 1 级归为高风险、2 级归为中风险、3/4 级归为低风险，用进度条展示各类文件占比</small></small></small></small> |
| <small><small><small><small>高风险文件列表</small></small></small></small> | <small><small><small><small>展示文件名、扩展名、定级徽标、主要敏感类型及命中次数、敏感信息总数，支持按扩展名标签筛选；点击文件名跳转到对应预览页</small></small></small></small> |
| <small><small><small><small>文件明细表</small></small></small></small> | <small><small><small><small>展示文件名、定级、敏感项数量、主要类型、检测时间；支持按等级筛选（全部 / 1–4 级标签）、分页以及每页条数切换（10/20/50）；点击文件名可打开文件预览</small></small></small></small> |
| <small><small><small><small>空态提示</small></small></small></small> | <small><small><small><small>尚无定级文件时提示先运行本地检测任务</small></small></small></small> |

###### 3.2 文件定级

<small><small><small><small>路由：`/datasets/{id}/fileGradingFiles`</small></small></small></small>

<small><small><small><small>对检测库内文件执行 GB/T 42460-2023 定级，查看单个文件的定级身份证与定级过程报告。</small></small></small></small>

| <small><small><small><small>功能项</small></small></small></small> | <small><small><small><small>说明</small></small></small></small> |
| --- | --- |
| <small><small><small><small>顶部操作区</small></small></small></small> | <small><small><small><small>提供「一键全库定级」「文件定级」「详细报告」「重新检测」按钮及右侧栏开关；当前「一键全库定级」「重新检测」为置灰状态并给出提示，「文件定级」对当前选中记录执行定级</small></small></small></small> |
| <small><small><small><small>三栏布局</small></small></small></small> | <small><small><small><small>左侧为只读文档库目录树（切换目录时清空选择并回到第一页）；中间上方为文件队列、下方为定级身份证，支持拖动调整上下高度；右侧为可折叠侧栏</small></small></small></small> |
| <small><small><small><small>文件队列筛选与批量操作</small></small></small></small> | <small><small><small><small>支持按文件名搜索、按等级筛选（全部等级 / 1–4 级）、全选与逐行多选；勾选后出现「开始定级 (N)」批量按钮，可对选中文件统一执行定级</small></small></small></small> |
| <small><small><small><small>文件队列表格</small></small></small></small> | <small><small><small><small>展示复选框、文件名（带文件类型图标）、等级、敏感信息数、数据来源（检测为蓝色标识、脱敏为绿色标识）、定级时间；支持分页与每页条数切换（10/20/50）</small></small></small></small> |
| <small><small><small><small>定级身份证</small></small></small></small> | <small><small><small><small>展示等级印章、文件名、报告编号、敏感信息总数、Top 5 敏感类型（类型名称、数量与占比条）、检测时间与定级时间；未定级文件显示未定级提示</small></small></small></small> |
| <small><small><small><small>定级过程报告</small></small></small></small> | <small><small><small><small>点击「详细报告」跳转应用内 GB/T 42460-2023 定级过程报告页（iframe 内嵌展示，支持新窗口打开）；身份证右上角外链按钮可直接在新标签页打开报告</small></small></small></small> |

###### 3.3 模型比对分析

<small><small><small><small>路由：`/datasets/{id}/modelComparison`</small></small></small></small>

<small><small><small><small>对同一份源文件的多次检测（脱敏）结果进行横向评测，比较不同模型或不同检测轮次的识别差异。</small></small></small></small>

| <small><small><small><small>功能项</small></small></small></small> | <small><small><small><small>说明</small></small></small></small> |
| --- | --- |
| <small><small><small><small>文件选择器</small></small></small></small> | <small><small><small><small>左侧按目录浏览并搜索待评测文件；仅检测次数不少于 2 次的文件可进行比对，无可比对文件或未选择文件时给出对应提示</small></small></small></small> |
| <small><small><small><small>参与计算的模型筛选</small></small></small></small> | <small><small><small><small>勾选参与比对的检测记录（同一模型多次运行也各占一列），支持全选、清空、确定；勾选结果按「检测库 + 源文件路径」记忆到本地，切换文件时自动还原</small></small></small></small> |
| <small><small><small><small>基准模型</small></small></small></small> | <small><small><small><small>可将任意一次检测设为基准，默认以最新一次检测为基准；被排除的基准会自动回落到已选中的最新一次</small></small></small></small> |
| <small><small><small><small>总览 Tab</small></small></small></small> | <small><small><small><small>展示检测次数、检出实体总数、加载失败模型数；提供共识分布（每个实体被多少次检测检出）以及模型记分卡（实体数、覆盖率、与基准一致、边界差异、类型冲突、漏检、独有、稳定性、模型命中率等指标）</small></small></small></small> |
| <small><small><small><small>类型对比 Tab</small></small></small></small> | <small><small><small><small>按敏感类型矩阵对比各次检测的识别量，红色表示该次检测漏检，并展示共识列</small></small></small></small> |
| <small><small><small><small>实体明细 Tab</small></small></small></small> | <small><small><small><small>按实体簇列出敏感实体名称、各次检测的命中状态（完全一致、部分命中、边界差异、类型冲突、仅一次检出等）、位置信息（页码、段落、字符区间、语音段、表格行列）、置信度与来源等，支持搜索实体文本</small></small></small></small> |
| <small><small><small><small>空态与提示</small></small></small></small> | <small><small><small><small>仅有 1 次检测结果时提示无法比对差异；仅含图片实体时提示暂不支持偏移级比对；检测结果加载失败时提示失败模型数量</small></small></small></small> |

##### 4. 审计与可视化

| <small><small><small><small>菜单</small></small></small></small> | <small><small><small><small>路由</small></small></small></small> | <small><small><small><small>功能说明</small></small></small></small> |
| --- | --- | --- |
| <small><small><small><small>数据审计</small></small></small></small> | <small><small><small><small>`/dataAudit`</small></small></small></small> | <small><small><small><small>记录知识库内文件删除操作，用于安全审计与追溯：展示文件名、操作用户、删除菜单、删除方法、结果（成功/部分成功/已拒绝/失败）、删除时间；支持关键词搜索、结果筛选、排序与分页；详情抽屉展示文件信息、操作信息（IP、User-Agent、请求 ID）、删除结果、涉及表与删除行数及关联残留数据</small></small></small></small> |
| <small><small><small><small>关系视图</small></small></small></small> | <small><small><small><small>`/data‍Relation‍Viewer`</small></small></small></small> | <small><small><small><small>可视化本地文件从上传、分块、向量化到敏感信息检测涉及的核心表关系：左侧关系树（任务文件、文档、分块、子分块、原始上传、元数据绑定）；提供关系总览、链路详情、配置&元数据、分块+敏感明细四个 Tab；包含 ER 示意图、字段明细（主键/外键/JSON 标记、复制 JSON、外键跳转）、关联表交叉引用、分块内容与三种模式的敏感实体明细及原文件下载</small></small></small></small> |
| <small><small><small><small>召回测试</small></small></small></small> | <small><small><small><small>`/hit‍Testing`</small></small></small></small> | <small><small><small><small>基于查询文本测试知识召回效果：输入源文本，查看召回段落与子段落、最近查询记录、召回设置修改、向量图表，并支持外部知识库测试</small></small></small></small> |

##### 5. 配置与扩展

| <small><small><small><small>菜单</small></small></small></small> | <small><small><small><small>路由</small></small></small></small> | <small><small><small><small>功能说明</small></small></small></small> |
| --- | --- | --- |
| <small><small><small><small>设置</small></small></small></small> | <small><small><small><small>`/settings`</small></small></small></small> | <small><small><small><small>包含 10 个设置页签：基础参数、模型敏感信息范围、文本检测模型设置、图像检测模型设置、xlsx 分段、Word/PDF 分段、人脸检测、音频检测、视频检测、存储管理参数</small></small></small></small> |
| <small><small><small><small>流水线</small></small></small></small> | <small><small><small><small>`/pipeline`</small></small></small></small> | <small><small><small><small>检测库的 RAG 流水线编排（沿用 Dify Pipeline 能力）</small></small></small></small> |

##### 典型业务流程

| <small><small><small><small>步骤</small></small></small></small> | <small><small><small><small>说明</small></small></small></small> |
| --- | --- |
| <small><small><small><small>1</small></small></small></small> | <small><small><small><small>创建敏感信息检测库，在「文档管理」中建立目录并上传待检测文档</small></small></small></small> |
| <small><small><small><small>2</small></small></small></small> | <small><small><small><small>通过「文档速检」对知识库文档进行单篇快速检测，或在「文档上传检测（批量任务）」「文档敏感信息检测（批次）」中创建批量检测任务</small></small></small></small> |
| <small><small><small><small>3</small></small></small></small> | <small><small><small><small>在「检测任务管理」中跟踪任务进度与结果，失败文件可重试或排查</small></small></small></small> |
| <small><small><small><small>4</small></small></small></small> | <small><small><small><small>对需要交付或共享的文件，在「文档敏感信息脱敏（批次）」中生成脱敏副本并预览对比</small></small></small></small> |
| <small><small><small><small>5</small></small></small></small> | <small><small><small><small>通过「库文件级别分析」「文件定级」「模型比对分析」评估敏感信息分布与模型效果，借助「数据审计」「数据关系视图」完成追溯与数据链路核查</small></small></small></small> |

##### 菜单可用性说明

| <small><small><small><small>场景</small></small></small></small> | <small><small><small><small>说明</small></small></small></small> |
| --- | --- |
| <small><small><small><small>外部知识库</small></small></small></small> | <small><small><small><small>外部知识库（`provider = external`）不显示「文档管理」「文档速检」「流水线」</small></small></small></small> |
| <small><small><small><small>流水线未发布</small></small></small></small> | <small><small><small><small>流水线模式下未发布时，依赖文档处理的菜单（文档管理、文档速检、敏感检测、离线检测、脱敏、召回测试等）将置灰禁用</small></small></small></small> |
| <small><small><small><small>角色权限</small></small></small></small> | <small><small><small><small>「文档上传检测（批量任务）」仅在角色具备 `local_doc_detection` 菜单权限时显示</small></small></small></small> |
| <small><small><small><small>检测库类型与侧边栏</small></small></small></small> | <small><small><small><small>普通检测库不显示「流水线」菜单；侧边栏支持折叠/展开（快捷键 Ctrl+B）</small></small></small></small> |
