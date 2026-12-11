# QQ Source：官方机器人长连接接入

本文是 dsh-superagent 的第 5 个 Source（`qq`）的实现与接入说明：代码结构、协议映射、配置、接入步骤、验证与限制。托管部署背景见 [006 Deployment](006-deployment.md)，Source 的领域模型见 [001 Domain model](001-domain.md)，同为长连接的 WeCom 实现见 [010 WeCom 长连接](010-wecom-long-connection.md)。

## 1. 结论

QQ Source 走 **QQ 开放平台官方机器人的 WebSocket 网关长连接**，连接由 dsh-superagent 进程自己持有：

| 项 | 取值 |
| --- | --- |
| 入口 | dsh-superagent 进程内的 `@tencent-connect/qqbot-nodejs` 长连接 |
| 是否需要额外进程 | 否 |
| 是否需要公网或回调 URL | 否，只需出网访问 QQ 开放平台 |
| 新消息时延 | 推送，通常亚秒级 |
| 连接数限制 | **一个机器人 AppID 只允许一条长连接** |

SDK 负责取 token、心跳、断线重连与 RESUME；dsh-superagent 只做事件映射、落盘、入库和回复。没有轮询、没有 bridge、没有回调地址。

一条 QQ 消息的旅程：

```text
QQ 客户端
   │  WebSocket 出站长连接（QQ 网关）
   ▼
dsh-superagent 的 qq-live.ts
   │  SDK 事件 → qqTrigger()  →  qq:<messageId>（幂等）
   │  附件先落盘（URL 会过期）
   │  ctx.receive(trigger)
   ▼
Eval → Ticket → Executor
   │  outbox 产生回复
   ▼
sendQqReply()
   ├─ 被动回复：带 msg_id，窗口内（默认约 5 分钟）
   └─ 主动消息：不带 msg_id，窗口外或进程重启后
```

## 2. 代码结构

| 文件 | 职责 |
| --- | --- |
| `src/sources/qq-shared.ts` | 共享 `SOURCE = 'qq'`、确定性的 Trigger id（`qq:<messageId>`）、Thread / channel thread id、图片 key 提取和回复切块 `splitQqText` |
| `src/sources/qq.ts` | Source 定义：配置 schema、面板字段、Policy/Scope、`qq` 健康条目、Channel、执行环境变量、watch 循环 |
| `src/sources/qq-live.ts` | SDK 适配器、入站消息 → Trigger、附件下载落盘、被动/主动回复、连接生命周期 |
| `src/qq-watch.ts` | Cordis 插件入口：注册 kind 并起停长连接 |
| `tests/qq.spec.ts` | 配置、Trigger/Thread 映射、Policy 与准入表、反向证据（清空 `allowed` 后同一消息被拒）、切块 |
| `tests/qq-live.spec.ts` | 连接态→健康映射、runner 生命周期、入站媒体、被动/主动回复，以及真实 SDK 对假网关（HTTP + WebSocket）的往返 |

构建时 `@tencent-connect/qqbot-nodejs` 与 `@tencent-connect/qqbot-connector` 被标为 external（`tsdown.config.ts`），运行时从 dsh-superagent 自己的 `node_modules` 解析，升级 SDK 不需要重新打包业务代码。

## 3. 契约映射

| 项 | 取值 |
| --- | --- |
| `source` | `qq` |
| Trigger id | `qq:<messageId>`（确定性：重连补发或 RESUME 重放同一消息时由 Store 去重） |
| Thread（单聊） | `direct:<author.id>`，channel thread `qq:direct:<author.id>` |
| Thread（群） | `group:<groupOpenid>`，channel thread `qq:group:<groupOpenid>` |
| `addressed` | 单聊 `direct`；群聊仅 `mention`（`mentions[].is_you` 或事件类型 `GROUP_AT_MESSAGE_CREATE`），未 @ 时为 `undefined` |
| 正文 | `content` 去掉 `<@!...>` 占位符与零宽空格，附件变为 `[图片] img_qq_N` / `[文件] file_qq_N` |
| bot 标记 | `author.isBot === true` 的消息 `human: false`、`meta.bot: true`，永远不能单独授权 |

Thread 按会话聚合：同一单聊或同一群的后续消息落在同一个 Thread 上，可以唤醒已订阅该 Thread 的 Ticket，这也是「thread 单聊 / 群」两组 id 存在的原因。

## 4. 配置

