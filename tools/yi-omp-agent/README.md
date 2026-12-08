# yi-omp-agent

把 Yi 事件总线接到 [oh-my-pi (omp)](https://github.com/badlogic/pi) 编码代理上:
消费 `agent.*` 事件里的指令,调用 `omp`,再把输出发布回总线。

```
Yi  ──(agent.*)──▶  yi-omp-agent  ──▶  omp --print ...
 ^                       │
 └──── agent.omp ◀───────┘
```

单文件 **Python 3**(只用标准库),不需要编译,适合没有 C 开发头文件的机器。
消费者和生产者一体,一次只处理一条事件。

## 前提

`omp` 自己要先能工作:配好模型/登录或 API key,否则会返回
`No default model selected`。用 `omp login`、环境变量 API key 或
`omp --model ...` 配置好之后,这个工具才有意义。

## 事件约定

请求(任何 `types` 命中订阅的事件):

```json
{
  "id": "…",
  "source": "web",
  "types": ["agent.run"],
  "time": "2026-12-08T12:00:00Z",
  "data": {
    "text": "用一句话总结今天的待办",
    "session": "11111111-1111-4111-8111-111111111111"
  }
}
```

指令字段依次尝试 `data.text`、`data.prompt`、`data.instruction`。
`data.session` 可省略,优先级:请求 `session` > 配置 `session` > 不指定
(每次 `--no-session`)。omp 的 `--session-id` 只接受**小写 UUID**;不符合会
发错误事件。会话作用域是配置的 `workdir`。

成功结果:

```json
{
  "source": "omp-agent",
  "types": ["agent.omp"],
  "data": {
    "text": "用一句话总结今天的待办 → …",
    "request_id": "…",
    "request_source": "web",
    "request_types": ["agent.run"],
    "prompt": "用一句话总结今天的待办",
    "output": "…",
    "exit_code": 0,
    "duration_ms": 2345,
    "truncated": false,
    "session": "11111111-1111-4111-8111-111111111111",
    "session_source": "request",
    "status": "ok"
  }
}
```

失败(非零退出、超时、命令不存在)同样发 `agent.omp`,但 `status` 为 `error`,`data` 里带
`error`、`stderr`、`exit_code`、`duration_ms`、`timed_out`;同样带
`session` / `session_source`。

- 结果 `id` 由 `source + type + 请求 id` 派生,重投时 Yi 会去重。
- 发布成功才 ack 原事件;发布失败会 nack。
- `result_type` / `error_type`(默认都是 `agent.omp`)命中的事件会被直接 ack 跳过,
  避免自己消费自己;给这个引擎发请求请用别的 `agent.*` 类型(例如 `agent.run`)。
- `text` 是 `prompt → output`(失败时 `prompt → error`)的一行摘要,空白已压缩,
  前端内容列直接显示。

## 构建与安装

```sh
make            # 只是提示;这是 Python 脚本
make install
make test
```

## 初始化

```sh
yi-omp-agent init
```

依次配置总线(写入 `~/.config/yi/bus.conf`)、消费者名称、订阅模式、omp 命令与
参数、工作目录、超时、默认 session(写入 `~/.config/yi/omp-agent.conf`),最后
可选部署为 systemd user 服务。

默认值:

| 键 | 默认 |
|---|---|
| `consumer` | `agent.omp` |
| `patterns` | `^agent\.` |
| `command` | 存在 `~/.bun/bin/omp` 时用它,否则 `omp` |
| `args` | `--print --mode text` |
| `workdir` | `~/.local/state/yi-omp-agent/work` |
| `timeout` | `300` 秒 |
| `session` | 空(一次性会话) |

非交互/脚本场景:

```sh
# 协议/主机/端口/令牌,然后消费者、模式、命令、参数、目录、超时、session、是否部署
printf 'http\n127.0.0.1\n9092\n%s\nomp-agent\n^agent\\.\n/home/agent/.bun/bin/omp\n--print --mode text\n\n300\n\nn\n' "$TOKEN" \
  | yi-omp-agent init
```

## 配置

```ini
# ~/.config/yi/omp-agent.conf
consumer = agent.omp
patterns = ^agent\.
# types = agent.run

command = /home/agent/.bun/bin/omp
args = --print --mode text
session =
workdir = ~/.local/state/yi-omp-agent/work
timeout = 300
max_output = 20000
poll_timeout = 25
skip_history = true

result_type = agent.omp
error_type = agent.omp
source = omp-agent
```

- `types` 是精确类型,`patterns` 是 Go RE2 正则,两者并集。
- `args` 用 shell 规则拆分(支持引号);请求文本作为最后一个参数。
- 会话参数由工具生成:指定 session 就加 `--session-id <uuid>`(并去掉
  `args` 里的 `--no-session`);没指定就补 `--no-session`。不要在 `args` 里
  写死 `--session-id`。
- 执行时会把 `command` 所在目录拼到子进程 `PATH` 最前面,所以
  `#!/usr/bin/env bun` 能找到同目录的 `bun`。
- `skip_history` 只对**新建**消费者生效:首次注册后先把已有匹配事件 ack 跳过,
  不执行它们;消费者已存在(重启)时游标保留。

## 命令

```sh
yi-omp-agent            # 常驻
yi-omp-agent --once     # 只处理一轮(1 秒长轮询)后退出,方便测试
yi-omp-agent --check    # 打印配置(令牌隐藏),配置缺失也退出 0
```

## 部署

```sh
make install
systemctl --user daemon-reload
systemctl --user enable --now yi-omp-agent
journalctl --user -u yi-omp-agent -f
```

没有常驻登录时需要 `loginctl enable-linger <user>`。

### 快速验证

```sh
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"id":"01TESTOMP00000000000000000000","source":"cli",
       "types":["agent.run"],"time":"2026-12-08T12:00:00Z",
       "data":{"text":"Reply with exactly: pong"}}' \
  http://127.0.0.1:9092/events
```

## 安全边界

- 总线事件可以驱动一个带 read/bash/edit/write 工具的编码代理,权限等同运行
  `yi-omp-agent` 的用户。请用专用低权限用户运行。
- 建议固定 `workdir`,并在 args/omp 配置里收紧工具与审批策略。
- 同一个总线上不要跑两个同名消费者。
- 配置修改需要重启服务,不热重载。
