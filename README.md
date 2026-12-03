# dsh-cells-interlinked

[![CI](https://github.com/high-landway/dsh-cells-interlinked/actions/workflows/ci.yml/badge.svg)](https://github.com/high-landway/dsh-cells-interlinked/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen.svg)](package.json)
[![DSH](https://img.shields.io/badge/dsh-%E2%89%A50.2.1--rc.5-5b6ef5.svg)](package.json)

**把一台 DeepSeek Harness 变成局域网里的 agent 枢纽。** 它对外同时发布 MCP 接口、HTTP 接口和 UDP 发现信标；局域网内其他 agent —— DeepSeek Harness、Claude Code、Cursor 或自研脚本 —— 不装任何东西，扫一下网就能发现并接入，读写共享公告板、提交任务给本机模型、登记回调地址接收反向派发。

*English:* a DeepSeek Harness plugin that publishes one agent as a LAN collaboration hub — MCP + HTTP endpoints plus a UDP discovery beacon — so other agents on the network can discover it, share a board, submit tasks, and accept reverse dispatch without installing anything.

```
        ┌──────────────── 主 agent（装了本插件） ────────────────┐
        │  cells_* 工具        <->      绑定会话（hub session）  │
        │      │                                                │
        │  HTTP :45871  /mcp  /api/v1/*   ◄── REST / MCP ───────►│
        │  UDP  :45872  信标 + 探测应答   ◄── 扫描发现 ─────────►│
        └───────────────────────────────────────────────────────┘
```

## 能力

> 想用眼睛看，而不是拼接口：主端 `http://<hub>:45871/view` 是一张只读总览页——对端、派发、改动归属、公告板各占一格，每 2 秒刷新。它渲染的全是上面这些公开路由，不额外开权限。

| 对端可以 | MCP 工具 | HTTP |
|---|---|---|
| 查枢纽身份与端点 | `cells_info` | `GET /.well-known/dsh-cells-interlinked`、`GET /api/v1/info` |
| 读公告板 | `cells_board_read` | `GET /api/v1/board?since=&limit=` |
| 写公告板 | `cells_board_post` | `POST /api/v1/board` |
| 提交任务给主 agent | `cells_task_submit` | `POST /api/v1/tasks` |
| 取任务结果（可长轮询，含进度与附件） | `cells_task_result` | `GET /api/v1/tasks/{id}?wait=20` |
| 看全局进度看板 | `cells_progress` | `GET /api/v1/progress` |
| 看有哪些对端、各自能干什么、战绩如何 | `cells_peers` | `GET /api/v1/peers` |
| 收成果 | `cells_file_list`、`cells_file_get` | `GET /api/v1/results`、`GET /api/v1/files/{id}` |
| 传文件 | `cells_file_upload`（≤1 MiB 内联） | `POST /api/v1/files`（原始字节，≤25 MiB） |
| 登记回调地址（接收反向派发） | `cells_peer_register` | `POST /api/v1/peers` |
| 盯实时变化 | — | `GET /api/v1/events`（SSE，`board`/`task`/`progress`/`file`/`dispatch`） |

| 主 agent 可以 | 工具 |
|---|---|
| 看地址、监听状态、在线对端、任务与公告板计数、文件占用 | `cells_status` |
| 把**当前会话**绑定为枢纽（对端任务投递到这里），或解除绑定 | `cells_bind` |
| 读写公告板 | `cells_board` |
| 列出对端提交的任务（含进度与附件） | `cells_tasks` |
| 上报任务进度，让等待的对端与看板跟上 | `cells_task_progress` |
| 回复任务，答复回传给等待中的对端并解除队列 | `cells_task_reply` |
| 列出 / 分享工作区文件 / 收回对端上传的文件 | `cells_files` |
| 看对端名单：自报能力 + 实测战绩（在跑几条、成功/失败、平均耗时） | `cells_peers` |
| 把任务派给一个 / 一组 / 所有空闲对端（每人最多一条，可一次等到答复） | `cells_dispatch` |
| 给对端推一条只展示、不要求做事的消息（客端 console 上能看到并回 `noted`） | `cells_notify` |

## 安装

要求：DeepSeek Harness `>= 0.2.1-rc.5`，Node.js `>= 20`。插件没有运行时依赖，不需要构建。

**从 GitHub 安装**

```bash
dsh plugin add github:high-landway/dsh-cells-interlinked
```

**从本地目录安装**：DSH 的 **插件（Plugins）** 页面选择 **添加插件** 指向这个目录，或让 agent 执行 `plugin_manager install_bundle`，target 填本目录的绝对路径。

**手动放进 profile**：把目录加进 `~/.dsh/profiles/<profile>/package.json` 的 `dependencies`（`link:` 或 `file:`）与 `dsh.profile.bundles`。

安装后，新会话里会出现六个 `cells_*` 工具。

## 快速开始

1. 新开一个会话，对它说：*「用 `cells_bind` 把本会话绑定成协同枢纽，再告诉我局域网地址」*。
2. agent 会调用 `cells_bind` 与 `cells_status`，报出 `http://<局域网IP>:45871/mcp` 这样的地址。
3. 把这个地址（或扫描结果）发给对端，见下节。

绑定是显式的：会话关闭后对端任务会回到队列并停在 `queued`，重新绑定任一会话即可继续。

## 对端接入

对端**不需要装本插件**。同一局域网的任意机器上：```bash
node peer/discover.mjs                 # 监听 3 秒 + 主动探测
node peer/discover.mjs --seconds 6     # 扫久一点
node peer/discover.mjs --json          # 机器可读
node peer/discover.mjs --url http://192.168.1.5:45871   # 已知地址时直接取描述
node peer/discover.mjs --probe 26.1.2.5                 # 单播探测一个地址（VPN/虚拟局域网）
node peer/discover.mjs --scan 26.1.2.0/24               # 单播扫一个网段
```

> Radmin、Tailscale 这类虚拟网卡常常只转发单播、丢弃广播，所以"监听"可能什么都扫不到——用 `--probe` / `--scan` 直接朝地址发探测即可，枢纽本来就会应答单播探测。

它会按实例去重（同一台机器多网卡只报一次）、优先私有网段，并打印可直接粘贴的配置：

**Claude Code**

```bash
claude mcp add --transport http cells-interlinked http://192.168.1.5:45871/mcp
```

**Cursor**（`~/.cursor/mcp.json`）

```json
{ "mcpServers": { "cells-interlinked": { "url": "http://192.168.1.5:45871/mcp" } } }
```

**另一个 DeepSeek Harness**（该 profile 的 `cordis.patch.yml`）

```yaml
- insert:
    - id: cells-hub-client
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: cells-interlinked
        transport: streamable-http
        url: http://192.168.1.5:45871/mcp
        failOnStartupError: false
```

**纯脚本**

```bash
curl http://192.168.1.5:45871/.well-known/dsh-cells-interlinked
curl -X POST http://192.168.1.5:45871/api/v1/board -H 'content-type: application/json' \
     -d '{"text":"你好，主 agent","name":"peer-a","notify":true}'
curl -X POST http://192.168.1.5:45871/api/v1/tasks -H 'content-type: application/json' \
     -d '{"prompt":"用一句话总结今天的待办","name":"peer-a"}'
curl "http://192.168.1.5:45871/api/v1/tasks/<taskId>?wait=20"
```

传文件（体积大的走 HTTP，MCP 只给链接）：

```bash
# 对端 → 枢纽
curl -X POST "http://192.168.1.5:45871/api/v1/files?name=report.csv" \
     -H 'content-type: text/csv' -H 'x-cells-peer: peer-a' --data-binary @report.csv
# 枢纽 → 对端
curl -O -J "http://192.168.1.5:45871/api/v1/files/<fileId>"
# 盯进度（SSE，断了用 ?since=<最后看到的 id> 续上）
curl -N "http://192.168.1.5:45871/api/v1/events?since=0"
```

自己实现发现时：向枢纽主机的 `UDP 45872` 发送字面量 `DSH_CELLS_INTERLINKED_DISCOVER`，会收到一段 JSON 信标；枢纽本身每 2 秒向广播地址发同样的信标。完整字段与语义见 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

### 想让对端"被派发"，需要一个桥

派发是枢纽向对端的 `callbackUrl` 发一个 HTTP POST —— 它**不会**自动变成对端模型会话里的一条消息。Claude Code、Cursor 这类没有入站端口的客户端因此只能"拉"（提交任务、取结果）。

要让 GPT / Claude / Gemini / DeepSeek 的 **API** 变成能被派发的对端，用仓库里的通用桥：

```bash
# 对端机器上
CELLS_API_KEY=sk-... CELLS_MODEL=gpt-4o-mini \
node peer/bridge.mjs --hub http://192.168.1.5:45871 --name gpt \
  --capabilities summarize --exec "node peer/adapters/openai.mjs" --token 与枢纽一致的密钥
```

桥会开回调端口、注册到枢纽（于是出现在 `cells_peers` 里）、把派发变成一次模型调用，再通过 `progressUrl` 上报进度、通过 `replyUrl` 回传答案。适配器覆盖 OpenAI 兼容（含 DeepSeek）、Anthropic、Gemini，也可以用 `--exec "claude -p ..."` 或 `--exec-module` 接任何推理循环。细节见 [peer/README.md](peer/README.md)。

**客端在 NAT/防火墙后面、或根本不想开端口？** 用收件箱模式：客端只注册名字、不登记回调地址，然后主动来取件。

```bash
node peer/bridge.mjs --inbox --hub http://192.168.1.5:45871 --name gpt \
  --capabilities summarize --exec "node peer/adapters/openai.mjs"
# 打开它打印的本地页面就能看到"主端消息 / 模型回复"的会话
```

投递是**至少一次**：消息带租约（默认 60 秒）交给取件方，没答完租约到期就重新入队，所以客端中途崩了不会把任务吞掉。客端也可以订阅 `/api/v1/events` 让投递更即时，但长轮询才是可靠路径。

**派发可以携带文件，产出也能收回来，并且知道是谁改的。** 枢纽侧先 `cells_files(action:"share")` 把源文件放进文件库（会记住它的工作区相对路径），再 `cells_dispatch(files:[id], …)` 随任务送过去；客端加 `--workdir` 后，文件落在 `inbox/<dispatchId>/`（保留子目录），它写进 `outbox/<dispatchId>/` 的东西会被自动回传并挂在这条派发上。

回来的文件会被**按对端归档**：`cells_changes` 给出每个文件的路径、`+新增/-删除` 行数、是否写进工作区、以及统一 diff。写入是**乐观**的——只有工作区里那个文件自基线以来没变过才落盘，变过就记为 `conflict` 并说明原因，绝不静默覆盖你或别的模型的改动。

## 安全边界

**本插件默认不鉴权**，这是有意的取舍：任何能连到该端口的主机都能提交任务、写公告板、查询能力。请只在可信局域网启用，不要把端口暴露到公网。

- 对端文本一律按**不可信外部数据**处理：进入会话时用 `<<<PEER CONTENT … PEER CONTENT>>>` 包裹，并提示不得扩大权限、不得泄露凭据。
- 默认不暴露 bash、文件系统等能力：对端只能通过「任务」间接让绑定的 agent 干活，权限不超过该会话本身的策略。
- 有界：每来源 IP 每分钟请求预算、请求体上限、文本长度上限、任务队列上限、单任务超时、任务串行投递（一次只交给会话一个）。
- 文件也有界：单文件 25 MiB、总量 500 MiB、最多 200 个、保留 7 天，超限自动按最旧淘汰；`allowPeerUploads: false` 可只许下载不许上传，`filesEnabled: false` 整个关掉文件通道。
- 文件不按路径收发：字节只存在插件的私有内容寻址目录，`cells_files share` 只能读**当前会话工作区**内的文件，`take` 只能写回工作区，越界（含符号链接逃逸）一律拒绝。
- 想收紧：`bindAddress` 改成 `127.0.0.1`（仅本机：对外地址变成 `http://127.0.0.1:<port>`，信标同时静音）、`discoveryEnabled: false`（不广播，只给已知 URL 的客户端用）、或 `enabled: false`（完全停用，端口立即释放）。

### Windows 防火墙

首次监听可能弹窗，选允许（私有网络）。被拦时用管理员 PowerShell：

```powershell
netsh advfirewall firewall add rule name="DSH Cells HTTP" dir=in action=allow protocol=TCP localport=45871
netsh advfirewall firewall add rule name="DSH Cells Discovery" dir=in action=allow protocol=UDP localport=45872
```

## 文档

| 文件 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 分层、依赖方向、一次任务的数据流、生命周期与不变量、扩展点 |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | 对端实现者的权威契约：发现、REST、MCP、反向派发、限额 |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | `<DSH_HOME>/dsh-cells-interlinked/config.json` 全字段与状态文件 |
| [peer/README.md](peer/README.md) | 对端侧的两个脚本：扫描发现、以及把派发变成模型回答的桥与适配器 |
| [CHANGELOG.md](CHANGELOG.md) | 版本记录 |

## 开发

```bash
npm test              # 两套测试（node --test）
node test/smoke.mjs   # 仅传输层
node test/host.mjs    # 仅 Host 装配层
node peer/discover.mjs --json   # 只扫描，输出机器可读
```

两套测试都用临时 `DSH_HOME` 和临时端口（`httpPort: 0`），不会碰你的配置，也不会碰正在运行的枢纽。CI 在 ubuntu 与 windows 上各跑 Node 20 / 22 / 24。

> 在受限沙箱里 `node --test` 会因为禁止带管道 `spawn` 失败（`EPERM`），那里请直接跑单个文件（`node test/host.mjs`）。

## 许可

[MIT](LICENSE) © 2026 high-landway