### 4.1 Source 配置（`z.strict()`）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `appId` | 空 | QQ 开放平台机器人 AppID；为空时 Source 为 `paused`，不连接 |
| `appSecret` | 空 | 机器人 AppSecret，保存在本机 0600 的 Superagent 状态库；不写进仓库、不进日志、不回显 |
| `directMessages` | `true` | 是否接收单聊 |
| `groups` | `true` | 是否接收群里 @ 机器人的消息 |
| `markdown` | `false` | 回复是否以 Markdown（`msg_type=2`）发送；需要机器人**已开通** QQ 开放平台的 markdown 权限，未开通时开启会让发送被拒（实现会降级为纯文本并上报错误，见第 10 节） |
| `maxChars` | `1500` | 一条回复的最大字符数，超出的回复按段落/句子切成多条依次发送 |
| `replyWindowMs` | `0` | 被动回复窗口；`0` 跟随 QQ 平台窗口（约 5 分钟） |

配置是严格的：未知字段会被拒绝，所以旧版本多写的字段需要先删掉。

### 4.2 策略

```json
{
  "qq": {
    "allowed": [
      { "id": "<QQ openid>", "name": "<备注名>" }
    ],
    "admission": {}
  }
}
```

- 只有 `allowed` 里的 openid 能发起明确工作：群里 @ 机器人，或给机器人发单聊消息；
- 准入表两行：`group`（仅 @）、`direct`（按 `directMessages`）；
- 未在名单里的人：单聊与群 @ 默认被拒（`not_a_member`），可在准入表里按行放宽为 inferred；
- 另一个机器人发来的消息永远是 `not_human`，即使它出现在 `allowed` 里也一样；
- **反向证据**：`tests/qq.spec.ts` 覆盖「清空 `allowed` 后，同一条单聊消息通过同一条 Gate 被拒」以及「名单里有发送者时才被接受」两条断言。

### 4.3 执行环境变量

| 变量 | 值 |
| --- | --- |
| `DSH_SUPERAGENT_QQ_CHAT` | 触发工单的会话：群 openid，单聊为对方 openid |
| `DSH_SUPERAGENT_QQ_ACCOUNT` | 触发工单的 QQ openid |

不是来自 QQ 的工单，这两个变量都是空字符串。

## 5. 实现要点

### 5.1 SDK 适配器

`sdkQqBot()` 把 `QQBot` 收窄成一个很小的 `QqBot` 接口（`connect` / `disconnect` / `onMessage` / `onConnection` / `onError` / `sendText` / `sendMedia`）：

- 认证与 token 刷新由 SDK 完成（`tokenPrefetch: 'sync'`，凭证错误立即以 `error` 健康暴露，不会静默挂住）；
- 重连为无限预算（`maxAttempts: Infinity`），由 SDK 指数退避并 RESUME 上一段会话；
- 日志使用静默 logger：AppSecret 不进日志，状态只通过 `SourceContext.report('qq', ...)` 暴露；
- `start()` 在连接结束时才 resolve，因此适配器只上报它的 rejection，不阻塞 runner。

因为接口很小，测试可以注入假 bot，不必启动真实 WebSocket；需要验证真实协议时，测试用本地 HTTP（token + `/gateway`）加本地 WebSocket 假网关跑完整握手。

### 5.2 入站映射

`qqTrigger(message)` 读取这棵经过收窄的结构：

- `messageId` → Trigger id，去重依据；
- `kind`（`c2c` / `group`）→ 会话类型与 Thread；`group` 缺 `groupOpenid` 直接丢弃；`guild` / `dm` 首期不支持，直接丢弃；
- `author.id` / `author.name` / `author.isBot` → actor 与 `human`；
- `content`、`attachments[]`、`mentions[]` → 正文、媒体标记、`addressed`；
- `timestamp` → `at`（规范化为 ISO）；
- `replyTarget` 不参与 Trigger，回复目标由 `kind` + `groupOpenid` / `author.id` 重建，避免把 SDK 的内部结构写进库。

附件在 Trigger 入库前下载：

- 图片：按魔数校验 PNG/JPEG/WebP/GIF，限制 20MB，写入 `<stateDir>/qq-media/<msgId>/img_qq_N.<ext>`（目录 0700、文件 0600），正文保留 `[图片] img_qq_N`；评估阶段 `threadContext.image` 通过附件服务交给支持图片输入的模型（模型不支持图片时明确报错，而不是假装看过）；
- 文件：写入同目录，正文变为 `[文件] 名称（已保存：绝对路径）`，由执行器的文件工具读取；
- 语音：QQ 只给转写文本，正文为 `[语音] <转写>`；没有转写时为 `[语音消息，QQ 未提供转写文本]`；
- 下载失败（URL 过期、超限、类型不支持）时标记变为 `[图片不可用]` / `[文件不可用]`，消息本身不丢。

