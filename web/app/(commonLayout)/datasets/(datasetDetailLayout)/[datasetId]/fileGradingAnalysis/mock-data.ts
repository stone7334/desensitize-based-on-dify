/**
 * Static mock dataset for the 文件定级分析 (File Grading Analysis) demo page.
 *
 * This module is intentionally self-contained: it performs NO network or
 * backend access. All numbers/rows are hand-crafted to exercise every
 * module of the page (KPI cards, 4 charts, top-risk cards, rule table,
 * paginated file list) so the page renders fully without a server.
 */
import type { FileGrade } from '@/service/knowledge/file-grading'

export type AnalysisTypeItem = {
  entity_type: string
  count: number
}

export type AnalysisTopRiskFile = {
  id: string
  file_name: string
  file_path: string
  ext: string
  grade: FileGrade
  entity_count: number
  pl4_count: number
  pl3_count: number
  pl2_count: number
  top_types: AnalysisTypeItem[]
}

export type AnalysisFile = {
  id: string
  file_name: string
  file_path: string
  ext: string
  file_size: number
  grade: FileGrade
  entity_count: number
  pl4_count: number
  pl3_count: number
  pl2_count: number
  top_types: AnalysisTypeItem[]
  detected_at: string
}

export type ExtGradeRow = {
  'ext': string
  'PL4': number
  'PL3-3': number
  'PL3-2': number
  'PL3-1': number
  'PL2': number
}

export type TrendRow = {
  date: string
  PL4: number
  PL3: number
  PL2: number
}

// ---- Dataset-wide summary -------------------------------------------------

export const MOCK_SUMMARY = {
  total_files: 1286,
  total_entities: 8942,
  high_risk_ratio: 73.7,
  avg_entities_per_file: 6.95,
  grade_counts: {
    'PL4': 42,
    'PL3-3': 156,
    'PL3-2': 348,
    'PL3-1': 402,
    'PL2': 338,
    'PL1': 0,
  } as Record<FileGrade, number>,
  entity_type_distribution: [
    { entity_type: '手机号', count: 1842 },
    { entity_type: '身份证号', count: 1236 },
    { entity_type: '姓名', count: 1105 },
    { entity_type: '邮箱', count: 986 },
    { entity_type: '银行卡号', count: 742 },
    { entity_type: '家庭住址', count: 615 },
    { entity_type: '医疗健康', count: 508 },
    { entity_type: '密码', count: 421 },
    { entity_type: 'API密钥', count: 356 },
    { entity_type: '数据库连接串', count: 208 },
  ] as AnalysisTypeItem[],
}

// ---- Top-risk files (shown as filterable cards) ---------------------------

