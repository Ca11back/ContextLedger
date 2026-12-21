# 部署和运维

ContextLedger 1.0.2 只使用 PostgreSQL。服务启动时按顺序执行镜像内的 SQL 迁移，完成后才开始监听。推荐给 CL 单独的 PostgreSQL 19 实例、卷和内存预算。new-api 只需通过 HTTP 与 CL 通信。

**从 0.x 升级会中断历史连续性。** 1.0 没有 SQLite 驱动或自动导入器。需要旧数据时保留旧库和对应的旧服务版本，另行安排离线转换及核对。直接启动 1.0 会在新数据库中开始收录。回退到旧服务后，切换期间写入 PostgreSQL 的请求仍只保存在 PostgreSQL 中。

## 构建当前源码的运行镜像

使用 Bun 1.5.0，在仓库根目录运行以下命令。制品目录应为新路径。镜像包含服务端、客户端和 `migrations/`，不含数据库及运维脚本。

```sh
bun install --frozen-lockfile
bun run build
bun run audit:client
bun run package:runtime --output artifacts/contextledger-1.0.2
docker build -t local/contextledger:1.0.2 artifacts/contextledger-1.0.2
```

## 使用 Compose

1. 将 [ledger.env.example](ledger.env.example) 复制为 `deploy/ledger.env`，权限设为 `0600`。分别生成登录密码、上传令牌和数据库密码。示例用 `LEDGER_PG_PASSWORD` 拼接连接串，请用随机十六进制字符串。PostgreSQL 初始化后，修改环境文件不会自动修改库内密码。
2. 在 [compose.example.yaml](compose.example.yaml) 中把外部网络名换成 new-api 所在的网络。只有 CL 应用加入该网络，数据库仅加入独立的内部网络。示例中应用限额 768 MiB，数据库限额 1 GiB，按宿主机余量调整。
3. 在仓库根目录执行下列命令。使用已有 PostgreSQL 时，可省去 `ledger-db` 服务和对应依赖，直接提供 `LEDGER_DATABASE_URL`。数据库必须已创建，应用账号需要在专属 schema 中建表和创建函数的权限。

```sh
docker compose --env-file deploy/ledger.env -f deploy/compose.example.yaml up -d
curl -fsS http://127.0.0.1:18740/healthz
```

确认返回版本 `1.0.2`、`wire: [3]` 和 `entryCategory: true`。健康检查反映启动状态，查询能力可登录后通过活动总览确认。插件 0.3.7 使用 `http://contextledger:3000/api/ingest`、相同的来源和上传令牌。用一条测试请求核对请求详情、会话与费用。

1.0.2 首次启动会将历史提问的去重标识从预览 JSON 提取到 `interaction_messages.input_key`，重建对应索引并更新统计信息。原始归档内容不变。迁移完成后，旧程序无法直接打开新版数据库。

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