### 5.3 回复

`sendQqReply()` 按以下顺序决策：

1. **幂等**：按 `OutboundMessage.id` 记发送过的消息，outbox 重试时不会重复发送；
2. **被动回复**：该 `msgId` 在本进程内被读到过、且仍在窗口内（`replyWindowMs` 或平台默认约 5 分钟）→ 带 `msg_id` 发送，回复挂在原消息下。QQ 对一条消息最多接受 5 条被动回复，长回复的第 6 块起改走主动消息；
3. **主动消息**：窗口外、进程重启后（本进程没见过该 `msgId`）、或被动回复失败 → 不带 `msg_id` 发送。QQ 对主动消息有单独的权限与频次限制：被平台拒绝时 **如实抛出并把 `qq` 健康置为 `error`**，由 outbox 记录失败，不会假装已回复；
4. **切块**：正文按 `maxChars` 切成多条依次发送，切点在段落或句子边界，超长单句按字符切；
5. **出站媒体**：正文里指向本机绝对路径的 Markdown 链接（图片或文件）上传后作为媒体消息发送，链接从正文移除；读不到或超限的路径原样留在正文里（图片 10MB、文件 20MB 上限）；
6. **目标消失**：单聊没有 openid、群没有 group openid 时返回 `'gone'`，outbox 记为 `channelGone`。

`link()` 返回空 `url` 与人可读标签：QQ 没有稳定的消息深链，但带有对应 Trigger 的 `triggerId`，面板可以跳到 Trigger 详情。

### 5.4 生命周期与健康

`startQq()`：

1. 校验 `appId` / `appSecret`，缺失时 `qq` 健康为 `paused`，不建立连接；
2. 注册连接态、错误、消息回调；
3. 收到消息后串行处理（`chain`），保证评估看到的顺序与到达顺序一致：先下载附件，再 `ctx.receive`；
4. 进程内按 Trigger id 去重（Store 仍会按 id 兜底）；
5. 中止时断连、等待消息链结束、清空活动连接与被动回复缓存。

`watchQq()` 每 3 秒重读配置：`appId` / `appSecret` 变化会停掉旧连接、起新连接；Source 关闭（配置消失）会停连接并把健康置 `paused`，不需要重启进程。

健康条目 `qq` 与连接态的映射：

| SDK `ConnectionState` | 健康 |
| --- | --- |
| `connecting` / `resuming` | `starting` |
| `connected` | `ready` |
| `disconnected` | `error`（带 detail） |
| `idle`（尚未 start / 已 stop） | `starting` |

`paused` 保留给「Source 关闭」和「凭证缺失」两种情况。

### 5.5 支持情况

入站：

| 类型 | 接收 | 进入评估的形式 |
| --- | --- | --- |
| 单聊（`C2C_MESSAGE_CREATE`） | ✅ | 文本 + 媒体标记，Thread `direct:<openid>` |
| 群 @（`GROUP_AT_MESSAGE_CREATE`） | ✅ | 文本 + 媒体标记，Thread `group:<group_openid>` |
| 群未 @（`GROUP_MESSAGE_CREATE`） | ⚠️ | 仍会形成 Trigger 但 `addressed` 为空，默认在准入层被拒（不建单） |
| 图片 | ✅ | 下载落盘 + `[图片] img_qq_N` + 模型附件 |
| 文件 | ✅ | 下载落盘 + `[文件] 名称（已保存：路径）` |
| 语音 | ✅ | QQ 转写文本；无转写时显式标记 |
| 引用/回复、贴纸、频道（guild）、私信（dm） | ❌ | 首期不做；`guild` / `dm` 的消息直接丢弃 |

出站：

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| 纯文本（被动回复） | ✅ | 窗口内带 `msg_id` |
| 纯文本（主动消息） | ⚠️ | 走开放平台主动消息接口；机器人没有主动消息权限时如实失败并记健康 |
| 图片 / 文件 | ✅ | 正文里的本地绝对路径 Markdown 链接，上传后发送 |
| Markdown 富文本 | ✅（需权限） | 面板开关 `markdown` 打开后按 `msg_type=2` 发送；机器人未开通 markdown 权限时发送被拒，实现降级为纯文本并记健康（第 10 节） |
| 流式输出、贴纸、语音合成 | ❌ | 本 agent 没有对应产出，明确不做 |

## 6. 接入步骤

### 6.1 准备机器人

1. 在 QQ 开放平台创建机器人，拿到 `AppID` 与 `AppSecret`；
2. 确认这个 AppID 当前**没有**被别的客户端占用（见第 8 节）；
3. 在开放平台开启所需的沙箱/频道能力，并把测试账号加入体验名单。