export const MOCK_TOP_RISK_FILES: AnalysisTopRiskFile[] = [
  {
    id: 'tr-1',
    file_name: '客户信息汇总表_2026Q1.xlsx',
    file_path: 'finance/客户信息汇总表_2026Q1.xlsx',
    ext: 'xlsx',
    grade: 'PL4',
    entity_count: 68,
    pl4_count: 12,
    pl3_count: 34,
    pl2_count: 22,
    top_types: [
      { entity_type: '身份证号', count: 21 },
      { entity_type: '银行卡号', count: 14 },
      { entity_type: '数据库连接串', count: 8 },
      { entity_type: '密码', count: 4 },
      { entity_type: '手机号', count: 3 },
    ],
  },
  {
    id: 'tr-2',
    file_name: '系统运维账号清单.xlsx',
    file_path: 'ops/系统运维账号清单.xlsx',
    ext: 'xlsx',
    grade: 'PL4',
    entity_count: 41,
    pl4_count: 24,
    pl3_count: 9,
    pl2_count: 8,
    top_types: [
      { entity_type: '密码', count: 15 },
      { entity_type: 'API密钥', count: 9 },
      { entity_type: '数据库连接串', count: 6 },
      { entity_type: '工号', count: 5 },
      { entity_type: '邮箱', count: 3 },
    ],
  },
  {
    id: 'tr-3',
    file_name: '个人敏感信息报告_1段.docx',
    file_path: 'hr/个人敏感信息报告_1段.docx',
    ext: 'docx',
    grade: 'PL3-3',
    entity_count: 55,
    pl4_count: 0,
    pl3_count: 42,
    pl2_count: 13,
    top_types: [
      { entity_type: '身份证号', count: 18 },
      { entity_type: '手机号', count: 15 },
      { entity_type: '家庭住址', count: 9 },
      { entity_type: '医疗健康', count: 6 },
      { entity_type: '姓名', count: 4 },
    ],
  },
  {
    id: 'tr-4',
    file_name: '员工花名册_2026.xlsx',
    file_path: 'hr/员工花名册_2026.xlsx',
    ext: 'xlsx',
    grade: 'PL3-3',
    entity_count: 47,
    pl4_count: 0,
    pl3_count: 31,
    pl2_count: 16,
    top_types: [
      { entity_type: '身份证号', count: 16 },
      { entity_type: '手机号', count: 12 },
      { entity_type: '银行卡号', count: 7 },
      { entity_type: '姓名', count: 6 },
      { entity_type: '邮箱', count: 3 },
    ],
  },
  {
    id: 'tr-5',
    file_name: '体检报告批次A.pdf',
    file_path: 'hr/体检报告批次A.pdf',
    ext: 'pdf',
    grade: 'PL3-3',
    entity_count: 39,
    pl4_count: 0,
    pl3_count: 28,
    pl2_count: 11,
    top_types: [
      { entity_type: '医疗健康', count: 17 },
      { entity_type: '身份证号', count: 9 },
      { entity_type: '姓名', count: 6 },
      { entity_type: '手机号', count: 4 },
      { entity_type: '家庭住址', count: 2 },
    ],
  },
  {
    id: 'tr-6',
    file_name: 'xx银行文件1.docx',
    file_path: 'finance/xx银行文件1.docx',
    ext: 'docx',
    grade: 'PL3-2',
    entity_count: 14,
    pl4_count: 0,
    pl3_count: 9,
    pl2_count: 5,
    top_types: [
      { entity_type: '银行卡号', count: 5 },
      { entity_type: '手机号', count: 4 },
      { entity_type: '姓名', count: 3 },
      { entity_type: '邮箱', count: 2 },
    ],
  },
  {
    id: 'tr-7',
    file_name: '客户沟通记录_0312.docx',
    file_path: 'sales/客户沟通记录_0312.docx',
    ext: 'docx',
    grade: 'PL3-2',
    entity_count: 12,
    pl4_count: 0,
    pl3_count: 6,
    pl2_count: 6,
    top_types: [
      { entity_type: '手机号', count: 4 },
      { entity_type: '邮箱', count: 3 },
      { entity_type: '家庭住址', count: 2 },
      { entity_type: '姓名', count: 2 },
    ],
  },
  {
    id: 'tr-8',
    file_name: '会议纪要_0214.docx',
    file_path: 'admin/会议纪要_0214.docx',
    ext: 'docx',
    grade: 'PL3-1',
    entity_count: 4,
    pl4_count: 0,
    pl3_count: 2,
    pl2_count: 2,
    top_types: [
      { entity_type: '姓名', count: 2 },
      { entity_type: '手机号', count: 1 },
      { entity_type: '邮箱', count: 1 },
    ],
  },
]

// ---- Grade distribution by file extension (stacked bar) -------------------

