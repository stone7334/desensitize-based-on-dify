********************   一、每次服务启动前  ***********************************************************************

1.注意事项
指定python环境目录：
conda activate dify312
使用 uv 管理依赖。 通过运行以下命令使用 uv 安装所需依赖：
uv sync --dev
2.启动api服务，进入api目录后执行 ：
cd api
conda activate dify312
uv run flask run --host 0.0.0.0 --port=5001 --debug
3.启动worker服务，如果要从队列中消费异步任务，例如数据集文件导入和数据集文档更新进入api目录后执行 ：
cd api
conda activate dify312
uv run celery -A app.celery worker -P solo --without-gossip --without-mingle --loglevel INFO -Q dataset,dataset_summary,priority_dataset,priority_pipeline,pipeline,mail,ops_trace,app_deletion,plugin,workflow_storage,conversation,workflow,schedule_poller,schedule_executor,triggered_workflow_dispatcher,trigger_refresh_executor,retention,workflow_based_app_execution
4.启动启动 Beat 服务，如需调试 celery 定时任务或运行定时触发器节点：
uv run celery -A app.celery beat
5.启动前端，区分生产和开发环境：
    cd dify
    cd web
    conda activate dify312
    pnpm dev   # 启动测试环境（开发模式）
----
pnpm build
pnpm start # 启动正式环境（生产模式）



********************************   二、启动密码   *****************************************************
dify管理员用户密码：jibing@cloudstorm.com.cn,jibing,1234qwer



********************************   三、安装部署问题   ******************************************************
部署参考url：
https://www.cnblogs.com/april-code/p/19140222
https://docs.dify.ai/zh/self-host/advanced-deployments/local-source-code#%E5%90%AF%E5%8A%A8-beat-%E6%9C%8D%E5%8A%A1
https://www.jianshu.com/p/9374ea08ef36

整个项目初始化前：将magic1.dll（去下载）拷贝到目录，D:\DEV\dify\api\.venv\Scripts\*magic1*.dll，否则启动服务报mimetype错误

刷新数据库：
cd api
uv run flask db upgrade

-----------------------------  运行问题  ------------------------------
启动dev报数据库错误，现在来删除 Turbopack 的持久化缓存以解决问题：
手动运行 dify\web\.next，删除这个目录




------------------------------------------------------------------------------
## 本次改动总结
### 后端 datasets_segments.py
- 新增 import time （文件顶部）
- get 方法开头 加了 t_start = time.time() + print(f"⏱️ API总耗时...")
- 主查询后 加了 print(f"⏱️ 主查询(segments)耗时...")
- Summary查询后 加了 print(f"⏱️ Summary查询耗时...")
- marshal循环后 加了 print(f"⏱️ Marshal序列化耗时...")
- 新增 _fast_marshal_segment_list() 函数，替代列表接口的 marshal() 调用
### 前端 use-segment-list-data.ts
- 新增 两个 useEffect 监控 isLoadingSegmentList 变化，打印前端计时日志（ 🔄 segmentList 开始加载 / ⏱️ segmentList 总耗时 ）
### 注释掉的部分
- index.tsx 第110行附近：注释掉了 useMemo(() => { setSegmentsForSelection(...) }, ...) 那段同步逻辑（之前怀疑是性能问题来源）
- segment-list.tsx ：之前加的虚拟滚动已回退，恢复为简单的 items.map() 渲染
待清理 ：前端和后端的所有 console.time / print 调试日志还没删，待确认没问题后可一起清理。



分段设置二的块预览涉及的后端代码，现在是沿用分段设置一的块预览的后端代码， 现在不要沿用了，将分段设置一的后端代码复制一遍，专门为分段设置二的块预览使用。 将两个块预览的后台功能完全分隔开，为将来修改代码互不影响打下基础。请先说说你的修改计划。

dify安装详细步骤：https://www.cnblogs.com/april-code/p/19140222