### 6.2 启用 Source

```bash
cd /data/workspace/dsh-superagent
pnpm install          # 首次安装 QQ SDK
pnpm build
```

1. 在 bundle 的 `cordis.patch.yml` 里把 `dsh-superagent-qq` 这一行的 `disabled` 去掉（默认是关闭的）：

   ```yaml
   - id: dsh-superagent-qq
     name: dsh-superagent/qq-watch
   ```

2. 重启 DSH 进程/插件；
3. 在 Superagent 面板的 Source 设置里填写 `appId` 与 `appSecret`，保存。

### 6.3 验证

- 面板 Source 页 `qq` 显示「已连接」（`ready`）；
- 用手机 QQ 给机器人发一句话：应出现 Trigger（id 形如 `qq:<messageId>`），并可建单；
- 群里 @ 机器人发一句：应建单；不 @ 的同群消息不应建单；
- 停掉网络或让连接断开：健康应变为 `error`，恢复后回到 `ready`。

## 7. 验证记录

本实现已执行的检查：

```bash
cd /data/workspace/dsh-superagent
pnpm typecheck
pnpm exec vitest run tests/qq.spec.ts tests/qq-live.spec.ts
pnpm test
```

`tests/qq.spec.ts`（18 个用例）覆盖：

- 配置 schema 的默认值、未知字段拒绝、面板字段与 `qq` 健康条目；
- 单聊/群 @ 的 Trigger 映射、@ 占位符清理、Attachment 标记、语音转写兜底；
- 未 @ 的群消息 `addressed` 为空、`isBot` 消息 `human: false`；
- 同一 `messageId` 两次生成同一 Trigger id；同一会话的不同消息聚合到同一 Thread（含 `qq:direct:` / `qq:group:` 两组 id）；
- 不支持的消息类型（`guild` / `dm`）、缺 group openid、空正文被丢弃；
- `scope()` 与准入表两行、`channel.allowed`、`channel.link`、执行环境变量、线程上下文与图片 key；
- 回复切块：长文按上限切成多条、段落打包、超长单句按字符切；
- **反向证据**：清空 `allowed` 后同一条单聊消息被 Gate 拒绝（`not_a_member`），名单里有时被接受（`explicit`）；未 @ 的群消息被拒（`no_mention`）；`isBot` 消息被拒（`not_human`）。

`tests/qq-live.spec.ts`（15 个用例）覆盖：

- 5 种连接态到健康态的映射；
- runner：建连、健康上报、同一消息只入库一次、`active` → `starting`、停止后不再入库、断连；
- 缺凭证时 `paused`，SDK 错误进入 `error`；
- 入站图片在入库前落盘、下载失败标记为不可用、图片作为附件读取、未知 key 被拒；
- 回复：窗口内被动回复带 `msg_id`、进程重启后（未知 `msgId`）走主动消息、`replyWindowMs` 覆盖平台窗口、按 `maxChars` 切块、同一 `id` 不重发、每条消息最多 5 条被动回复（其余走主动）、本地图片上传、主动消息被拒时报错并记健康、无目标返回 `gone`、群聊发到 group openid；
- **真实 SDK 往返**：本地假网关（`POST /app/getAppAccessToken`、`GET /gateway`、WebSocket HELLO/IDENTIFY/READY）收到一条 `C2C_MESSAGE_CREATE` → 生成 `qq:msg-1` Trigger → 出站恰好一次 `POST /v2/users/<openid>/messages`（带 `msg_id`、`msg_type: 0`、`msg_seq`）；凭证被拒时上报 `error` 而不是挂住。

未执行（见第 8 节）：用真实机器人做线上连通（P3）。

## 8. 已知限制与未验证项

1. **AppID 必须独占**：同一个 AppID 只允许一条长连接。若另一个进程（例如另一个 profile 的 QQ 机器人插件）也在用同一 AppID，两条连接会互相踢、消息会重复或丢失。启用前请确认归属，或为 superagent 单独申请一个机器人。
2. **主动消息需要权限**：窗口外的回复改走开放平台主动消息接口；机器人没有该权限时发送会失败。实现不会伪装成功：健康置 `error`，outbox 记录失败。
3. **未 @ 的群消息不建 Thread 上下文**：这类消息仍会形成 Trigger，但 `scope().observed` 为 `false`，默认在准入层被拒，因此不会先记进 Thread 等后续 @ 时被看见（实施方案 §5.5 曾倾向「记进 Thread 不建单」，实现选择了与 WeCom 一致的准入路径；如需该行为，要把 `scope()` 的 `observed` 打开并在准入表里为 `unlistedUnaddressed` 选择 `inferred`）。
4. **首期不做**：引用消息的可视化引用块、贴纸、频道（guild）与私信（dm）场景、流式输出、语音合成。
5. **部分验证（2026-12-10）**：真实连通已达成——机器人 `state=ready`、`Connected to QQ`，手机 QQ 的 `/md` 与配对相关回复均送达；**工单路径**（派活 → 建单 → 执行 → 回复）与「断开后健康变 `error`」仍未实测，步骤见 6.3 节。
6. **Markdown 出站**：开关、降级与 `/md` 的实现细节见第 10 节；真实机器人的 markdown 权限与表格渲染、以及无权限时平台返回的错误原文同样未实测（第 10.7 节）。

