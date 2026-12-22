# 部署和运维

ContextLedger 1.1.0 只使用 PostgreSQL。服务启动时按顺序执行镜像内的 SQL 迁移，完成后才开始监听。推荐给 CL 单独的 PostgreSQL 19 实例、卷和内存预算。new-api 只需通过 HTTP 与 CL 通信。

**从 0.x 升级会中断历史连续性。** 1.0 没有 SQLite 驱动或自动导入器。需要旧数据时保留旧库和对应的旧服务版本，另行安排离线转换及核对。直接启动 1.0 会在新数据库中开始收录。回退到旧服务后，切换期间写入 PostgreSQL 的请求仍只保存在 PostgreSQL 中。

## 构建当前源码的运行镜像

使用 Bun 1.5.0，在仓库根目录运行以下命令。制品目录应为新路径。镜像包含服务端、客户端和 `migrations/`，不含数据库及运维脚本。

```sh
bun install --frozen-lockfile
bun run build
bun run audit:client
bun run package:runtime --output artifacts/contextledger-1.1.0
docker build -t local/contextledger:1.1.0 artifacts/contextledger-1.1.0
```

## 使用 Compose

1. 将 [ledger.env.example](ledger.env.example) 复制为 `deploy/ledger.env`，权限设为 `0600`。分别生成登录密码、上传令牌和数据库密码。示例用 `LEDGER_PG_PASSWORD` 拼接连接串，请用随机十六进制字符串。PostgreSQL 初始化后，修改环境文件不会自动修改库内密码。
2. 在 [compose.example.yaml](compose.example.yaml) 中把外部网络名换成 new-api 所在的网络。只有 CL 应用加入该网络，数据库仅加入独立的内部网络。示例中应用限额 768 MiB，数据库限额 1 GiB，按宿主机余量调整。
3. 在仓库根目录执行下列命令。使用已有 PostgreSQL 时，可省去 `ledger-db` 服务和对应依赖，直接提供 `LEDGER_DATABASE_URL`。数据库必须已创建，应用账号需要在专属 schema 中建表和创建函数的权限。

```sh
docker compose --env-file deploy/ledger.env -f deploy/compose.example.yaml up -d
curl -fsS http://127.0.0.1:18740/healthz
```

确认返回版本 `1.1.0`、`wire: [3]` 和 `entryCategory: true`。健康检查反映启动状态，查询能力可登录后通过活动总览确认。插件 0.4.0 使用 `http://contextledger:3000/api/ingest`、相同的来源和上传令牌。用一条测试请求核对请求详情、会话与费用。

1.0.2 首次启动会将历史提问的去重标识从预览 JSON 提取到 `interaction_messages.input_key`，重建对应索引并更新统计信息。原始归档内容不变。迁移完成后，旧程序无法直接打开新版数据库。

## 附件采集

先备份 PostgreSQL，再升级 CL 至 1.1.0，确认健康后安装 0.4.0 插件，最后按需开启采集。旧服务会拒收带附件计划的整份报告。迁移 004 只新增附件表、索引、函数和触发器，旧请求不回填。旧版程序遇到迁移版本 4 会拒绝启动。回退前先关闭采集、等暂存和处理队列排空并备份，保留附件数据，勿直接删除迁移记录或表。