export const MOCK_EXT_GRADE: ExtGradeRow[] = [
  { 'ext': 'xlsx', 'PL4': 18, 'PL3-3': 46, 'PL3-2': 88, 'PL3-1': 96, 'PL2': 71 },
  { 'ext': 'docx', 'PL4': 14, 'PL3-3': 52, 'PL3-2': 94, 'PL3-1': 112, 'PL2': 96 },
  { 'ext': 'pdf', 'PL4': 6, 'PL3-3': 31, 'PL3-2': 66, 'PL3-1': 78, 'PL2': 63 },
  { 'ext': 'csv', 'PL4': 2, 'PL3-3': 12, 'PL3-2': 44, 'PL3-1': 52, 'PL2': 41 },
  { 'ext': 'txt', 'PL4': 1, 'PL3-3': 9, 'PL3-2': 32, 'PL3-1': 38, 'PL2': 39 },
  { 'ext': 'pptx', 'PL4': 1, 'PL3-3': 4, 'PL3-2': 16, 'PL3-1': 18, 'PL2': 22 },
  { 'ext': 'json', 'PL4': 0, 'PL3-3': 2, 'PL3-2': 8, 'PL3-1': 8, 'PL2': 6 },
]

// ---- 14-day grading trend (line chart) ------------------------------------

export const MOCK_TREND: TrendRow[] = [
  { date: '10-01', PL4: 2, PL3: 34, PL2: 26 },
  { date: '10-02', PL4: 1, PL3: 28, PL2: 22 },
  { date: '10-03', PL4: 3, PL3: 41, PL2: 30 },
  { date: '10-04', PL4: 4, PL3: 46, PL2: 35 },
  { date: '10-05', PL4: 2, PL3: 22, PL2: 18 },
  { date: '10-06', PL4: 0, PL3: 14, PL2: 12 },
  { date: '10-07', PL4: 5, PL3: 52, PL2: 38 },
  { date: '10-08', PL4: 6, PL3: 61, PL2: 44 },
  { date: '10-09', PL4: 3, PL3: 38, PL2: 29 },
  { date: '10-10', PL4: 4, PL3: 44, PL2: 33 },
  { date: '10-11', PL4: 2, PL3: 31, PL2: 25 },
  { date: '10-12', PL4: 5, PL3: 57, PL2: 41 },
  { date: '10-13', PL4: 3, PL3: 40, PL2: 28 },
  { date: '10-14', PL4: 2, PL3: 35, PL2: 24 },
]

// ---- Detailed graded file list (local search/filter/pagination) -----------