## 9. 配对码与命令

面板侧负责生成配对码，QQ 侧负责校验并把人写进 Policy。两者共用一份 KV 记录，因此这一段是面板与 Source 之间的契约。

### 9.1 配对码（自助入名单）

未在名单里的人先在面板点「生成配对码」，然后把 8 位码发给机器人：

- **格式**：8 位大写字母或数字，面板展示为 `XXXX-XXXX`；用户发送时带不带连字符、大小写混写、前后有空格都接受（全角连字符 `－` 也接受）。
- **有效期**：10 分钟（`PAIRING_TTL_MS`）。
- **一次性**：绑定成功后立即在该记录上写 `usedAt`，再发同一个码只会得到「这个配对码已失效，请在面板重新生成」。
- **KV 键与结构**（`src/sources/qq-pair.ts`，面板写入同一键）：

  | 项 | 取值 |
  | --- | --- |
  | 键 | `qq-pair`（`PAIRING = record<QqPairing>('qq-pair')`） |
  | 值 | 一个 JSON 对象 `{ code, createdAt, expiresAt, usedAt? }` |
  | `code` | 8 位大写字母或数字，**不含**展示用的连字符 |
  | `createdAt` / `expiresAt` | ISO 8601；`expiresAt = createdAt + 10 分钟` |
  | `usedAt` | 可选；存在的码不再绑定任何人，但保留到面板下一次生成 |

  面板生成时直接复用 `newPairing()`（或自行生成同形状记录）并写入该键；QQ Source 在每条入站消息上读它。

流程（拦截点在 `ctx.receive` **之前**，见 9.3）：

| 收到的文本 | 行为 | 回复 |
| --- | --- | --- |
| 命中且未过期（`match`） | `ctx.policy.enroll('qq', { id: author.id, name: author.name })`，写 `usedAt`，**不建 Trigger** | 已把你加入名单，现在可以直接派活了 |
| 命中但已过期 / 已被用（`expired` / `used`） | 不建 Trigger，不写名单 | 这个配对码已失效，请在面板重新生成 |
| 不命中（`none`） | 照常 `ctx.receive(trigger)` | 由评估/工单流程决定 |

补充规则：

- 码只在**整条消息**就是那个码时命中；`配对口令 ABCD-2345` 这种带上下文的消息不视为配对，避免正文里恰好出现的 8 位串被当成凭证。
- 机器人发的消息（`human: false`）不走配对与命令，防止自回环。
- `enroll` 失败时回「加入名单失败，请稍后再试」，`qq` 健康置 `error`，并且**不**标记 `usedAt`，用户可以再试一次。

### 9.2 四个消息命令

只对**已在名单里**的发送者生效（名单取自 `ctx.policy.allowed('qq')`）；不在名单里回「你不在名单里，请先在面板生成配对码」。命令一律**不建 Trigger**。

| 命令 | 作用 | 回复 |
| --- | --- | --- |
| `/status` | 列出**本会话 Thread** 相关的未结束工单：id 前 8 位、标题、状态、最近更新时间（`MM-DD HH:mm`，部署本机时钟），按更新时间倒序 | 有：`进行中的工单 N 个：` + 每行 `• <id8> <标题> · <状态> · 更新 <时间>`；没有：`当前没有进行中的工单` |
| `/stop` | 对本会话每个未结束工单调用 `ctx.tickets.stop(id, 'stopped from QQ')` | `已停止 <id8>[、<id8>]`；没有：`没有可停止的工单` |
| `/retry` | 按更新时间从新到旧，对本会话的工单逐个尝试 `ctx.tickets.retry(id)`，第一个被引擎接受的即成功 | `已重试 <id8>`；全部被拒：`没有可重试的工单` |
| `/md` | Markdown 出站自检：开关打开时回一条固定样例（标题、加粗/斜体、列表、行内代码、表格），开关关闭时只回提示 | 开启：样例 Markdown 原文；关闭：`Markdown 未开启：请在面板打开 QQ Source 的 Markdown 开关（需机器人已开通权限）` |

