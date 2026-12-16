# minizep

[English](README.md) · 简体中文 · [非商业许可](#许可证)

为 Claude Code、Codex 等 MCP 客户端提供可追溯的项目记忆。每条事实记录生效时间和系统获知时间。可以查找当前状态，也能还原过去某一天的项目决策。

## 为什么需要它

普通 RAG 的痛点是：文档更新后旧信息还在，模型会同时检索到互相矛盾的两个版本，自己也不知道该信谁。

minizep 的做法（对标 Graphiti）：

| 机制 | 说明 |
|---|---|
| **双时间轴** | `validAt`/`invalidAt` = 现实中何时为真；`createdAt`/`expiredAt` = 系统何时学到、何时不再采信 |
| **矛盾消解** | 新事实与旧事实冲突时，旧事实被标记 `expiredAt`，**保留在历史中可追溯** |
| **关系终止** | "Alice 离职了"不是新建一条 `LEFT` 边，而是给原 `WORKS_AT` 打上 `invalidAt` |
| **完整溯源** | 每个实体和事实都能追溯回产生它的 episode（原始文本）；episode 可带 `source_ref`（文件、commit、作业号）指回权威记录 |
| **混合检索** | BM25 关键词 + 向量余弦，用 RRF 融合排序；靠近查询所提实体的事实略微加分（图距离），无关结果被截掉；支持时间旅行查询 |

## 架构

```
L0  Episode   原始数据（消息/笔记/文档片段）—— 一切的溯源终点
L1  Entity    抽取出的实体，带标签和会演化的摘要
L1  Fact      实体间的有向边，带时间有效期窗口
```

```
src/
  model/types.ts            数据模型 + isFactActive() 时间窗判定
  store/memory-store.ts     内存图存储（邻接索引）+ JSON 快照
  store/persistence.ts      原子化落盘 + 防抖
  pipeline/ingest.ts        摄取管线：抽取 → 去重 → 矛盾消解 → 失效
  search/retrieval.ts       手写 BM25 / 余弦 / RRF 融合
  search/rerank.ts          图距离加分 + 相关度截断（内存与 Postgres 两条路径共用）
  provider/                 可插拔的 LLM 与 Embedding 实现
  server/mcp.ts             MCP server（stdio）
```

## 快速开始

使用 Node.js 24，在仓库根目录运行以下命令。演示使用模拟抽取和哈希向量，无需 API Key。

```sh
npm ci
npm run demo
npm run ui:dev
```

打开 [本地图谱](http://127.0.0.1:8788/ui)。这里是临时样例数据，重启后重置。
要体验登录和权限管理，改用 `MINIZEP_UI=1 npm run ui:dev`，使用终端打印的临时凭据。

- [配置模型和 MCP 客户端](README.md#connect-an-agent)
- [项目授权和 ZITADEL 登录](docs/ACCESS.md)
- [共享项目、来源筛选和清理](docs/MCP-SOURCES.md)
- [贡献与测试](CONTRIBUTING.md)

## 部署

升级旧版前先阅读[权限迁移与回滚清单](docs/UPGRADING.md)。管理员访问项目也需要明确授权。

在 Linux 主机上以 systemd 服务运行 HTTP 服务（MCP 与 REST 同一端口，只监听回环和 VPN 地址，
后端是本机 Postgres + pgvector 容器和远端 embedding 服务）：

```bash
sudo deploy/install.sh --user minizep     # 构建、安装 unit、生成 /etc/minizep/minizep.env（不启动）
sudoedit /etc/minizep/minizep.env         # 填地址、token（deploy/tokens.sh）、数据库、embedding
sudo deploy/install.sh --user minizep     # 启用、重启、等 /health 就绪
```

- [docs/DEPLOY.md](docs/DEPLOY.md)：拓扑、只在 VPN 上暴露、token 与 group、轮换 token、接入 MCP 客户端、
  REST 快速上手、Web UI、测试数据库、升级与回滚、embedding 换班
- [docs/API.md](docs/API.md)：MCP 工具与 REST（`/v1`）接口，以及可选的 Web UI（`/ui`，`MINIZEP_UI=1`，用 token 登录；
  按角色只读或可写，owner 管理 group 成员，Access 页管理自己的 token，管理员管理用户、授权与 token）
- [docs/ACCESS.md](docs/ACCESS.md)：用户、角色（reader / writer / owner）与按 group 授权，`minizep-admin`，从 `MINIZEP_TOKENS` 迁移

### 数据库后端

```bash
bash infra/postgres/setup.sh          # 本地 Postgres 17 + pgvector 0.8.6（容器，数据持久化）
export MINIZEP_DATABASE_URL="$(cat /var/tmp/minizep-pg/url)"
export MINIZEP_EMBED_DIMS=1024        # 必须与实际 embedder 维度一致
npm run mcp                           # 自动使用 Postgres
```

不设 `MINIZEP_DATABASE_URL` 时回退到内存图 + JSON 快照（单机开发用）。

**向量维度是 schema 级的**：换 embedding 模型必须重建索引，否则启动时会明确报错而不是静默算错分数：

```bash
npm run migrate -- snapshot.json --reembed    # 重新计算向量并写入
```

### 两种运行形态

**stdio（单客户端）** —— 给 Claude Code / Cursor 用：

```json
{ "mcpServers": { "minizep": {
  "command": "node",
  "args": ["/path/to/minizep/dist/server/mcp.js"],
  "env": { "MINIZEP_EMBED_URL": "http://<gateway>:11435" }
} } }
```

**HTTP（多客户端）** —— 一个进程服务多个 agent，共享同一份图谱：

```bash
export MINIZEP_TOKENS="tokA:teamA|shared,tokB:teamB"   # token -> 允许的 group，第一个为默认
npm run serve                                           # http://127.0.0.1:8787/mcp
curl localhost:8787/health                              # 只返回 {"ok":true}
```

既没有配置 token、数据库里也没有用户时服务**拒绝启动**（除非显式设 `MINIZEP_ALLOW_ANONYMOUS=1`，仅限本地开发）。
每个 token 只能读写它列出的 group：不传 `group_id` 用默认 group，传了不在列表里的 group 会被拒绝；
多人共用一台服务时改用数据库里的用户和他们的 token（`minizep-admin user add bob`，见 [docs/ACCESS.md](docs/ACCESS.md)），
每个 group 可以只读、可写或可管理成员；
MCP 会话绑定创建它的 token，别的 token 拿着这个会话 id 会得到 403。

一个项目有自己的 group 时，把连接绑定到它：`/mcp?group=speech-demo`（改不了 URL 的客户端用请求头
`X-Minizep-Group`，两者都给时以 URL 为准；REST 也接受这个请求头）。绑定只改默认 group，`group_id` 照样能用
token 允许的其他 group；token 读不了的 group 连接时直接 403 `group "<g>" not permitted for this token`，
不会悄悄退回 token 的默认 group。Claude Code 的 `.mcp.json`、Codex 的 `.codex/config.toml` 写法见
[docs/ACCESS.md](docs/ACCESS.md#binding-a-connection-to-a-group)。

**stdio 桥接 （客户端只支持 stdio，但要共享同一份图谱）**：

```json
{ "mcpServers": { "minizep": {
  "command": "node",
  "args": ["/path/to/minizep/dist/server/stdio-proxy.js"],
  "env": { "MINIZEP_HTTP_URL": "http://127.0.0.1:8787/mcp", "MINIZEP_TOKEN": "tokA" }
} } }
```

代理把请求原样转发给 HTTP 服务，所以所有客户端看到的是同一份记忆，token 决定能用哪些 group；
新增工具时这个桥不需要跟着改。要绑定 group，就把 `?group=<g>` 加在 `MINIZEP_HTTP_URL` 上。

### 异步摄取

抽取要调用 LLM（推理模型下通常 1~2 分钟），客户端不该干等：

```
add_memory { content: "...", async: true }  →  { job_id }
memory_job_status { job_id }                →  queued / running / succeeded / failed / cancelled，
                                               以及 stage、started、elapsed
cancel_job { job_id }                       →  未完成的写入不再写，episode 记为 forgotten
```

`stage` 依次是 `queued` → `waiting_for_group_lock`（写明谁占着这个 group：另一个 job，或后台重试的
某条 episode）→ `extracting`（第几次 LLM 请求、当前 `max_tokens`）→ `embedding` → `judging`（第几条事实）
→ `writing` → `done` / `failed` / `cancelled`，只存在内存里，供轮询显示。已完成的 job 不能取消（409），
要撤回用 `forget_episode`。

### Embedding 服务位置

集群 GPU 常驻 + 网关主机 Tailscale 直连（详见 `infra/embedding/`）：

```
agent ──► <gateway>:11435 ──► <compute-node>:<job-port> (llama.cpp)
```

- `llamacpp-serve.sh`：Slurm 作业模板（分区等占位符见文件头注释，路径用环境变量）。不固定节点；
  端口由作业号推导（`PORT_BASE + SLURM_JOB_ID % PORT_RANGE`），该端口在节点上已被占用时（例如同节点上
  另一个作业号相差 `PORT_RANGE` 整数倍的作业）顺延到范围内下一个空闲端口。
  启动时把 `<节点IP>:<端口>` 写入 `$BASE/endpoints/<jobid>`，退出时删除。
- `supervise.sh`：每 `INTERVAL` 秒检查一次，维护 `$BASE/current-target`（只指向健康的后端）。
- `embed-proxy.py`：TCP 转发到 `current-target`；没有可用后端时返回 HTTP 503 + JSON 错误，而不是直接断开。

**滚动续期**：Slurm 有 7 天时限，所以"常驻"靠提前换班，而不是等作业消失再重投：

1. 所有运行中/排队中的作业剩余时间都不超过 `LEAD`（默认 3 小时）时，提交新作业；一个都没有时同样提交（冷启动）。
   剩余时间为 `INVALID`（已超时限）的作业不算覆盖。
2. 新作业的 `GET /health` 返回 200（模型加载完成）后，`current-target` 才原子地切到它（总是指向最新提交的健康作业；
   新旧按提交时间判断，不按作业号，因为作业号会回绕）。健康检查直连节点，不走环境变量里的代理。
3. 切换满 `GRACE` 秒（默认 300）后，取消同名的旧作业。
4. 运行中的作业从 supervisor 第一次看到它健康检查失败起，连续失败超过 `STALE_AFTER` 秒（默认 1800）就被取消，
   不再算作"已覆盖"，所以卡住的新作业不会挡住下一次续期。返回 200、作业被重新排队（requeue），
   或 supervisor 停了超过 `STALE_AFTER` 秒之后，都重新计时，所以 supervisor 重启不会误杀正在服务的作业。
5. 所有作业都健康检查失败时（问题可能在网关这边），`current-target` 指向的作业不取消，但不再算覆盖，
   会提交替补；等有作业恢复健康再取消它。
6. 被 hold 的排队作业（`JobHeldUser`、`JobHeldAdmin`、`launch failed requeued held`）不会自己启动，
   直接取消并重投。需要手动 hold 作业时先停掉 supervisor。

`squeue` 失败时这一轮什么都不做。同一个 `BASE` 只能有一个 supervisor（`flock`），`DRY_RUN=1` 可以同时旁观。

```bash
DRY_RUN=1 ONCE=1 BASE=<job-dir> infra/embedding/supervise.sh   # 只打印决策，不做任何改动
bash infra/embedding/test/supervise.test.sh                     # 假 squeue/sbatch/scancel/curl/getent/ss
python3 infra/embedding/test/test_embed_proxy.py
```

**从旧版 supervisor 迁移**：旧作业脚本固定端口和节点，也不写 `endpoints/`；只换 `supervise.sh` 的话，
续期提交的仍是旧脚本，新作业永远不会成为目标，旧作业到时限照样断服。所以要一起换：

1. 停掉旧的 supervisor（`kill <pid>`）。
2. 把 `infra/embedding/llamacpp-serve.sh` 复制到 `$BASE/llamacpp-serve.sh`（`JOBSCRIPT` 的默认值），
   填好分区等占位符。
3. `DRY_RUN=1 ONCE=1 BASE=<job-dir> infra/embedding/supervise.sh` 确认决策，再用 nohup 启动新的 supervisor。

正在运行的旧作业没有 `endpoints/<jobid>`，不做健康检查也不会被取消，`current-target` 保持原值；
到续期时提交的新作业健康后才切过去，旧作业在 `GRACE` 秒后取消。`JOBSCRIPT` 不写 `endpoints/` 时
supervisor 启动时会告警；运行超过 5 分钟仍没有发布端点的作业也会告警。

> 本文档中的 `<gateway>` / `<compute-node>` 是占位符；实际部署时由 `MINIZEP_EMBED_URL` 指定。

## 接入 MCP 客户端

```bash
npm run build
```

在 Claude Code / Cursor 的 MCP 配置里加入：

```json
{
  "mcpServers": {
    "minizep": {
      "command": "node",
      "args": ["/path/to/minizep/dist/server/mcp.js"],
      "env": {
        "MINIZEP_DB": "/path/to/graph.json",
        "MINIZEP_EMBED_URL": "http://127.0.0.1:11435"
      }
    }
  }
}
```

### 暴露的工具

| 工具 | 用途 |
|---|---|
| `add_memory` | 摄取文本，返回抽取到的实体/新事实/被失效的事实；可选 `source_ref {path, commit, job_id, url, sha256}` 记下权威记录（存在 episode 上，不发给 LLM，事实行末尾显示 `src`） |
| `search_facts` | 混合检索（可传 `at` 时间旅行、`include_historical` 查历史） |
| `facts_about` | 某实体的全部事实及有效期 |
| `facts_at` | 指定时刻图中为真的事实 |
| `list_entities` / `list_episodes` | 实体列表 / 原始 episode（溯源） |
| `get_episode` / `memory_job_status` | 一条 episode 的全文及其产生的事实 / 异步摄取任务的状态（阶段、已耗时间） |
| `cancel_job` | 取消排队中或执行中的异步写入（例如写错了 group）：不写入任何事实，episode 记为 `forgotten` |
| `invalidate_fact` | 手工结束或撤回一条事实（历史保留，`as_of` 仍能看到修正前的认知） |
| `reopen_fact` | 撤销一次错误的结束或撤回：旧记录撤回并留在历史里，插入一份从原起点起有效的更正副本 |
| `forget_episode` | 整条笔记是错的或不该记：只由它支撑的事实撤回，其他事实去掉这条证据，被它关闭的事实重新打开，它最后写的实体摘要改回；原文保留，状态为 `forgotten`。事实行末尾的 `ep` 就是笔记的 id |
| `retry_failed` | 原地重试抽取失败的 episode（包括后台重试已放弃的） |
| `graph_stats` | 图谱统计（含失败、已放弃重试、已遗忘的 episode 数） |
| `list_groups` | 这个连接能用的 group（namespace）及各自的事实数、最近写入时间；默认 group 查不到正在做的项目时用 |
| `memory_guide` | 使用方法全文（写什么、怎么写、怎么查、什么情况用哪个工具修），即 [docs/MEMORY-GUIDE.md](docs/MEMORY-GUIDE.md) |

接入的模型不需要客户端侧的提示词：`initialize` 返回的 `instructions` 讲清基本流程（回答前先查，
一件事一次 `add_memory`、主语写全名、`valid_at` 写发生时间，用户纠正时当场修），细节在 `memory_guide`。
工具带 MCP 标注：只读工具 `readOnlyHint`，`invalidate_fact`/`reopen_fact`/`forget_episode` 为
`destructiveHint`，客户端可据此自动放行查询、修改前询问。

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `MINIZEP_DB` | `~/.minizep/graph.json` | 快照路径 |
| `MINIZEP_GROUP` | `default` | stdio 模式的默认 group（HTTP 模式由 token 或连接绑定的 group 决定） |
| `MINIZEP_TOKENS` | — | HTTP 模式的环境变量 token：`token:groupA\|groupB,...`，对列出的 group 可读写；用户和他们的 token 在数据库里（[docs/ACCESS.md](docs/ACCESS.md)） |
| `MINIZEP_UI` | — | `1` = 在 `/ui` 提供 Web UI，用 token 登录（HttpOnly 会话 cookie） |
| `MINIZEP_UI_SESSION_DAYS` | `30` | UI 登录的有效天数 |
| `MINIZEP_UI_GROUPS` | — | 已弃用：不登录的 UI，对这些 group 可读写；不能与 `MINIZEP_UI` 同时设置 |
| `MINIZEP_LLM_PROVIDER` | `deepseek` | 从 `~/.openclaw/openclaw.json` 读取凭据 |
| `MINIZEP_LLM_MODEL` | `deepseek-flash` | 按供应商填写实际可用的模型名 |
| `MINIZEP_LLM_API_KEY` / `MINIZEP_LLM_BASE_URL` | — | 显式覆盖，优先于配置文件 |
| `MINIZEP_LLM_JSON_MODE` | `1` | 请求 `response_format: {"type":"json_object"}`（DeepSeek、OpenAI 支持）；端点不认这个字段时设 `0` |
| `MINIZEP_LLM_MAX_TOKENS` | `8000` | 每次调用第一个请求的 `max_tokens`；推理模型的推理 token 也算在里面；它和上限都最大 `1000000` |
| `MINIZEP_LLM_MAX_TOKENS_CAP` | 4 × `MINIZEP_LLM_MAX_TOKENS` | 回复被预算截断时，预算翻倍重发，最多到这个值（见下） |
| `MINIZEP_LLM_TIMEOUT_MS` | `120000` | `MINIZEP_LLM_MAX_TOKENS` 预算下单个请求的超时，预算翻倍的请求超时也翻倍（见下）；最大 `2147483647` |
| `MINIZEP_LLM_RETRIES` | `3` | 遇到 429/5xx、网络错误、超时、空内容时，同一请求总共最多发几次（1–10） |
| `MINIZEP_LLM_EXTRA_BODY` | — | JSON 对象，合并进每个请求的 body，用来传各家专有的开关（例如关闭推理）；`model`、`messages`、`max_tokens` 不会被它覆盖。不是合法的 JSON 对象时启动失败 |
| `MINIZEP_RETRY_INTERVAL_MS` | `600000` | 后台重试失败 episode 的间隔，`0` 关闭；有异步写入在排队或处理中的 group 这一轮跳过；正在重试的 episode 遇到同一 group 的写入会让路（取消它的 LLM 请求，这次不计入尝试次数，留给下一轮） |
| `MINIZEP_RETRY_MAX` | `3` | 一条 episode 尝试到这个次数后后台不再重试（`retry_failed` 仍可手工重试） |
| `MINIZEP_EMBED_URL` | `http://127.0.0.1:11435` | llama.cpp / vLLM / 任意 OpenAI 兼容端点 |
| `MINIZEP_EMBED_MODEL` | `qwen3-embed` | OpenAI 示例为 `text-embedding-3-small` |
| `MINIZEP_EMBED_BATCH_SIZE` | `text-embedding-3-*` 默认 32，其他模型默认 1 | 1–32。仅在同一条记录内合并请求 |
| `MINIZEP_SEARCH_PROFILE` | `balanced` | 可选 `recall` 或旧版 `default`。Token 设置优先于项目设置。见 [检索模式](docs/API.md#檢索模式) |
| `MINIZEP_SEARCH_MIN_COSINE` | 默认 0.30，recall 为 0.26，旧版为 0.40 | 检索的相关度下限：既没有关键词命中、也不靠近查询所提实体的事实，余弦低于它就不返回（见下） |

## 已知限制

1. **级联失效只靠 prompt** —— "Alice 离职"时 prompt 要求 LLM 同时失效依附于它的 `HAS_ROLE`/`MEMBER_OF` 等事实，没有结构化的依赖约束；LLM 漏掉时依附事实仍为活跃。
2. **实体消歧有限** —— 名称相同（大小写无关）才合并，`Alice` 和 `Alice Chen` 仍是两个实体（查询侧 `findEntities` 会按前缀/子串/名称向量给出候选），没有 Graphiti 那样的 LLM dedup。
   已知实体的名字由抽取 LLM 选择重用：prompt 要求只对同一指称（别名、缩写、另一种写法）重用，带修饰词的名字（`unified KEEP`、`job 749`）是另一个实体；
   LLM 仍把带修饰词的写法归到已知名字下时（`unified KEEP` → `KEEP`；`PostgreSQL` → `Postgres`、`KEEP's` 这类同一个词的写法不算），`add_memory` 结果带 `note:` 提示写入者，新事实记 `attributes.resolvedFrom`。
   这只在 LLM 回报了 `mention` 时才看得到；已经混在一起的实体要用 `forget_episode` 或撤回再重写来分开。
3. **快照体积** —— 向量直接存进 JSON，1024 维 × 每条实体/事实。1000 条量级约数十 MB，量大时应把向量拆到独立的二进制/向量库。
4. **矛盾检测依赖 LLM** —— 抽取给出的 `invalidations` 是主路径，`detectContradiction` 只对同一对实体之间的事实兜底判断；
   同源同关系、换了目标的事实只在一次只有一个值的关系上参与判断：`WORKS_AT`/`HAS_ROLE`/`HAS_TITLE`/`LIVES_IN`/`REPORTS_TO`，
   以及抽取标了 `replacesPrevious` 的事实（雇主、职位、住址、上级、归属这类关系，或文本说新值取代了旧值），
   因为多数关系可以同时有多个值（在多个数据集上评测、用多个工具）。判断要求两者不能同时成立，确认、补充、“不取代”都不算；
   同一对实体、同一关系下判断为并存的另一条事实（如另一个任务在同一数据集上的评测）单独成边，只有复述才并入已有事实。
   漏判时旧事实不会被关闭，误判时用 `reopen_fact` 撤销（结束时间还在将来的也可以）。
5. **无 community 层** —— 没有 Graphiti 的 L2 社区聚类与增量摘要。
6. **单实例、单写入进程** —— MCP 会话在进程内存里，服务重启后客户端要重新初始化会话，也不能多个实例分担同一批会话。
   每个数据库只能有一个写入进程：启动时会接管所有 `pending` 的 episode，另一个进程若正在处理其中一条，会被重复抽取。
   需要多个客户端时用一个 HTTP 服务 + `minizep-proxy`，不要让 stdio 版 `minizep-mcp` 直连同一个库。
7. **`as_of` 只对事实的第一次变更精确** —— 每条事实只有一行，结束或撤回时就地改写。已经结束的事实不能就地改结束时间
   （返回冲突）：要么撤回，要么用 `reopen_fact` 撤回旧行、插入一份带正确结束时间（或仍然有效）的副本。撤回一条已结束的事实后
   （`reopen_fact` 也是如此），从结束到撤回之间那段时间的 `as_of` 查询会看不到它原来的结束时间（重开时记在旧行的属性里）。
8. **补录旧文档时依附事实可能漏关** —— 旧文档里的主关系（如 `WORKS_AT`）能正确落在已结束的窗口内，
   但同一篇里只在那段关系期间成立的附属事实（如"带领某团队"）不一定跟着关闭，LLM 在抽取旧文档时看不到后来的结束。
9. **相关度阈值** 仅影响没有关键词命中或图谱加分的候选。balanced 和 recall 在没有直接关联且最高向量相似度低于 0.24 时返回空结果。关键词降级不应用这个门槛。
10. **图距离加分** 无法区分枢纽实体上同一主题的不同问题。recall 更强调向量排名和直接关联，建议核对具体名称和原文。
11. **没有第二个实体的事件只进摘要** —— 抽取规则要求事实的两端都是具名实体，所以"作业 X 被取消了"这类
    只涉及一个实体的事件会写进该实体的摘要，而不是一条事实；`search_facts` 查不到它，要用
    `facts_about`/实体摘要或原始 episode 才能看到。
12. **`forget_episode` 撤回不到所有痕迹** —— 被它提前的事实起点不改回，实体标签不改；它最后写的实体摘要
    改回写之前的样子，但之后被别的 episode 改写过的摘要不动，而且只记一层：一条 episode 的摘要改回后，
    更早那条的就改不回了。它关闭的事实重新打开时，单值关系（如 `WORKS_AT`）里后来仍成立的值从哪天开始，
    副本就在哪天结束；另一条 episode 也说了同一个变更时，这个事实保持关闭，列在结果的 `still_closed` 里。
    记录"由哪条 episode 关闭/创建/写摘要"之前的旧数据没有这些标记：关闭只在 `unmarked_closures` 里列出，
    不自动重开，摘要不改回。
13. **没有日期的笔记只算"写下时成立"** —— 正文没写日期、`valid_at` 也没给（或与写入时间相差不到一天，即
    agent 填的"现在"）时，事实的起点只是笔记写下的时刻，记为 `attributes.startFromEpisode`。之后录入的
    文本自己写明这条关系在笔记之前哪天结束（带日期、指明关系的失效）时，笔记写下时就已过时：整条作废
    （空窗口，`outdatedWhenWritten`），新事实也不再被截在笔记的日期上。先记了一条过时的"住在 X"，再补一条
    "七月从 X 搬到 Y"，现在查到的是 Y。只是与笔记冲突的更早的值不会让它作废——LLM 判为取代、同一单值
    关系的新值、没写日期的失效、不指明关系的"分开了"、同一文本里记着已经结束的那段经历（"2015 到 2017 年
    在 X"）：晚学到的更正和晚补录的旧文档在这里分不出来，这个值照旧在笔记开始处结束，笔记仍是现在的值。
    剩下的代价：补录一篇只写"2017 年离开了 X"的旧文档，一条没写日期、其实说的是后来重新入职的"在 X 工作"
    同样作废；要避免，在正文写明现状从哪天开始。`forget_episode` 忘掉更正时笔记重新成立，但笔记自己的
    episode 先被忘掉的话它保持撤回。标记出现之前写入的事实按起点已知处理，已经截错的记录用
    `reopen_fact`/`invalidate_fact` 手工修。

## 打包与部署

systemd 部署（安装脚本、unit、env 文件、token）见 [docs/DEPLOY.md](docs/DEPLOY.md)；这里是打包和容器。

```bash
npm run build                 # 编译到 dist/
npm pack                      # 生成 minizep-0.2.0.tgz（53 文件 / 46.5 kB）
```

包内含 5 个可执行文件：

| 命令 | 用途 |
|---|---|
| `minizep-serve` | HTTP MCP 服务（多客户端、token 鉴权） |
| `minizep-mcp` | stdio MCP 服务（单客户端，本地进程内图谱） |
| `minizep-proxy` | stdio ↔ HTTP 桥接 |
| `minizep-migrate` | JSON 快照 → 数据库迁移 |
| `minizep-admin` | 用户、授权与 token 管理（需要 Postgres，见 [docs/ACCESS.md](docs/ACCESS.md)） |

安装后可直接使用：

```bash
npm install ./minizep-0.2.0.tgz
npx minizep-serve            # 既无 token 也无用户时会明确拒绝启动
```

### 生产必需的环境变量

容器/CI 里读不到开发机的个人配置，这些必须显式提供：

| 变量 | 必需 | 说明 |
|---|---|---|
| `MINIZEP_TOKENS` | ✅ | `token:groupA\|groupB,...`（第一个 group 为默认）；不设且数据库里没有用户（`minizep-admin user add`）则拒绝启动 |
| `MINIZEP_LLM_API_KEY` + `MINIZEP_LLM_BASE_URL` | ✅ | 抽取用的 LLM |
| `MINIZEP_REQUIRE_REAL_PROVIDERS=1` | 建议 | 缺少 LLM 时**直接启动失败**，而不是静默降级成 mock 抽取器 |
| `MINIZEP_DATABASE_URL` | 建议 | 不设则用进程内内存图 |
| `MINIZEP_EMBED_URL` / `MINIZEP_EMBED_DIMS` | 建议 | 维度必须与实际模型一致 |
| `MINIZEP_TIMEZONE` | 可选 | 解析“昨天”“下周五”等相对时间用的 IANA 时区（如 `Asia/Shanghai`），默认取进程时区；写错时启动失败，不会降级成 mock 抽取器 |

不设 `MINIZEP_REQUIRE_REAL_PROVIDERS` 时会打出醒目告警后回退到 `MockLLMProvider`
（规则抽取器，产出的数据没有意义）—— 生产环境务必打开这个开关。

全部环境变量（含会话、排空超时等）及默认值见 [`deploy/minizep.env.example`](deploy/minizep.env.example)。

### 容器

```bash
docker build -t minizep:0.2.0 .
docker run --rm -p 127.0.0.1:8787:8787 \
  -e MINIZEP_TOKENS="tokA:teamA" \
  -e MINIZEP_DATABASE_URL="postgres://user:pass@host:5432/minizep" \
  -e MINIZEP_EMBED_URL="http://<gateway>:11435" \
  minizep:0.2.0
```

镜像以非 root（`node`）运行，带 `HEALTHCHECK` 打 `/health`。容器内监听 `0.0.0.0`，
对外只发布到回环或 VPN 地址（`-p 100.64.0.10:8787:8787`），不要用裸 `-p 8787:8787` 发布到所有网卡。

## 参考

设计参考 [Graphiti](https://github.com/getzep/graphiti) 和 [Zep 的时序知识图谱论文](https://arxiv.org/abs/2501.13956)。本项目是独立的 TypeScript 实现。

## 许可证

minizep 公开源代码，采用 [PolyForm Noncommercial License 1.0.0](LICENSE)。你可以在许可范围内使用、修改和再分发代码。分发时请附上许可全文或其网址，并保留规定的声明。

**超出许可范围的商用须另行取得授权**，例如提供收费托管服务、集成到商业产品，或用于企业内部商业运营。许可对教育机构、公共研究机构等组织有[明确规定](LICENSE#noncommercial-organizations)，具体以许可原文为准。

商业授权请[提交联系请求](https://github.com/Evsio0n/minizep/issues/new?title=Commercial%20licensing%20inquiry)，再与维护者私下沟通。请勿在公开 Issue 中填写商业机密。