export const MOCK_FILES: AnalysisFile[] = [
  { id: 'f-01', file_name: '个人敏感信息报告_1段.docx', file_path: 'hr/个人敏感信息报告_1段.docx', ext: 'docx', file_size: 284512, grade: 'PL3-3', entity_count: 55, pl4_count: 0, pl3_count: 42, pl2_count: 13, top_types: [{ entity_type: '身份证号', count: 18 }, { entity_type: '手机号', count: 15 }, { entity_type: '家庭住址', count: 9 }], detected_at: '2026-10-14T09:32:00' },
  { id: 'f-02', file_name: 'xx银行文件1.docx', file_path: 'finance/xx银行文件1.docx', ext: 'docx', file_size: 176320, grade: 'PL3-2', entity_count: 14, pl4_count: 0, pl3_count: 9, pl2_count: 5, top_types: [{ entity_type: '银行卡号', count: 5 }, { entity_type: '手机号', count: 4 }, { entity_type: '姓名', count: 3 }], detected_at: '2026-10-14T09:30:00' },
  { id: 'f-03', file_name: 'xx银行文件2.docx', file_path: 'finance/xx银行文件2.docx', ext: 'docx', file_size: 168004, grade: 'PL3-2', entity_count: 11, pl4_count: 0, pl3_count: 6, pl2_count: 5, top_types: [{ entity_type: '银行卡号', count: 4 }, { entity_type: '手机号', count: 3 }, { entity_type: '姓名', count: 2 }], detected_at: '2026-10-14T09:30:00' },
  { id: 'f-04', file_name: '个人敏感信息报告_1节文本.doc', file_path: 'hr/个人敏感信息报告_1节文本.doc', ext: 'doc', file_size: 92160, grade: 'PL3-1', entity_count: 4, pl4_count: 0, pl3_count: 2, pl2_count: 2, top_types: [{ entity_type: '姓名', count: 2 }, { entity_type: '邮箱', count: 1 }], detected_at: '2026-10-14T09:28:00' },
  { id: 'f-05', file_name: '客户信息汇总表_2026Q1.xlsx', file_path: 'finance/客户信息汇总表_2026Q1.xlsx', ext: 'xlsx', file_size: 512640, grade: 'PL4', entity_count: 68, pl4_count: 12, pl3_count: 34, pl2_count: 22, top_types: [{ entity_type: '身份证号', count: 21 }, { entity_type: '银行卡号', count: 14 }, { entity_type: '数据库连接串', count: 8 }], detected_at: '2026-10-14T09:26:00' },
  { id: 'f-06', file_name: '系统运维账号清单.xlsx', file_path: 'ops/系统运维账号清单.xlsx', ext: 'xlsx', file_size: 96240, grade: 'PL4', entity_count: 41, pl4_count: 24, pl3_count: 9, pl2_count: 8, top_types: [{ entity_type: '密码', count: 15 }, { entity_type: 'API密钥', count: 9 }, { entity_type: '数据库连接串', count: 6 }], detected_at: '2026-10-14T09:24:00' },
  { id: 'f-07', file_name: '员工花名册_2026.xlsx', file_path: 'hr/员工花名册_2026.xlsx', ext: 'xlsx', file_size: 342016, grade: 'PL3-3', entity_count: 47, pl4_count: 0, pl3_count: 31, pl2_count: 16, top_types: [{ entity_type: '身份证号', count: 16 }, { entity_type: '手机号', count: 12 }, { entity_type: '银行卡号', count: 7 }], detected_at: '2026-10-14T09:22:00' },
  { id: 'f-08', file_name: '体检报告批次A.pdf', file_path: 'hr/体检报告批次A.pdf', ext: 'pdf', file_size: 1887436, grade: 'PL3-3', entity_count: 39, pl4_count: 0, pl3_count: 28, pl2_count: 11, top_types: [{ entity_type: '医疗健康', count: 17 }, { entity_type: '身份证号', count: 9 }, { entity_type: '姓名', count: 6 }], detected_at: '2026-10-14T09:20:00' },
  { id: 'f-09', file_name: '客户沟通记录_0312.docx', file_path: 'sales/客户沟通记录_0312.docx', ext: 'docx', file_size: 84224, grade: 'PL3-2', entity_count: 12, pl4_count: 0, pl3_count: 6, pl2_count: 6, top_types: [{ entity_type: '手机号', count: 4 }, { entity_type: '邮箱', count: 3 }, { entity_type: '姓名', count: 2 }], detected_at: '2026-10-14T09:18:00' },
  { id: 'f-10', file_name: '会议纪要_0214.docx', file_path: 'admin/会议纪要_0214.docx', ext: 'docx', file_size: 45280, grade: 'PL3-1', entity_count: 4, pl4_count: 0, pl3_count: 2, pl2_count: 2, top_types: [{ entity_type: '姓名', count: 2 }, { entity_type: '手机号', count: 1 }], detected_at: '2026-10-13T18:40:00' },
  { id: 'f-11', file_name: '产品说明手册_v3.docx', file_path: 'product/产品说明手册_v3.docx', ext: 'docx', file_size: 623104, grade: 'PL2', entity_count: 6, pl4_count: 0, pl3_count: 0, pl2_count: 6, top_types: [{ entity_type: '姓名', count: 3 }, { entity_type: '邮箱', count: 2 }, { entity_type: '工号', count: 1 }], detected_at: '2026-10-13T18:36:00' },
  { id: 'f-12', file_name: '市场调研数据.csv', file_path: 'marketing/市场调研数据.csv', ext: 'csv', file_size: 220480, grade: 'PL3-2', entity_count: 18, pl4_count: 0, pl3_count: 11, pl2_count: 7, top_types: [{ entity_type: '手机号', count: 7 }, { entity_type: '邮箱', count: 5 }, { entity_type: '姓名', count: 4 }], detected_at: '2026-10-13T18:30:00' },
  { id: 'f-13', file_name: '供应链合同_2025.pdf', file_path: 'legal/供应链合同_2025.pdf', ext: 'pdf', file_size: 1045400, grade: 'PL3-1', entity_count: 5, pl4_count: 0, pl3_count: 2, pl2_count: 3, top_types: [{ entity_type: '姓名', count: 2 }, { entity_type: '邮箱', count: 1 }], detected_at: '2026-10-13T17:58:00' },
  { id: 'f-14', file_name: '项目投标书_终版.pptx', file_path: 'sales/项目投标书_终版.pptx', ext: 'pptx', file_size: 2457600, grade: 'PL2', entity_count: 8, pl4_count: 0, pl3_count: 0, pl2_count: 8, top_types: [{ entity_type: '姓名', count: 4 }, { entity_type: '邮箱', count: 3 }, { entity_type: '工号', count: 1 }], detected_at: '2026-10-13T17:50:00' },
  { id: 'f-15', file_name: '接口配置示例.json', file_path: 'dev/接口配置示例.json', ext: 'json', file_size: 14336, grade: 'PL4', entity_count: 27, pl4_count: 9, pl3_count: 6, pl2_count: 12, top_types: [{ entity_type: 'API密钥', count: 12 }, { entity_type: '数据库连接串', count: 6 }, { entity_type: '密码', count: 4 }], detected_at: '2026-10-13T17:42:00' },
  { id: 'f-16', file_name: '运维日志_20260930.txt', file_path: 'ops/运维日志_20260930.txt', ext: 'txt', file_size: 184320, grade: 'PL3-1', entity_count: 4, pl4_count: 0, pl3_count: 1, pl2_count: 3, top_types: [{ entity_type: '手机号', count: 2 }, { entity_type: '邮箱', count: 1 }], detected_at: '2026-10-13T17:20:00' },
  { id: 'f-17', file_name: '客户回访记录_0928.xlsx', file_path: 'sales/客户回访记录_0928.xlsx', ext: 'xlsx', file_size: 128512, grade: 'PL3-2', entity_count: 16, pl4_count: 0, pl3_count: 8, pl2_count: 8, top_types: [{ entity_type: '手机号', count: 6 }, { entity_type: '姓名', count: 5 }, { entity_type: '家庭住址', count: 3 }], detected_at: '2026-10-12T16:05:00' },
  { id: 'f-18', file_name: '财务报销明细_Q3.xlsx', file_path: 'finance/财务报销明细_Q3.xlsx', ext: 'xlsx', file_size: 786432, grade: 'PL3-3', entity_count: 33, pl4_count: 0, pl3_count: 22, pl2_count: 11, top_types: [{ entity_type: '银行卡号', count: 11 }, { entity_type: '身份证号', count: 7 }, { entity_type: '姓名', count: 6 }], detected_at: '2026-10-12T15:44:00' },
  { id: 'f-19', file_name: '内部培训材料.docx', file_path: 'admin/内部培训材料.docx', ext: 'docx', file_size: 512000, grade: 'PL2', entity_count: 5, pl4_count: 0, pl3_count: 0, pl2_count: 5, top_types: [{ entity_type: '姓名', count: 3 }, { entity_type: '邮箱', count: 2 }], detected_at: '2026-10-12T15:20:00' },
  { id: 'f-20', file_name: '法律意见书_0920.pdf', file_path: 'legal/法律意见书_0920.pdf', ext: 'pdf', file_size: 640200, grade: 'PL3-1', entity_count: 3, pl4_count: 0, pl3_count: 1, pl2_count: 2, top_types: [{ entity_type: '姓名', count: 2 }, { entity_type: '邮箱', count: 1 }], detected_at: '2026-10-11T14:10:00' },
  { id: 'f-21', file_name: '数据库备份清单.csv', file_path: 'ops/数据库备份清单.csv', ext: 'csv', file_size: 40960, grade: 'PL4', entity_count: 22, pl4_count: 7, pl3_count: 8, pl2_count: 7, top_types: [{ entity_type: '数据库连接串', count: 7 }, { entity_type: '密码', count: 5 }, { entity_type: '工号', count: 4 }], detected_at: '2026-10-11T13:52:00' },
  { id: 'f-22', file_name: '患者随访记录_批次B.pdf', file_path: 'hr/患者随访记录_批次B.pdf', ext: 'pdf', file_size: 1258291, grade: 'PL3-3', entity_count: 29, pl4_count: 0, pl3_count: 21, pl2_count: 8, top_types: [{ entity_type: '医疗健康', count: 12 }, { entity_type: '姓名', count: 6 }, { entity_type: '身份证号', count: 5 }], detected_at: '2026-10-11T11:30:00' },
  { id: 'f-23', file_name: '供应商联系人.xlsx', file_path: 'supply/供应商联系人.xlsx', ext: 'xlsx', file_size: 62400, grade: 'PL3-1', entity_count: 4, pl4_count: 0, pl3_count: 1, pl2_count: 3, top_types: [{ entity_type: '姓名', count: 2 }, { entity_type: '手机号', count: 1 }], detected_at: '2026-10-10T17:15:00' },
  { id: 'f-24', file_name: '系统操作手册_v2.pdf', file_path: 'dev/系统操作手册_v2.pdf', ext: 'pdf', file_size: 892400, grade: 'PL2', entity_count: 7, pl4_count: 0, pl3_count: 0, pl2_count: 7, top_types: [{ entity_type: '邮箱', count: 4 }, { entity_type: '工号', count: 2 }, { entity_type: '姓名', count: 1 }], detected_at: '2026-10-10T16:40:00' },
  { id: 'f-25', file_name: '投标保证金凭证.pdf', file_path: 'finance/投标保证金凭证.pdf', ext: 'pdf', file_size: 456800, grade: 'PL3-2', entity_count: 13, pl4_count: 0, pl3_count: 7, pl2_count: 6, top_types: [{ entity_type: '银行卡号', count: 5 }, { entity_type: '姓名', count: 4 }, { entity_type: '手机号', count: 3 }], detected_at: '2026-10-10T15:12:00' },
  { id: 'f-26', file_name: '安全审计报告_Q3.docx', file_path: 'ops/安全审计报告_Q3.docx', ext: 'docx', file_size: 356740, grade: 'PL3-2', entity_count: 15, pl4_count: 0, pl3_count: 8, pl2_count: 7, top_types: [{ entity_type: '密码', count: 4 }, { entity_type: 'API密钥', count: 3 }, { entity_type: '工号', count: 3 }], detected_at: '2026-10-09T18:02:00' },
  { id: 'f-27', file_name: '招聘简历汇总_H2.xlsx', file_path: 'hr/招聘简历汇总_H2.xlsx', ext: 'xlsx', file_size: 448512, grade: 'PL3-3', entity_count: 51, pl4_count: 0, pl3_count: 35, pl2_count: 16, top_types: [{ entity_type: '身份证号', count: 15 }, { entity_type: '手机号', count: 13 }, { entity_type: '邮箱', count: 9 }], detected_at: '2026-10-09T14:26:00' },
  { id: 'f-28', file_name: '网络拓扑说明.docx', file_path: 'ops/网络拓扑说明.docx', ext: 'docx', file_size: 128640, grade: 'PL2', entity_count: 4, pl4_count: 0, pl3_count: 0, pl2_count: 4, top_types: [{ entity_type: '姓名', count: 2 }, { entity_type: '邮箱', count: 2 }], detected_at: '2026-10-09T10:08:00' },
  { id: 'f-29', file_name: '开户资料扫描件.pdf', file_path: 'finance/开户资料扫描件.pdf', ext: 'pdf', file_size: 2097152, grade: 'PL3-3', entity_count: 44, pl4_count: 0, pl3_count: 30, pl2_count: 14, top_types: [{ entity_type: '身份证号', count: 14 }, { entity_type: '银行卡号', count: 9 }, { entity_type: '家庭住址', count: 6 }], detected_at: '2026-10-08T16:55:00' },
  { id: 'f-30', file_name: '服务协议模板.txt', file_path: 'legal/服务协议模板.txt', ext: 'txt', file_size: 32768, grade: 'PL2', entity_count: 3, pl4_count: 0, pl3_count: 0, pl2_count: 3, top_types: [{ entity_type: '邮箱', count: 2 }, { entity_type: '姓名', count: 1 }], detected_at: '2026-10-08T11:40:00' },
  { id: 'f-31', file_name: '密钥轮换记录.csv', file_path: 'ops/密钥轮换记录.csv', ext: 'csv', file_size: 20480, grade: 'PL4', entity_count: 19, pl4_count: 11, pl3_count: 3, pl2_count: 5, top_types: [{ entity_type: 'API密钥', count: 8 }, { entity_type: '密码', count: 5 }, { entity_type: '数据库连接串', count: 3 }], detected_at: '2026-10-07T15:30:00' },
  { id: 'f-32', file_name: '客户满意度调查.csv', file_path: 'marketing/客户满意度调查.csv', ext: 'csv', file_size: 96256, grade: 'PL3-1', entity_count: 4, pl4_count: 0, pl3_count: 2, pl2_count: 2, top_types: [{ entity_type: '手机号', count: 2 }, { entity_type: '邮箱', count: 1 }], detected_at: '2026-10-07T10:15:00' },
  { id: 'f-33', file_name: '差旅报销单_0918.xlsx', file_path: 'finance/差旅报销单_0918.xlsx', ext: 'xlsx', file_size: 57344, grade: 'PL3-2', entity_count: 10, pl4_count: 0, pl3_count: 5, pl2_count: 5, top_types: [{ entity_type: '银行卡号', count: 3 }, { entity_type: '姓名', count: 3 }, { entity_type: '手机号', count: 2 }], detected_at: '2026-10-06T17:22:00' },
  { id: 'f-34', file_name: '组织架构说明.pptx', file_path: 'admin/组织架构说明.pptx', ext: 'pptx', file_size: 1048576, grade: 'PL2', entity_count: 6, pl4_count: 0, pl3_count: 0, pl2_count: 6, top_types: [{ entity_type: '姓名', count: 4 }, { entity_type: '工号', count: 2 }], detected_at: '2026-10-06T09:48:00' },
  { id: 'f-35', file_name: '第三方接口凭证.json', file_path: 'dev/第三方接口凭证.json', ext: 'json', file_size: 8192, grade: 'PL4', entity_count: 14, pl4_count: 6, pl3_count: 2, pl2_count: 6, top_types: [{ entity_type: 'API密钥', count: 6 }, { entity_type: '密码', count: 3 }, { entity_type: '数据库连接串', count: 2 }], detected_at: '2026-10-05T14:36:00' },
  { id: 'f-36', file_name: '会议签到表_0930.xlsx', file_path: 'admin/会议签到表_0930.xlsx', ext: 'xlsx', file_size: 26624, grade: 'PL3-1', entity_count: 5, pl4_count: 0, pl3_count: 2, pl2_count: 3, top_types: [{ entity_type: '姓名', count: 3 }, { entity_type: '手机号', count: 1 }], detected_at: '2026-10-05T09:12:00' },
]