识别规则：忽略大小写，允许中文全角斜杠 `／`，命令后可带参数（参数被忽略）；`status`、`/stat`、`/statuses` 都不算命令，仍按普通消息进入 `ctx.receive`。

「本会话 Thread」= 当前消息的 channel thread（`qq:direct:<openid>` / `qq:group:<groupopenid>`），命中以下任一即算相关：Thread 的 `subscriptions` 里有该工单（已结束的工单也保留订阅，`/retry` 靠它找到），或工单的 `channels` 里有同一 thread。

`/retry` 的语义与面板重试一致：引擎只重试「未结束且执行器最近一次报告为 failed/blocked（或向执行器送达输入失败）」的工单，所以「最近结束」按**该会话最近可重试的工单**解释；被引擎拒绝的工单（如已 `stopped` 的）不会产生副作用，直接尝试下一个。

### 9.3 实现位置

| 位置 | 内容 |
| --- | --- |
| `src/sources/qq-pair.ts` | 配对码类型与 KV 键、生成/格式化/解析/校验/消费纯函数，命令解析、工单与会话关联、状态与时间格式化，以及入口 `handleQqControl(ctx, trigger)` |
| `src/sources/qq-live.ts` `startQq()` 的消息链 | `qqTrigger()` 映射之后、`prepareQqMedia()` / `ctx.receive()` 之前调用 `handleQqControl()`；返回 `true` 表示已在本层答复，记入去重集合后直接返回，不下载附件、不建 Trigger |
| `tests/qq-pair.spec.ts` | 生成格式、TTL 边界、大小写/连字符/空格容错、一次性、KV 往返（真实 `Store` 关闭后重开）、绑定的四条分支 |
| `tests/qq-command.spec.ts` | 命令解析、名单门禁、`/status` `/stop` `/retry` 各分支（假 ctx 记录 `notify` 与 `stop`/`retry`），以及 runner 层的拦截（配对成功不产生 Trigger、`/status` 不产生 Trigger、普通消息照常入库） |

回复统一走 `ctx.notify({ id: 'qq-cmd:<messageId>', channel: <该消息的 ChannelRef>, text, kind: 'reply' })`：id 由消息 id 决定，网关重放（RESUME）同一条消息时 outbox 按 id 去重，不会答两遍。

拦截放在 runner 而不是 `qq.ts` 的 watch 循环：那里已经有串行化的消息链、`seen` 去重、`observeQqMessage`（决定能否被动回复）和 `ctx.receive` 的唯一致命路径，配对/命令在同一个链上按到达顺序处理，不需要另建状态机，也不会与附件落盘、Trigger 入库抢时序。

### 9.4 验证记录（本次）

```bash
pnpm vitest run tests/qq-pair.spec.ts tests/qq-command.spec.ts tests/qq.spec.ts tests/qq-live.spec.ts   # 61 passed, exit 0
pnpm typecheck                                                                                          # exit 0
```

`tests/qq-pair.spec.ts`（13 个用例）：生成格式与确定性随机、10 分钟 TTL、解析容错（连字符/空格/小写/全角连字符/嵌入句子不命中）、`none/match/expired/used` 分类、TTL 边界、消费后二次发送、真实 SQLite 的 KV 往返、以及绑定成功/已过期/不命中/机器人/保存失败的五个分支。

`tests/qq-command.spec.ts`（15 个用例）：三个命令的解析与拒绝、不在名单时的统一拒绝、`/status` 过滤与排序与无工单、`/stop` 的逐个停止与理由、`/retry` 的跳过不可重试与全拒、状态行与时间格式，以及 runner 层拦截的两条端到端断言。

### 9.5 已知限制

1. 同一时刻只有**一个**有效配对码（单条 KV 记录）：面板重新生成会覆盖旧码，旧码不再被识别为「已失效」，而会被当成普通消息（不会误绑定）。
2. 配对码只认整条消息；面板 UI 若把码和说明文字一起展示，用户需要只发码本身。
3. 命令回复的工单状态取自最近一次 Assignment 的报告（进行中/等待回复/受阻/失败/已结束等），不是面板级的完整状态机展示。
4. 部分验证（2026-12-10）：命令与 Markdown 路径已在真实机器人上送达（`/md`、开关关闭时的提示均到手机 QQ）；**配对码**（面板生成 → 手机发码 → 自动入名单）仍未在真实链路走通一次。

## 10. Markdown 出站

### 10.1 能力来源

