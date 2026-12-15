# 拾光撷影

![version](https://img.shields.io/badge/version-0.0.4-orange)
![license](https://img.shields.io/badge/license-MIT-blue)
![platform](https://img.shields.io/badge/platform-Windows%2010%2F11-lightgrey)

Windows 本地图片与视频管理、智能分类工作台。**所有识别都在本机跑，照片不上传**；原文件默认只读浏览，只有你在详情面板里明确点重命名或删除时才会改动磁盘。

## 功能

**文件源与浏览**
添加本地文件夹，或已经映射好的网络盘符；左栏目录树带各级数量，可拖动调整栏宽、收起。中间区域支持网格 / 列表 / 瀑布流三种视图、三档缩略密度，按日期 / 名称 / 大小 / 所在文件夹排序并可切正倒序，单击预览、双击用系统程序打开。点卡片左上角勾选框可累积多选（列表视图点首列小方框同理），多选后底部浮出操作栏：全选、反选、移动…、复制…、删除，其余动作收在「更多」里（撤销上次移动、打开、粘贴到当前目录、取消选择）。工具栏的「清晰度」按钮组可按短边把低于 720p / 1080p / 1440p / 4K 的图片筛出来，配合「全选筛出」一键选中清理；索引里没有宽高时点「探测分辨率」补读，只读文件头、不动原图，重扫会沿用已读到的结果。

**人物分类**
扫描当前文件源，用 YuNet + SFace 检测人脸并按相似度聚类，自动按人分组。可给人物命名、合并重名、忽略误识别；选中一批照片后按人物名建文件夹并移动过去，跨盘先校验，每次整理都有撤销记录。每个文件源卡片里可单独开启「识别命中后把所在文件夹加入人物分类」：开启后识别到某人时，会把这张照片所在的文件夹记进该人物，方便在人物详情里按文件夹整体移动、复制（适合本来就按人物分文件夹存放的相册）；右侧 ⓘ 悬浮或点击有完整说明，设置随文件源保存，互不影响。

**智能分类**
按内容分成十六类：风景 / 植物 / 美食 / 动物 / 数码 / 人物 / 自拍 / 合影 / 二次元 / 艺术 / 建筑 / 文档扫描 / 票据 / 卡证 / 二维码 / 其他。人物是全集口径：别人拍的单人像、全身半身、背影、生活抓拍，连同自拍与合影一起都归在「人物」页里看；自拍、合影单独保留，便于只看其中一类。本地 CLIP 零样本推理，不用训练、不用打标签；每 4 秒增量落盘，长任务中断也不丢已完成部分。类别页与浏览视图共用同一套网格 / 列表 / 瀑布流、缩略密度和排序，缩略图能直接看分辨率、体积、日期与含人物；右键可手动改分类，改过的卡片带「手动」标记，重跑分类只处理新增图片。

**重复清理**
找出同一来源里重复的图片和视频，每组给出保留建议（优先保留分辨率更高、体积更大的那份）。快速扫描只认完全相同的文件，深度扫描还会找出裁剪、压缩过的同一张图。可按图片 / 视频筛选，支持逐条勾选、整组「全删本组」、批量删除进度条。

**其他**
详情面板支持打开文件、打开所在文件夹、复制路径、重命名、移入回收站；删除后索引、人物命中与文件夹统计同步更新。浅色 / 深色 / 跟随系统三种主题。

## 快速开始（发行版）

1. 下载 `shiguang-xieying-0.0.4-win64.zip`，解压到任意可写目录（不要放在只读位置）。
2. 双击 `拾光撷影.exe`。不需要安装 Python：解释器和依赖都在 `resources\app\runtime\python` 里（嵌入式 Python 3.12 + 运行库），首次启动同样不用联网。
3. 首次启动会拉起本地服务（127.0.0.1:4173），窗口就绪后即可添加文件源。

程序是绿色版：配置、缩略图、索引、日志都写在程序目录里（`resources\app\prototype\data`、`userdata`、`work\desktop.log`），卸载直接删文件夹。

> NAS 不需要单独配置协议：在 Windows 里把 SMB 共享映射成盘符（例如 `Y:`），再把它当普通文件源添加即可。
> 注意删除行为：本地磁盘删到回收站，可还原；映射网络盘没有回收站，删除是永久的。

## 从源码运行

需要 Node.js 18+ 与 Python 3.12。

```bat
:: 安装 Python 依赖（一次）
pip install -r requirements.txt
set PYTHONPATH=%CD%\work\python-deps

:: 启动本地服务并打开页面
启动工作台.bat
```

也可以直接 `node prototype/server.mjs` 后访问 `http://localhost:4173/`。`关闭工作台.bat` 用于停掉 4173 端口上的服务。

## 构建绿色版

```powershell
cd desktop
powershell -ExecutionPolicy Bypass -File prepare-runtime.ps1   # 生成 runtime\python（只在需要重建时执行）
powershell -ExecutionPolicy Bypass -File build.ps1             # 生成 dist\拾光撷影（引用源码目录）
powershell -ExecutionPolicy Bypass -File build-portable.ps1 -Zip # 便携版 + 发行 zip
```

`build-portable.ps1` 只复制运行必需的模型（YuNet / SFace / CLIP 视觉量化版，约 124 MB）和 `runtime\python`（约 316 MB），且**不会**带上 `prototype\data` 里的任何用户索引与缩略图。复制完会做一轮瘦身：Electron 只留 `zh-CN`/`en-US` 语言包、删掉 `LICENSES.chromium.html`、清掉 Python 侧的 `__pycache__`／类型桩／自带测试（约 −145 MB），最后压成 zip（deflate，Windows 自带解压；7z LZMA2 只能再省约 28%，为兼容性放弃）。发行包解压后直接双击即可运行，宿主机器不需要 Python、不需要 pip、不需要视频解码器。


## 模型

`models/` 未入库（体积大）。人脸模型执行 `python prototype/tools/fetch-models.py` 自动下载；CLIP 视觉权重按脚本内说明放入。发行包已内置所需权重，并带上文本原型缓存 `clip-text-prototypes-v2.json`，因此不需要 242 MB 的 CLIP 文本模型；仅当你修改提示词、需要重建原型时才要补 `clip-text-fp32.onnx`。

## 目录

| 路径 | 说明 |
| --- | --- |
| `prototype/server.mjs` | 本地 HTTP 服务与全部业务接口 |
| `prototype/public/` | 前端页面、样式与脚本 |
| `prototype/*.py` | 人脸、分类、重复扫描、预览等推理脚本 |
| `desktop/` | Electron 外壳与打包脚本 |
| `docs/` | 需求、技术方案、原型与验收文档 |
| `prototype/data/` | 运行时数据（索引、缩略图、人脸缓存），不入库 |

## 隐私

- 仓库与发行包都不含任何用户媒体、索引或人物聚类数据。
- 识别与分类全部在本机完成，不发网络请求、不调用在线模型。
- 数据目录在程序目录内，不写系统盘用户目录；想彻底清空，删掉 `resources\app\prototype\data` 即可。

## 许可证

代码以 [MIT](LICENSE) 许可开源，可自由使用、修改与分发，请保留版权声明。






