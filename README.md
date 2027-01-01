<p align="center">
  <img src="./assets/banner.jpg" alt="Gemini Web Bridge Banner" width="100%" />
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
</p>

# Gemini Web Bridge

> 极简单站点本地桥接工具（实验性 · 仅限个人本地自用）：通过本地回环 HTTP 服务 + Chrome MV3 扩展，将本地 Agent / CLI 的纯文本、代码初版与生图任务派发至本地桌面 Chrome 已登录的 Gemini 网页端（`v1.3.0` 支持安全双槽并发，生图强制串行），并将结果原子落盘。

## ⚠️ 免责与合规声明（使用前必读）
- **非官方项目**：本项目与 Google LLC 没有任何关联、背书或授权关系。
- **服务条款风险**：对网页端进行自动化操作可能受到 Google 服务条款（ToS）的限制，存在账号限流或受限风险。本项目**仅供个人本地低频学习与辅助使用**，严禁用于批量刷量、并发抓取、绕过配额或对外提供代理/转发服务。
- **数据流向**：你的提示词会直接通过你本地 Chrome 中已登录的 Google 账号发送至 `gemini.google.com`；任务留档默认保存在本地 `jobs/` 目录（已被 `.gitignore` 排除，切勿误提交）。
- **输出不可信**：网页端生成的内容（尤其是代码或指令）应视为不可信输出，主 Agent 仅应审核后再决定是否采纳执行。

---

## 架构流程

```mermaid
flowchart LR
    A["AI Agent / CLI<br/>(dispatch.py)"] -- "127.0.0.1 + X-Bridge-Token" --> B["本地 HTTP 桥接<br/>(bridge_server.py)"]
    B -- "MV3 Service Worker<br/>chrome-extension:// + Token" --> C["后台专用标签页<br/>gemini.google.com (/app 或 /image)"]
    C -- "Markdown + 原图" --> B
    B -- "原子落盘" --> D["本地磁盘<br/>jobs/ & outputs/"]
```

## 核心特性
- **零第三方依赖**：服务端 `bridge_server.py` 与派单客户端 `dispatch.py` 均仅使用 Python 3.9+ 标准库；扩展为纯原生 Manifest V3 JS。
- **双模式支持**：
  - `chat` 模式（默认）：直达 `https://gemini.google.com/app`，适合长文起草、深度调研、初版代码与独立小活，高保真转 Markdown 落盘。
  - `image` 模式（`--image`）：直达 `https://gemini.google.com/image` 专用生图页面，自动过滤模板示例图并无损拉取原图落盘。
- **安全双槽并发（`v1.3.0`）**：支持 `--max-concurrency`（默认 `2`，硬上限 `2`）与 `--dispatch-interval`（默认 `3.0s` 错峰）；文本/代码任务可在左右并排独立桌面小窗（`930x760`，防 macOS 窗口遮挡挂起与窄屏 DOM 变形）中真正并行执行，生图任务强制串行，内置活跃任务输出路径冲突拦截、每槽独立 `storage` 键与 `runId` 防覆盖、Service Worker 侧防节流计时器（`bgSleep`）及结构化超时诊断。
- **不抢日常会话**：扩展使用独立专用桥接窗口，不打断你正在手聊的 Gemini 标签页，不碰系统剪贴板。
- **本地安全模型（`v1.3.0`）**：
  - 仅允许监听回环地址（`127.0.0.1` / `localhost`），强制校验 `Host` 头防 DNS 重绑定；
  - 首次启动自动生成 `0600` 权限随机 Token（`.bridge_token`），所有接口强制校验 `X-Bridge-Token`；
  - `/jobs*` 仅允许无 `Origin` 的本机 CLI 进程调用，`/ext/*` 仅允许 `chrome-extension://` 来源，拒绝请求强制 `Connection: close` 防 HTTP/1.1 请求走私；
  - 输出路径默认严格限制在 `jobs/` 与 `outputs/` 内，严禁覆盖程序源码（如需允许其他目录，通过 `--allow-output-root` 或环境变量 `GEMINI_BRIDGE_ALLOWED_ROOTS` 显式授权）。

---

## 扩展权限如实披露
`extension/manifest.json` 申请的权限及用途如下：
- `tabs` / `scripting` / `storage` / `alarms`：维护专用后台 Gemini 标签页、注入页面脚本、保存配对 Token 及定时保活。
- `host_permissions`：
  - `https://gemini.google.com/*`：在已登录的 Gemini 页面执行任务。
  - `https://lh3.google.com/*`、`https://*.googleusercontent.com/*`、`https://*.ggpht.com/*`：无损拉取 Gemini 生成的图片原图。
  - `http://127.0.0.1:18765/*`：与本机回环桥接服务通信。

---

## 快速上手（macOS / Windows / Linux）

### 环境要求
- Python 3.9+（需自行安装 `python3` / `python`）
- 桌面版 Google Chrome（并已手动登录 `https://gemini.google.com/`）

### 第 1 步：启动本地服务并获取配对 Token
```bash
git clone https://github.com/oputo13/gemini-web-bridge.git
cd gemini-web-bridge

# 首次运行会自动在后台拉起 bridge_server.py，生成 .bridge_token 并打印 Token
python3 dispatch.py --show-token
```
*(Windows 用户请将命令中的 `python3` 替换为 `python`。)*

### 第 2 步：加载 Chrome 扩展并完成一次性配对
1. 打开 `chrome://extensions/`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择本仓库内的 `extension/` 目录。
3. 点击浏览器工具栏上的 **Gemini Web Bridge** 图标，将第 1 步拿到的 Token 粘贴进输入框并点击 **保存配对**。
4. 打开任意一个已登录的 `https://gemini.google.com/` 标签页，看到扩展徽标亮绿显示 **`ON`** 即就绪。

### 第 3 步：派发任务
```bash
# 检查服务与扩展在线状态
python3 dispatch.py --health

# 普通对话 / 长文 / 代码初版（默认落盘到 jobs/<job_id>/result.md，或指定 outputs/ 内路径）
python3 dispatch.py \
  --prompt-file ./prompt.md \
  --out ./outputs/result.md \
  --timeout 300

# 专用生图模式（直达 /image 界面并落盘原图）
python3 dispatch.py \
  --image \
  --prompt "极简扁平风格的白色陶瓷咖啡杯放在温暖的木桌上，柔和自然光，1:1 构图" \
  --image-dir ./outputs/images \
  --timeout 180
```

---

## 常用配置（可选）
- **允许落盘到仓库外的指定工作区**：
  ```bash
  # macOS / Linux（多目录用冒号 : 分隔）
  export GEMINI_BRIDGE_ALLOWED_ROOTS="/path/to/your/workspace"
  python3 bridge_server.py

  # Windows PowerShell（多目录用分号 ; 分隔）
  $env:GEMINI_BRIDGE_ALLOWED_ROOTS="D:\MyWorkspace"
  python bridge_server.py
  ```
- **绑定单一 Chrome 扩展 ID（进一步收紧）**：启动 `bridge_server.py` 时传入 `--extension-id <your-extension-id>` 或设置 `GEMINI_BRIDGE_EXTENSION_ID`。
- **常用 CLI 参数**：`--model <关键词>`、`--strict-model`、`--reuse-chat`、`--print-text`、`--no-autostart`。

## 卸载与清理
1. 在 `chrome://extensions/` 移除 **Gemini Web Bridge**。
2. 停止 `bridge_server.py` 进程，删除仓库目录（以及本地 `jobs/`、`outputs/`、`.bridge_token`、`bridge.log`）即可彻底清理。

## License
[MIT](./LICENSE)