Markdown 是 QQ 开放平台的**消息类型**，不是渲染层的装饰：纯文本是 `msg_type=0`，Markdown 是 `msg_type=2`（报文里是 `markdown: { content }` 而不是 `content`）。所以它由 SDK 的两个能力决定：

| 位置 | 取值 | 作用 |
| --- | --- | --- |
| `new QQBot({ markdownSupport })` | `credentials.markdown === true` | 「机器人是否具备 Markdown 权限」，SDK 默认 `false`；它会改变 `sendText` 的自动选择 |
| `bot.sendMarkdown(target, content)` | 出站走这条 | 明确发 `msg_type=2` |
| `bot.send({ target, msgType, content })` | 降级走这条 | 明确发 `msg_type=0`（见 10.3） |

`src/sources/qq-live.ts` 的窄接口 `QqBot` 相应新增 `sendMarkdown?(target, content)`；它是**可选**成员，与 `sendMedia?` 同一种写法，既让 SDK 适配器实现它，也让既有测试里的假 bot 不必跟着改。

### 10.2 权限前提

- 机器人必须在 QQ 开放平台**开通 markdown 权限**，否则 `msg_type=2` 会被平台拒绝（典型是 400 / 无权限），回复发不出去。
- 因此 `markdown` 默认 `false`：没开通权限的机器人保持默认即可，行为与之前完全一致（纯文本 `msg_type=0`）。
- `markdown` 是 SDK 的**构造参数**，改开关等于换一种连接方式，所以 `sameQqConfig()` 把它纳入比较：面板上切换开关后，watch 循环会在下一个 tick（3 秒）断开重连，不需要重启进程。

### 10.3 出站与降级

`sendQqReply()` 的结构未变：先按 `maxChars` 切块，再逐块走「窗口内被动回复（带 `msg_id`）→ 失败或窗口外改主动消息」的既有分支。差异只在**单块怎么发**：

```text
for each chunk:
  markdown 开:
    try  sendMarkdown(target, chunk)      # msg_type=2
    fail → report health error            # 「Markdown 被拒，已降级为纯文本：<错误摘要>」
         → sendText(target, chunk)        # 同一块改纯文本，回复不丢
  markdown 关:
    sendText(target, chunk)               # 与之前完全一致
```

降级的三条判定：

1. **逐块降级**：一块被拒只影响这一块，其它块仍按 Markdown 尝试；长回复被切成 8 块就最多 8 条错误记录。
2. **降级后仍算被动回复**：被动分支里 markdown 失败、纯文本成功时，这块仍计入 QQ 的「一条消息最多 5 条被动回复」额度，不会因为先失败一次就白白消耗或提前转主动。
3. **不吞失败**：`sendMarkdown` 的错误一律上报 `qq` 健康 `error`，`detail` 为 `Markdown 被拒，已降级为纯文本：<错误摘要>`；若降级后的纯文本也发送失败，则仍按原有主动消息失败路径上报并抛出，由 outbox 记录失败——不伪装成功。

加粗注意点（实现依据）：SDK 的 `sendText` 在 `markdownSupport: true` 时会**自动改发 `msg_type=2`**（`buildMessageBody` / `buildProactiveBody`）。若降级直接调 `bot.sendText`，等于再发一次 Markdown，降级就是空操作。因此适配器在 `markdown` 打开时把 `sendText` 实现为显式纯文本（`bot.send({ msgType: MsgType.TEXT, content })`），这样：

- 「降级」在协议层真的是 `msg_type=0`，与未开权限时的报文一致；
- `markdown` 关闭时仍原样调用 `bot.sendText`，报文与改造前逐字段相同（有 `msg_id` 时 `msg_seq` 仍由 SDK 生成）。

### 10.4 `/md` 用法

名单内的人给机器人发 `/md`（也接受全角 `／MD`、后面带参数），用来确认「这台机器人到底渲染成什么样」：

- **开关关闭**：只回一句提示，不发样例——否则样例里的 `**`、`|` 会原样出现，反而误导。
  `Markdown 未开启：请在面板打开 QQ Source 的 Markdown 开关（需机器人已开通权限）`
- **开关打开**：回一条固定样例，原样如下（一级标题、二级标题、加粗/斜体、有序与无序列表、行内代码、表格）：

```markdown
# Markdown 渲染自检

## 二级标题

这段是**加粗**、*斜体*，行内代码写作 `pnpm typecheck`。

1. 有序列表第一项
2. 有序列表第二项

- 无序列表项

| 项目 | 期望效果 |
| --- | --- |
| 表格 | 已实测渲染为真表格（2026-12-10，`/md`） |
| 降级 | 无权限时自动改发纯文本 |
```

