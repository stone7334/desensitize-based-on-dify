********************   一、每次服务启动前  ***********************************************************************

1.注意事项
指定python环境目录：
conda activate dify312
使用 uv 管理依赖。 通过运行以下命令使用 uv 安装所需依赖：
uv sync --dev

2.启动api服务，进入api目录后执行 ：
cd dify
cd api
conda activate dify312
uv run flask run --host 0.0.0.0 --port=5001 --debug

3.启动worker服务，如果要从队列中消费异步任务，例如数据集文件导入和数据集文档更新进入api目录后执行 ：
cd dify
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

6.启动vllm服务，用于qwen3-4b敏感信息检测模型
cd d:\DEV\dify114\dify\api
conda activate dify312
python start_memprivacy_vllm.py

7.（非必需）启动vllm webui地址，docker里的镜像：
http://localhost:3001


********************************   二、启动密码   *****************************************************
dify管理员用户密码：admin，test1,
all password：1234qwer
wsl ubuntu password：1111


********************************   三、安装部署问题   ******************************************************
部署参考url：
https://www.cnblogs.com/april-code/p/19140222
https://docs.dify.ai/zh/self-host/advanced-deployments/local-source-code#%E5%90%AF%E5%8A%A8-beat-%E6%9C%8D%E5%8A%A1
https://www.jianshu.com/p/9374ea08ef36

整个项目初始化前：将magic1.dll（去下载）拷贝到目录，D:\DEV\dify\api\.venv\Scripts\*magic1*.dll，否则启动服务报mimetype错误

刷新数据库：
cd api
uv run flask db upgrade

启动vllm+MemPrivacy-4B-RL模型（docker desktop模式）
docker run -d --name vllm-qwen4b --gpus all --shm-size=2g -v D:/models/qwen3_MemPrivacy/MemPrivacy-4B-RL/:/root/model -p 8000:8000 vllm/vllm-openai:latest --model /root/model --host 0.0.0.0 --port 8000 --max-model-len 4096 --gpu-memory-utilization 0.75 --enforce-eager

-----------------------------  每次git提交前的全量检测的prompt  ------------------------------
核查以上问题，仅对在git未提交的新增和修改后的代码，不要核查未改动的代码。
先只列出问题，让我确认。


-----------------------------  运行问题  ------------------------------
启动dev报数据库错误，现在来删除 Turbopack 的持久化缓存以解决问题：
手动运行 dify\web\.next，删除这个目录

------------------------------  prompt组装问题  ------------------------------
三个：skeleton 文件（7 个固定段落）、数据库两张表（级别文案 + 类型表）、detect.txt（组装产物，但又能被手改）。

-----------------------------  dify安装详细步骤  ----------------------------
dify安装详细步骤：https://www.cnblogs.com/april-code/p/19140222


-----------------------------  模型 从Safetensors格式转为 gguf ----------------------------
 装好后为了让ollama调用，因为vllm调用会内存溢出（vllm要求比较高）
 python convert_hf_to_gguf.py "D:\models\qwen3_MemPrivacy\MemPrivacy-4B-RL" --outtype f16 --outfile MemPrivacy-4B-RL.gguf


------------------------ 缓存清理  ----------------------
1. 先停掉前端 dev 服务器（必须）
cd D:\DEV\dify114\dify\web
Remove-Item -Recurse -Force .next\dev\cache
Remove-Item -Recurse -Force .next\cache
Remove-Item -Recurse -Force node_modules\.cache

----------   敏感信息检索功能  ----------------------
知识库上传文件的时候可以去掉邮件地址和url，实际代表已经可以检索敏感信息，有这个功能了


-------------------  数据表中的正则表达式 sensitive_regex_rules  ---------------------------------
身份证号：(?<![0-9])[1-9]\d{5}(18|19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9])
手机号码：(?<![0-9])1[3-9]\d{9}(?![0-9])
邮箱：(?<![a-zA-Z0-9_.\-])[a-zA-Z0-9_\-]+@[a-zA-Z0-9_\-]+(\.[a-zA-Z0-9_\-]+)+(?![a-zA-Z0-9_.\-])
IP地址：(?<![0-9.])(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?![0-9.])
银行卡号：(?<![0-9])\d{16,19}(?![0-9])



------------------git 项目备份命令-----------------
git clone --mirror "D:\DEV\dify114\dify" "D:\DEV_HIS\dify114_bak\20261030"

------------------git 追加文件到上一次的提交中-----------------
git commit --amend --no-edit


------------------ 提交到 github -----------------
$env:HTTP_PROXY="http://127.0.0.1:10809"
 $env:HTTPS_PROXY="http://127.0.0.1:10809"
 git push -u myrepo HEAD
执行完毕后删除readme.txt