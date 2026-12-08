# ModalPlane CLI

通过内置的零依赖 Node.js CLI 技能，直接在 Agent 会话中调度 ModalPlane 统一多模态工作台（文本生成、MinerU 文档解析、图像理解与生成、语音转写与合成、视频理解与生成），并以流式方式上传本地大文件、轮询任务状态及下载产物到本地。

## 使用方法

将插件添加到工作区，在 Pi Agent 中选择插件，审核并应用修订后新建会话。向 Agent 提供本地文件路径或提示词并说明期望能力。[技能指令](skills/modalplane-cli/SKILL.md)包含环境自检、能力发现、预检（`--dry-run`）、流式上传、同步／异步任务执行及分片读取／产物落盘流程。

技能自带单文件脚本 `skills/modalplane-cli/scripts/modalplane.mjs`，仅依赖 Node.js 内置模块，开箱即用，无需 `npm`、`pnpm`、`uv` 或额外联网安装包。

## 配置 ModalPlane 服务

- **平台预设**：平台管理员在插件目录的 ModalPlane CLI 卡片配置 `MODALPLANE_BASE_URL` 和 `MODALPLANE_API_KEY`。预设配齐后，工作区新添加插件时默认使用预设，成员无需查看或填写上游密钥。
- **自定义配置**：在工作区插件详情切换为自定义配置，填写自己的 ModalPlane 服务地址与 API 密钥（`mp_...`）。凭据缺失或失效时不会回退到平台预设。
- **升级插件**：更新插件后确认配置来源，审核并应用 Agent 修订再新建会话；既有会话继续使用原快照。

ToolPlane 通过控制面 `modalplane` HTTP 代理访问配置的 ModalPlane 服务；沙箱收到的环境变量为代理路径地址（保留路径前缀）与运行时令牌，不暴露上游 API 密钥。不要在命令或会话回复中打印、硬编码或猜测真实凭据。

## 运行要求与权限

- Pi 运行时，以及已授权的 `shell` 和文件读写权限。
- 沙箱环境中可用的 `node`（Node.js 22 及以上版本）。
- 沙箱需能访问 ToolPlane 控制面代理，控制面需能访问配置的 ModalPlane 服务地址。

安装插件不会自动创建凭据、开放额外网络或授予默认工具之外的权限。执行多模态任务会将提供的输入文件或文本发送至配置的 ModalPlane 服务，处理敏感数据前须确认已取得授权。

## 插件内容与限制

- 仅包含一个原生 Pi 技能 `skills/modalplane-cli/SKILL.md` 及随技能分发的零依赖执行脚本 `skills/modalplane-cli/scripts/modalplane.mjs`，不包含 MCP 连接或可加载 JavaScript 扩展。
- 仅能调度目标 ModalPlane 实例上管理员已启用的模型部署（`models --json` 返回的列表）；CLI 执行失败或环境变量缺失时应如实报告，不能当作任务成功。

## 许可

本插件及随附脚本基于 [MIT License](https://opensource.org/license/MIT) 许可提供。