- 回复同样走 `ctx.notify({ id: 'qq-cmd:<messageId>', ... })`，网关重放同一条消息时 outbox 按 id 去重，不会答两遍；`/md` 不建 Trigger。
- 样例走的是普通出站路径（`sendQqReply`），所以它同时验证 Markdown 发送与降级：如果机器人没有权限，用户会看到纯文本样例 + 健康里的降级错误，而不是消息丢失。

**表格是这条命令的重点**：QQ 的 markdown 渲染并不承诺支持表格，同一份 markdown 在手机 QQ 上可能显示为对齐的表格，也可能显示成带 `|` 的纯文本行。是否渲染只能实测，代码不做任何「表格一定好看」的假设。

### 10.5 实现位置

| 位置 | 内容 |
| --- | --- |
| `src/sources/qq.ts` | `QqConfigSchema.markdown`（默认 `false`）与面板开关字段（位于 `directMessages`/`groups` 之后、`maxChars` 之前） |
| `src/sources/qq-live.ts` | `QqCredentials.markdown`、`sdkQqBot()` 的 `markdownSupport` 与 `sendMarkdown` / 纯文本 `sendText`、`sendQqReply()` 的逐块降级与上报、`sameQqConfig()` 的开关比较 |
| `src/sources/qq-pair.ts` | `parseQqCommand()` 识别 `md`、`QQ_MD_SAMPLE` / `QQ_MD_OFF`、`handleQqControl()` 的分支 |
| `tests/qq-markdown.spec.ts` | 开关默认与面板字段位置、切开关触发重连、`markdown` 关/开两条出站路径、逐块降级与错误 detail、降级块仍算被动回复、markdown 模式下切块、`/md` 的三条分支（关闭提示、开启样例、非名单拒绝），以及真实 SDK 对假平台的两条报文断言（`msg_type=2` 与降级后 `msg_type=0`） |

### 10.6 验证记录（本次）

```bash
pnpm vitest run tests/qq-markdown.spec.ts tests/qq.spec.ts tests/qq-live.spec.ts tests/qq-pair.spec.ts tests/qq-command.spec.ts
# 5 files / 75 tests passed, exit 0
pnpm typecheck
# exit 0
```

`tests/qq-markdown.spec.ts`（14 个用例）：

- 配置：默认 `false`、面板字段位置（`groups` 之后、`maxChars` 之前）、中英文提示都写明权限前提；`sameQqConfig` 在开关变化时判为「需要重连」。
- 出站：`markdown:false` 只走 `sendText`（即使客户端支持 Markdown）；`markdown:true` 走 `sendMarkdown` 且保留被动 `msg_id`；`sendMarkdown` 抛错时同一块改 `sendText` 并通过，健康 detail 为 `Markdown 被拒，已降级为纯文本：<错误摘要>`；8 块全被拒时 8 块都降级、其中 5 条仍是被动、上报 8 条错误；`maxChars` 切块在 Markdown 模式下不变；纯文本也失败时仍上报主动消息失败并抛出。
- 命令：`parseQqCommand('/md' | '／MD' | '/md 现在')` 命中、`/markdown` 与裸 `md` 不命中；开关关闭回提示且不发样例、开启回样例（校验标题、加粗/斜体、行内代码、两种列表与 4 行表格）、非名单发送者被统一拒绝。
- 真实 SDK 对假平台：`markdown:true` 时出站报文为 `msg_type: 2` + `markdown.content` 且没有 `content` 字段；同一客户端上 `sendText` 的报文为 `msg_type: 0` + `content` 且没有 `markdown` 字段——即降级在协议层是真正的纯文本。

### 10.7 未验证项

1. **真实机器人的 Markdown 权限与渲染**（P3）：没有可用 AppID，未在手机 QQ 上实测标题、列表与表格的真实渲染结果；`/md` 命令就是为这一步准备的现场自检。
2. **无权限时的真实错误报文**：降级路径按「`sendMarkdown` 抛错」建模（本地假 bot 抛错、真实 SDK 只验证了成功路径的报文），未用无 markdown 权限的机器人触发平台侧 400 来核对错误摘要的原文。
3. **主动消息 + 纯文本降级的报文细节**：适配器在 `markdown` 打开时用 `bot.send({ msgType: 0, content })` 发纯文本，SDK 会为它补 `msg_seq`（被动回复与 SDK 原生纯文本一致；窗口外的主动消息会多带一个 `msg_seq: 1`，原生 `sendText` 的主动报文没有这个字段）。平台是否接受这个多出来的字段未实测；如被拒，改法是保留 `bot.sendText` 并在适配器里单独实现无 `msg_seq` 的纯文本发送。
