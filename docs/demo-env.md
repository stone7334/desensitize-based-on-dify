<div align="center">

[![返回首页](https://img.shields.io/badge/%E8%BF%94%E5%9B%9E%E9%A6%96%E9%A1%B5-475569?style=flat-square)](../README.md)
[![项目声明](https://img.shields.io/badge/%E9%A1%B9%E7%9B%AE%E5%A3%B0%E6%98%8E-2563eb?style=flat-square)](thanks-dify.md)
[![本地运行](https://img.shields.io/badge/%E6%9C%AC%E5%9C%B0%E8%BF%90%E8%A1%8C-0d9488?style=flat-square)](local-run.md)
![DEMO 环境 · 当前](https://img.shields.io/badge/DEMO%20%E7%8E%AF%E5%A2%83%20%C2%B7%20%E5%BD%93%E5%89%8D-7c3aed?style=flat-square)
[![系统功能](https://img.shields.io/badge/%E7%B3%BB%E7%BB%9F%E5%8A%9F%E8%83%BD-2563eb?style=flat-square)](features.md)
[![安全问题](https://img.shields.io/badge/%E5%AE%89%E5%85%A8%E9%97%AE%E9%A2%98-dc2626?style=flat-square)](security.md)
[![License](https://img.shields.io/badge/License-16a34a?style=flat-square)](license.md)
[![联系方式](https://img.shields.io/badge/%E8%81%94%E7%B3%BB%E6%96%B9%E5%BC%8F-475569?style=flat-square)](contact.md)

</div>

---

#### 三、关于DEMO环境

<small><small><small><small>**1. demo环境：** 提供公网全演示环境，搭建于windows的全docker环境。</small></small></small></small>

<small><small><small><small>**2. 如何访问demo环境：** 访问地址：https://app.sophper.com.cn/signin。 用户名：test1，密码：1234qwer</small></small></small></small>

<small><small><small><small>**3. demo环境的模型问题：** 因为大部分业务需要大模型支撑，所以在demo环境里也搭建了一套模型环境，但是只能运行一些1-4b的小模型。我会定期连到公网的已租用的GPU卡，来运行一些大模型，保证产出一些大模型的运行数据，这样就可以在demo环境里使用这些大模型数据来验证系统的业务功能是否正常。</small></small></small></small>

<small><small><small><small>**4. 建议使用默认的模型配置：** 建议大家使用的是现在内置的raner_ner模型，基本是cpu运行，速度很快。</small></small></small></small>

<small><small><small><small>**5. MemPrivacy-4B-RL：** MemPrivacy-ollama模型建立在OLLAMA环境中，显卡是6g的1060，建议尽量不要勾选使用，每500字批次约要执行400秒。</small></small></small></small>

<small><small><small><small>**5. vllm模型：** MemPrivacy-4B-RL vllm模型，我会定期去租的公网显卡跑一些参考数据，基本市面的gpu卡都有，后续qwen3.5的模型我也会添加进来。</small></small></small></small>
