# yi-wechat

把 Yi 的 `agent.omp` 输出转发到微信,并把收到的微信消息发布回 Yi;文本消息还会再发一条 `agent.run` 触发 omp,形成微信 ↔ omp 的闭环。基于
[corespeed-io/wechatbot](https://github.com/corespeed-io/wechatbot) 的
`@wechatbot/wechatbot` iLink SDK。

```
微信用户 ──消息──▶ yi-wechat ──(agent.run, 按用户派生 session)──▶ yi-omp-agent
   ▲                                                                    │
   └──────────────(agent.omp)──────────── yi-wechat ◀──────────────────┘
```

单文件 Bun 脚本,`make` 会把它编译成独立的 `yi-wechat` 二进制(依赖已打包,
运行时不需要 node_modules)。微信登录是扫码一次、凭据持久化在
`~/.wechatbot/`;重启免扫码。

## 前提

- 构建需要 Bun(≥ 1.1)和能访问 npm registry 的网络。
- 需要你的微信能扫码绑定 iLink Bot;首次登录必须在终端里做一次。

## 构建与安装

```sh
bun install       # 或 make 会自动跑
make              # bun build --compile -> ./yi-wechat
make install      # ~/.local/bin/yi-wechat + systemd user unit
```

## 首次登录(扫码)

```sh
yi-wechat login           # 打印二维码,微信扫码
yi-wechat login --force   # 忽略已有凭据,重新绑定
```

二维码会直接画在终端里;`~/.wechatbot/credentials.json`、`context_tokens.json`
等由 SDK 维护(目录权限 0700)。如果服务在未登录时启动,会明确报
`no WeChat credentials ... run 'yi-wechat login' first` 后退出。

## 初始化

```sh
yi-wechat init
```

依次配置总线(写入 `~/.config/yi/bus.conf`)、消费者、订阅类型、默认收件人、
凭据目录、收到消息的类型、转发前缀,最后可选部署为 systemd user 服务。

默认值:

| 键 | 默认 | 说明 |
|---|---|---|
| `consumer` | `yi-wechat` | Yi 消费者名 |
| `types` | `agent.omp` | 精确订阅;成功和失败都是这个类型 |
| `source` | `wechat` | 发布收到的微信消息时的来源 |
| `incoming_type` | `wechat.received` | 收到微信消息发布成什么类型 |
| `trigger_type` | `agent.run` | 收到文本消息时再发一条这个类型触发 omp;留空关闭 |
| `target` | 空 | 默认收件人;空则用最近一个发消息的人 |
| `storage_dir` | `~/.wechatbot` | SDK 凭据与 context_token |
| `prefix` | 空 | 转发文本前缀 |
| `poll_timeout` | `25` | Yi 长轮询秒数 |
| `skip_history` | `true` | 新建消费者时先 ack 掉历史 `agent.omp`,避免把旧输出全发到微信 |
| `dry_run` | `false` | 只写日志、不连微信,便于测试 |

示例:

```ini
consumer = yi-wechat
types = agent.omp
source = wechat
incoming_type = wechat.received
trigger_type = agent.run
target =
storage_dir = ~/.wechatbot
prefix =
poll_timeout = 25
skip_history = true
dry_run = false
```

## 运行

```sh
yi-wechat              # 常驻:登录(已有凭据)+ 微信轮询 + Yi 转发
yi-wechat --check      # 打印配置(令牌隐藏)、凭据是否存在
systemctl --user enable --now yi-wechat
journalctl --user -u yi-wechat -f
```

没有常驻登录时需要 `loginctl enable-linger <user>`。

### 转发规则

- 每条 `agent.omp` 事件取 `data.text`(没有则 `data.output`),发送给
  `target`,或最近一个给 bot 发消息的用户。
- 发送成功才 ack 原事件。发送失败(常见原因:超过 24 小时窗口、没有
  context_token、被微信限流)**记日志后仍然 ack**,避免无限重试把队列卡住。
- `skip_history = true` 时,首次注册会先把已有的 `agent.omp` 事件逐条 ack
  跳过,不会把历史输出补发到微信。
- 收到微信消息时:更新默认收件人(持久化到
  `~/.local/state/yi-wechat/target`),把消息发布成
  `wechat.received`(data 带 `text`、`user_id`、`message_id`、
  `content_type`、`raw_text`),并在 `trigger_type` 非空、消息是文本时
  再发布一条 `agent.run` 触发 omp。
- `agent.run` 带 `data.session`:由微信 `user_id` 哈希出的稳定小写 UUID,
  所以同一个微信用户和 omp 的对话会连续;omp 的结果以 `agent.omp` 回来,
  再被转发给微信。转发出去的消息不会被当成新输入,不会形成无限循环。
- 图片/文件/语音只记录 `wechat.received`,不触发 omp(第一版只处理文本)。

### 微信侧限制

iLink Bot 只能在用户最近一次发消息后的 **24 小时**内主动发消息,且用户不说话
时能发的条数有限;不支持群聊,不能发语音条,文本按 Markdown 渲染。这些是微信
协议限制,SDK 无法绕过。因此这个桥更适合“用户先说话,agent 回复”的节奏;
纯单向推送会很快触发送达限制。

## 测试

没有微信凭据时可以用 dry-run 验证 Yi 侧:

```ini
dry_run = true
target = test-user
```

```sh
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"01TESTWECHAT0000000000000000","source":"cli",
       "types":["agent.omp"],"time":"2026-12-08T12:00:00Z",
       "data":{"text":"hello from omp","status":"ok"}}' \
  http://127.0.0.1:9092/events
# 守护进程日志里应出现 dry-run: would send to test-user: hello from omp
```

真实收发测试:先用微信给 bot 发一句话(建立 context),再发布一条
`agent.omp`,微信应收到对应文本。

## 安全

- `~/.wechatbot/` 里是微信 bot 凭据,权限 `0700`/`0600`,不要提交到仓库。
- 这个桥会把 `agent.omp` 的输出(可能包含代码、路径、模型回复)发到微信;
  只在你信任的微信账号/网络里运行。
