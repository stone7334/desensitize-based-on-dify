-- 将已有系统目录「敏感文档库」改名为「01 敏感文档（用户库）」
-- 执行方式：psql 或数据库客户端直接执行（不走 alembic）。
-- 范围：仅根目录（parent_id IS NULL）且 kind='system' 的旧系统目录行。
-- 说明：
--   1. 「02 速检文档（系统库）」「03 脱敏后文档（系统库）」由后端在用户
--      首次打开文档管理目录树时自动创建（kind='system_quick'/'system_masked'），
--      无需 SQL 处理。
--   2. 若某用户根目录下已存在同名文件夹「01 敏感文档（用户库）」（应用层
--      仅做同级重名校验，历史数据可能出现），本语句执行后会出现同名目录，
--      需人工合并/改名；可先用末尾的检查语句确认。

UPDATE user_upload_folders
SET name = '01 敏感文档（用户库）',
    updated_at = CURRENT_TIMESTAMP
WHERE kind = 'system'
  AND parent_id IS NULL
  AND name = '敏感文档库';

-- 执行后自检：应返回 0 行（不存在遗留旧名，也不存在同名冲突）
SELECT id, tenant_id, dataset_id, owner_id, name
FROM user_upload_folders
WHERE parent_id IS NULL
  AND name IN ('敏感文档库', '01 敏感文档（用户库）')
GROUP BY id, tenant_id, dataset_id, owner_id, name
HAVING COUNT(*) > 1
    OR BOOL_OR(name = '敏感文档库');
