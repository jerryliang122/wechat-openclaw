# wechat-openclaw

OpenClaw 原生渠道插件，直接使用[腾讯 iLink 协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md)。仅支持绑定人私聊文本，保留独立 HTTP 服务供兼容使用。同一绑定只能启动一个轮询客户端。

## 开发与验证

已验证 OpenClaw 2026.12.24 和 Node.js 24.24.0。在仓库根目录运行 `npm ci`、`npm run check` 和 `npm test`。离线测试使用模拟的微信响应和框架分发事件。

## 原生插件（推荐）

1. 在 Gateway 所在的可信主机上安装依赖。首次绑定可指定尚未创建的私有目录，已有绑定可直接使用原目录。重新绑定前先停止旧的轮询服务，避免旧进程覆盖新凭据。
2. 将以下配置合并到 OpenClaw 配置文件，替换两处绝对路径，保留原有插件和白名单。stateDir 指向含 account.json 的目录。使用专用低权限 Agent，按需在 OpenClaw 中配置渠道绑定。

```json
{
  "plugins": {
    "allow": ["wechat-openclaw"],
    "load": {"paths": ["/workspace/wechat-openclaw"]},
    "entries": {"wechat-openclaw": {"enabled": true}}
  },
  "channels": {
    "wechat-openclaw": {"enabled": true, "verifyPin": true, "stateDir": "/home/USER/.openclaw/wechat-private"}
  }
}
```

3. 在同一主机的交互终端执行 `npx --no-install openclaw channels login --channel wechat-openclaw`。用本人微信扫码并在手机上确认。若手机显示 PIN，按提示在终端输入，数字不会回显。输入错误后按提示重输。二维码过期或 PIN 锁定时自动刷新，每次登录最多展示三张码。成功后凭据写入 stateDir/account.json，权限 0600，请勿上传或打包。
4. 示例中的 verifyPin 为 true，表示主动请求微信出示 PIN。省略时默认关闭该请求，微信仍可要求验证。独立服务可用 `WECHAT_VERIFY_PIN=1 npm run login` 主动请求。不要在命令行参数、配置或聊天中填写 PIN。
5. 执行 `npx --no-install openclaw plugins inspect wechat-openclaw --runtime --json`，检查 plugin.status 为 loaded 且 channelIds 包含 wechat-openclaw。重启 Gateway 后通过微信私聊验证收发。原生模式由 Gateway 管理轮询，无需开放 HTTP 接口、提供 Gateway 令牌或运行 npm start。
6. 渠道声明 chatTypes 为 direct、blockStreaming 为 false。分发时设置 disableBlockStreaming，只合并 kind 为 final 的非推理文本。框架静默时不发送，任务出错时只发通用提示。未注册主动推送适配器。输入状态仅在处理期间尝试设置和取消。

## 独立 HTTP 服务（可选，与原生模式互斥）

1. 在可信设备运行自己的 OpenClaw Gateway，启用 gateway.http.endpoints.responses.enabled 并重启网关。建议使用权限受限的独立 Agent。Gateway 令牌具有操作者权限，请勿公开端口或向他人展示二维码、令牌及 PIN。
2. 在私密终端运行 npm run login，本人扫码确认，按提示输入数字（输入不回显）。连续三张二维码失效后请重新运行。凭据和游标默认保存在 .local/account.json，明文仅限当前用户访问。可用 WECHAT_STATE_DIR 指向私有目录。不要把绑定信息打包进云环境快照。
3. 将 OPENCLAW_GATEWAY_TOKEN 安全注入运行进程。默认网关为 http://127.0.0.1:18789，可用 OPENCLAW_GATEWAY_URL 指定可信 HTTPS 网关。云端的回环地址指云机器自身。
4. 运行 npm start。仅运行一个实例，关闭同一账号的其他轮询客户端。用绑定微信发一条文字，确认收到回复，再追问验证上下文。Ctrl+C 停止。

仅支持一个账号，仅处理绑定者带上下文的私聊文字。忽略群聊、其他用户和纯媒体。长轮询超时会继续，微信收发请求失败会退出。会话失效请重新登录。排除故障后用 npm start 恢复。最近 256 个有 ID 的成功回复会去重，发送结果不确定时重启仍可能重复触发 Agent，请先核实有副作用的操作。

### HTTP 模式的微信输出

固定使用 final 模式。Gateway 请求关闭流式输出，只取已完成响应中最后一条候选助手消息的文本，合并为一条微信回复。忽略工具调用、推理项及标注为 commentary 的进度。若 Gateway 将过程和答案混在同一段普通文本中，服务无法区分两者。

处理前尝试显示“正在输入”，发送结束或失败后尝试取消。输入状态可能提前消失。Gateway 请求超过 180 秒、执行失败或没有最终文本时，仅发送一条提示。超时后任务仍可能在后台继续。微信发送失败时不会再追加错误消息。

## GitHub Actions

向 main 推送、提交或更新 Pull Request 时，CI 自动执行。也可在 Actions → CI → Run workflow 手动运行。工作流只需要仓库读取权限，无需微信或模型凭据，不会发布 npm 包。

在 Linux 上使用 Node.js 24.24.0 可复现检查。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
npm run check:plugin
```

最后一步将 npm 包解压到临时目录，使用临时 OpenClaw 配置验证插件加载与渠道注册。此检查不进行真实微信登录或模型调用。

## npm 自动发版

[Publish npm](https://github.com/jerryliang122/wechat-openclaw/actions/workflows/publish.yml) 手动运行仅演练，在通过类型检查、测试、安装包加载和 npm 发布预演后，保留 npm-package 构件 14 天。普通 main 提交不发布。只有推送与 package.json 版本完全匹配的稳定版标签（如 v0.1.1），且提交已进入 main，才会公开发布同一份已测试的 tgz。未启用预发布版本。

### 首次启用

1. 若 npm 尚无此包，在可信终端登录有发布权的 npm 账号。下载 main 最新成功演练的 npm-package 构件并解压，核对包名、版本和内容。首次发布 0.1.0 可执行 `npm publish ./wechat-openclaw-0.1.0.tgz --access public --ignore-scripts`，按提示完成双重验证。该版本只能发布一次。
2. 在 npm 包 Settings → Trusted Publisher 选择 GitHub Actions，填写所有者 `jerryliang122`、仓库 `wechat-openclaw` 和工作流文件名 `publish.yml`，Environment 留空，允许直接执行 `npm publish`。无需在仓库保存 npm token。按 [npm 文档](https://docs.npmjs.com/trusted-publishers/)，新配置需在两天内成功发布以完成验证，建议在下次发布前配置。
3. 限制版本标签的创建和修改权限，仅授权可信发布者。

### 后续稳定版

在与远端同步的本地 main 分支执行以下命令。若通过 PR 合并版本变更，请在合并后的 main 提交上创建标签。

```sh
npm version patch --no-git-tag-version
git add package.json package-lock.json
git commit -m "Bump npm patch version"
git push origin main
tag="v$(node -p 'require("./package.json").version')"
git tag "$tag"
git push origin "$tag"
```