- 在 new-api RC53 的请求处理实例分别启用「额外采集图片」「额外采集其他文件」，默认均关。沿用请求类别和用户、Key 筛选。关闭额外采集不会清除常规报告里已有的小图、文件引用、签名链接或历史附件。告知用户并限制后台及备份访问权限。
- CL 对 JSON 使用 egress，通常能看到官方压缩后的内容。部分渠道还会转换协议。表单文件使用 ingress，推荐全局或已选定分组的实例，晚执行的渠道绑定可能看不到表单。同步采集可能增加延迟，每次尝试可能重复上传。使用同一 /api/ingest 地址，代理需允许 23 MiB 请求体，普通报告仍限 1 MiB。每个钩子最多 1 次上传、8 个文件、合计 16 MiB，单文件最多 8 MiB。按附件顺序从末尾选取，最多记录末尾 64 个附件的详细信息。
- 网关日志的 findings.category 含随机关联号，不含文件内容。服务校验来源、实例、用户、令牌及出站尝试，再关联到报告。报告丢失或日志截断可能导致无法关联。暂存独立使用最多两个数据库连接，并发超限时跳过附件。临时上传保留 1 小时，超时完成的任务可能无法关联，最多 128 批，总量上限为 64 MiB 与归档预算四分之一的较小值。
- 「有损压缩归档图片」默认开启，WebP 质量 60，可选 1–100。不缩放，静态 JPEG、PNG、WebP 仅在变小时采用副本。超过 1200 万像素不转码。动图、SVG 及其他文件不转码。原件和归档内容分别计算 SHA-256，有损副本无法恢复原图。相同原件及相同编码共用一个归档对象，最后一条引用淘汰时释放。管理员可在请求详情或原始数据抽屉查看。
- 仅提取报告里完整的受支持图片字段。启用图片后，可在服务端设置 `LEDGER_ARTIFACT_HOSTS`，例如 `images.example.org,cdn.example.org`。只填信任的生成文件专用域名，禁止通配符，不要填用户可自由上传文件的通用网站。默认空。仅异步下载成功的 Images API 响应 `data[].url`，仅 HTTPS 默认端口及公网 IPv4，禁止重定向、代理与转发凭据。临时地址过期、超限或不可信时只留报告。任务混合网址、正文、文件 ID 和用户提供的网址不触发下载。

### 普通文件存储兼容性

本分支对新增的非图片文件自动尝试 Zstd 无损压缩，只有包含格式标记和原始长度的完整载荷更小时才使用。下载会还原并验证原始 SHA-256。已归档的文件直接复用，不批量改写。存储配额按实际写入的大小计算。图片仍按实例的图片设置处理。

升级时请先备份并一起升级所有共享数据库的读取端。旧版 1.1.0 无法下载新格式的压缩文件，会返回完整性错误。回退界面时应保留支持新格式的读取代码，勿直接回退整个服务或覆盖数据库。

## 归档配额与备份

`LEDGER_MAX_STORAGE_MB` 设置逻辑归档预算。从 1.0.0 升级时会在 PostgreSQL 中一次性重算历史用量，升级期间请暂停写入并等待健康检查通过。压缩载荷按实际字节计入，共享压缩块只计一次。请求和派生记录参照入库时的行大小估算，计入索引开销。右上角「归档」读取事务内维护的计数器。展开详情才查询 `pg_database_size(current_database())`，服务端缓存该数值 10 分钟。数据库可复用空间可能在清理后继续占用磁盘，请另行监控卷的可用空间，预留 WAL 和备份空间。

归档达到预算的 98% 时自动按收录顺序清理到 95% 或以下，每批最多 64 条，批次之间允许写入。若新请求会超出预算，在同一事务内淘汰所需的旧记录，写入失败一起回滚。单条可容纳的请求不会因独占超过 95% 而被立即删除。可叠加按天过期。上传期间的清单与待组装分块单独预留，最多 16 个活跃上传，总预留不超过 64 MiB 和归档预算四分之一中的较小值。

使用匹配版本的 PostgreSQL 工具做备份和恢复演练。以下命令在已配置连接凭据的维护环境运行，恢复目标应为空库。切换前先在独立目标核验请求数、内容哈希、费用及会话关联。

```sh
pg_dump -Fc -d ledger -f ledger.dump
pg_restore --exit-on-error -d ledger_restore ledger.dump
```

