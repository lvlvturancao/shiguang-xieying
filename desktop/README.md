# 拾光撷影 · 桌面版

把网页版封装成一个可以双击打开的 Windows 应用（Electron 绿色版）。

## 直接使用

双击 `D:\code\分类管理\dist\拾光撷影\拾光撷影.exe`，或桌面上的「拾光撷影」快捷方式。

- 打开后是一个独立窗口，没有地址栏和浏览器标签，任务栏是「拾光撷影」自己的图标；
- 关闭窗口时，后台的 Node 服务会一起退出（端口 4173 自动释放），不会像原来的 bat 那样残留进程；
- 不再需要安装/依赖 Node.js：Electron 自带运行时；
- 程序自身的缓存写在 `dist\拾光撷影\userdata`，不污染系统盘。

## 目录结构

```
dist\拾光撷影\
  拾光撷影.exe              ← 双击这个
  拾光撷影.ico
  resources\
    app\
      main.cjs              桌面壳（启动服务 + 开窗口）
      package.json
      prototype  → 链接到 D:\code\分类管理\prototype
      models     → 链接到 D:\code\分类管理\models
      work       → 链接到 D:\code\分类管理\work
  userdata\                 Electron 缓存（可删）
```

`prototype / models / work` 用的是 Windows 目录链接（junction），**直接指向源码目录**，所以：

- 改了 `server.mjs` / `index.html` 之后**不用重新打包**，关掉窗口再打开就是新代码；
- 反过来说，**移动或删除 `D:\code\分类管理` 会让软件失效**。需要脱离源码目录时用下面的便携版脚本。

## 生成不依赖源码目录的便携版

```powershell
powershell -ExecutionPolicy Bypass -File "D:\code\分类管理\desktop\build-portable.ps1"
```

产出 `dist\拾光撷影-便携版\`，里面的 prototype / models / work 是真实复制（不含人脸缓存图），可以整个文件夹拷到别的电脑。

注意：便携版换电脑后仍需要 **Python 3.12 + work\python-deps**（opencv / numpy / rawpy）才能识别人脸；只浏览和移动文件不需要 Python。

## 排错

日志在 `D:\code\分类管理\work\desktop.log`，记录了服务启动、Python 报错、退出清理的全过程。

常见情况：

- **窗口显示「服务没有启动起来」**：看日志里 `[server:err]` 的第一行；多是 Python 环境缺失或 4173 被别的程序占用。
- **端口被占用**：关闭原来的 `启动工作台.bat` 起的服务，或直接结束占用 4173 的进程，再打开应用。
- **想回到浏览器版**：`启动工作台.bat` 仍然可用，两者共用同一份数据。

## 重新构建

```powershell
powershell -ExecutionPolicy Bypass -File "D:\code\分类管理\desktop\build.ps1"
```

首次构建会从 npmmirror 下载 Electron 运行时（约 150 MB）到 `desktop\_download`。