在相同版本的源码根目录运行 `bun run integrity`，使用指向待验证数据库的 `LEDGER_DATABASE_URL` 和完整服务配置。检查使用 PostgreSQL 只读快照，逐条还原记录，期间允许继续写入。大库建议在低峰期运行，避免长时间保留旧版本。`bun run integrity --rebuild` 会持有归档写锁并修复对象引用计数，宜在维护窗口执行。

## 配置

从 [ledger.env.example](ledger.env.example) 复制，权限设成 `0600`。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `LEDGER_ADMIN_USER` | 否 | 网页登录账号，默认 `admin` |
| `LEDGER_ADMIN_PASSWORD` | 是 | 网页登录密码，至少 16 个字符 |
| `LEDGER_INGEST_TOKEN` | 是 | 插件上传用的令牌，至少 24 个字符，不要和密码相同 |
| `LEDGER_SOURCE` | 是 | 数据来源名称，要和插件里填的一致 |
| `LEDGER_MAX_STORAGE_MB` | 是 | 逻辑归档预算，十进制 MB，`10000` 就是 10 GB |
| `LEDGER_MAX_AGE_DAYS` | 否 | 记录最多保留几天，默认不限 |
| `LEDGER_DATABASE_URL` | 是 | PostgreSQL 连接串，Compose 示例自动生成 |
| `LEDGER_HOST` / `PORT` | 否 | 监听地址和端口，镜像里是 `0.0.0.0:3000` |
| `LEDGER_MAX_BODY_BYTES` | 否 | 单次上传大小上限，默认 1 MiB |
| `LEDGER_RESERVE_BYTES` | 否 | 额外预留空间 |
| `LEDGER_MAINTENANCE_MS` | 否 | 后台维护间隔，默认 30 秒 |
| `LEDGER_NEW_API_URL` / `LEDGER_NEW_API_PAT` | 否 | 配成一对。网关根地址与专用非 Root 管理员的 `log:read` 访问令牌 |
| `LEDGER_GATEWAY_AUDIT_ENABLED` | 否 | `1` 启用定时对账，默认关闭。手动对账与单请求查看只需要网关连接 |
| `LEDGER_GATEWAY_AUDIT_ACTIVE_HOURS` / `LEDGER_GATEWAY_AUDIT_TIME_ZONE` | 否 | 可选定时执行窗口，支持跨午夜。例如 `02:00-05:00` 与 `Asia/Shanghai`。无窗口时全天可执行。配置窗口后，未指定时区使用 UTC |
| `LEDGER_NEW_API_CONSUMPTION_DISABLED_AT` | 否 | 运维确认 New API 消耗日志已关闭的 UTC 时间，格式为 `YYYY-MM-DDTHH:mm:ssZ`。重新开启后移除该项 |

### 官方日志查询与对账

在 New API 的「安全与访问」为专用非 Root 管理员创建只勾选「日志读取」的 `nap_` 令牌，将令牌写入 CL 私有的 `ledger.env`。公网地址和带点的主机名使用 HTTPS。可信内网的单标签容器服务名（如 `http://new-api:3000`）、回环地址及 IPv4/IPv6 私有地址可使用 HTTP。按请求展开「网关日志」可查 New API 已有明细。配置完成后，通过一次短时窗的手动对账确认网关支持日志导出。

网关配置留空可继续使用归档、读取和费用统计。网关地址、令牌或对账配置有误时，CL 暂停 New API 日志查询与对账，并在网关详情显示固定原因。

CL 的费用展示使用本地归档。对账按日志时间查找缺档候选，手动对账最大选择 24 小时。低频定时对账可用上表设置开启，建议先观察短窗耗时和日志量。确认关掉了消耗日志时，记录核实时间以便界面提示覆盖不足。

## 安全

- 网页用账号密码登录，插件上传用单独的令牌。
- 默认只在本机开放端口。要从外网访问，请自己在前面加 HTTPS 和访问控制，或者用 SSH 转发。
- 数据库和备份里是完整的对话内容，注意目录权限和谁能登录服务器。
