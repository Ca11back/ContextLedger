# 部署和运维

当前源码配套插件 0.3.7。下文示例使用[自行构建的镜像](#构建当前源码的运行镜像)。如使用 GHCR，请先核实具体版本和协议。

## 快速开始

下面假设 new-api 用 Docker Compose 部署，ContextLedger 加进同一个 Compose 文件。

**1. 准备目录和配置**

在 new-api 的 `docker-compose.yml` 旁边：

```sh
mkdir -p contextledger/data
sudo chown 1000:1000 contextledger/data      # 镜像里以 UID 1000 运行
sudo chmod 700 contextledger/data            # 数据库里是完整对话，别让其他账号读
curl -fsSL -o contextledger/ledger.env https://raw.githubusercontent.com/Ca11back/ContextLedger/main/deploy/ledger.env.example
chmod 600 contextledger/ledger.env
```

打开 `contextledger/ledger.env`，把密码和令牌换成你自己生成的（两个不能一样），例如用 `openssl rand -base64 24` 生成。

**2. 加入 Compose**

把下面这段加到 `services:` 下面，网络名换成 new-api 实际用的网络。完整示例见 [compose.example.yaml](compose.example.yaml)。

```yaml
  contextledger:
    image: local/contextledger:0.9.1
    container_name: contextledger
    restart: unless-stopped
    networks:
      - default                          # 换成 new-api 所在的网络
    ports:
      - "127.0.0.1:18740:3000"           # 只在本机开放
    env_file:
      - ./contextledger/ledger.env
    volumes:
      - ./contextledger/data:/data
```

启动：

```sh
docker compose up -d contextledger
docker compose ps contextledger          # 状态变成 healthy 就是启动好了
curl -fsS http://127.0.0.1:18740/healthz # 显示版本号和支持的协议版本
```

**3. 配置插件**

在 new-api 后台安装 ContextLedger 插件，新建一个请求处理实例：

- 接收地址：`http://contextledger:3000/api/ingest`
- 上传令牌：`ledger.env` 里的 `LEDGER_INGEST_TOKEN`
- 来源名称：`ledger.env` 里的 `LEDGER_SOURCE`

**4. 打开网页**

在服务器上打开 `http://127.0.0.1:18740/`。不在服务器本机的话，用 SSH 转发：

```sh
ssh -N -L 18740:127.0.0.1:18740 <你的服务器>
```

然后在自己电脑上打开同样的地址。用户名默认 `admin`，密码是 `LEDGER_ADMIN_PASSWORD`。

## 版本和升级

本版只接收 wire 3 上传，归档格式为 envelope 2。数据库仅支持 schema 12。当前服务也接收插件 0.3.6 的报告。版本号与上传协议号独立，切换前核对健康检查和插件说明。

### 构建当前源码的运行镜像

在仓库根目录运行以下命令。将 Compose 的 `image` 设为生成的本地标签后启动服务。运行包的输出路径须为空缺路径。

```sh
bun install --frozen-lockfile
bun run build
bun run package:runtime --output artifacts/contextledger-0.9.1
docker build -t local/contextledger:0.9.1 artifacts/contextledger-0.9.1
```

### 升级到插件 0.3.7

1. 现有 schema 12 可沿用。先备份数据库并升级服务，暂时保留插件 0.3.6。确认 `/healthz` 的 `wire` 包含 3 且 `entryCategory` 为 `true`。仅支持 wire 3 的旧服务会拒收新增的入口字段。
2. 升级插件，核对实例的「请求类别」和「记录范围」。默认范围不变。用一条经过协议转换的请求确认正文、线程和消耗。若需回退，先切回旧插件并确认没有待完成的新格式上传，再回退服务。旧服务不能重新接收带入口字段的报告。
3. 启动不会自动调整历史会话。需要修复旧记录时，先在离线副本上演练。将 `LEDGER_DATABASE` 指向副本，备份目录权限设为 700，目标文件必须尚不存在。

```sh
bun run scripts/backfill-conversations.ts --backup /path/to/backups/before-entry.sqlite --thinking --rebuild
bun run integrity
```

历史记录根据请求和回复中相互吻合的协议特征纠正格式，冲突时单独保留。重建可能改变会话和轮次编号。核对请求数、原文哈希、未转换请求的线程与消耗、跨渠道续接和工具调用。正式重建时需停采并用最新一致性快照，避免覆盖演练后新增的数据。

### 为已有 schema 12 归档补充后台任务分类

新请求入库时会识别 Codex 记忆任务。服务启动不扫描历史正文。若需补齐旧记录的分类，停止采集后，在已配置相同数据库路径和服务环境变量的源码目录执行以下命令。

```sh
bun run scripts/backfill-conversations.ts --background
```

命令只将有明确记忆标记的普通 Responses 请求改为记忆任务，输出本次更新的请求数。原文、费用、会话和轮次编号保持不变。完整重建已包含此分类，无需重复执行。工具参数恢复和回复状态提示在阅读时生效，无需回填。

### 从早于 schema 12 的旧版切换

**旧库需要单独离线迁移。** 服务启动前只读检查库版本，遇到不支持的库会退出。当前源码不含旧库转换器，也不在启动时自动备份或迁移。

1. 安排维护窗口，记录服务镜像、插件版本和配置，确认待完成上传和网关日志覆盖。停采期间可能漏记请求。
2. 暂停旧插件和旧服务，制作经过验证的一致性快照。保留原始库和 WAL，禁止用空库覆盖原库。
3. 在独立路径完成一次性数据转换，重建索引。核对请求数、请求编号、问答原文、分支、费用和时间。确认完整性检查通过后才切换。若先前只演练了副本，须补齐演练后写入的数据。
4. 将配套服务指向验收后的新库。确认 `/healthz` 支持 wire 3 和 `entryCategory`，再启用配套插件。用一条可核验请求检查上报、阅读和金额。保留回退所需的旧版本和旧库。

### 为已有 schema 12 归档补充思考配置

新请求入库时自动提取模型的思考配置。已有 schema 12 数据库升级后，服务启动只创建派生表，不扫描历史正文。若需显示历史思考配置，请停止采集，在已配置相同数据库路径和服务环境变量的源码目录执行以下命令。备份目标须为尚不存在的文件，所在目录权限须为 700。

```sh
bun run scripts/backfill-conversations.ts --backup /path/to/backups/before-thinking.sqlite --thinking
```

命令先备份，再逐条验证归档并在一个事务内重建思考配置索引。校验失败会回滚索引写入。无需加 `--rebuild`，该选项会重新划分会话。原始请求中未记录的设置无法补出。回填期间应暂停网关流量，避免漏记。

### 同格式升级服务端

下列步骤仅适用于数据库和上传协议均未变化的升级。

1. 记下现在用的镜像版本，回滚时要用：`docker compose images contextledger`。
2. 准备好新镜像（本地构建可跳过 pull），停掉旧服务：

   ```sh
   docker compose pull contextledger
   docker compose stop contextledger
   ```

3. 创建手动备份：

   ```sh
   docker compose run --rm --no-deps contextledger bun run server.ts backup /data/backups/before-upgrade-2026-11-19.sqlite
   ```

4. 启动并确认健康：

   ```sh
   docker compose up -d --no-deps contextledger
   docker compose ps contextledger
   curl -fsS http://127.0.0.1:18740/healthz
   ```

停机这段时间插件上传不了，会漏记，挑空闲时段升级。

### 回滚

暂停采集，恢复配套插件与镜像。确认旧服务恢复后再启用旧插件。

- **数据库格式没变**：把 `image` 改回记下的旧版本，`docker compose up -d --no-deps contextledger`。
- **数据库格式变了**：旧版本读不了新格式，要用升级前的备份。先把 compose 里的 `image` 改回记下的旧版本，再把下面的内容保存成 `rollback.sh`，按你的挂载目录和备份文件名改好路径，用 `bash rollback.sh` 运行。任何一步失败都会停下，不会启动一个空库。不要直接粘贴进终端，`set -e` 出错时会关掉当前终端。

  ```sh
  set -eu
  data=contextledger/data
  snapshot="$data/backups/before-upgrade-2026-11-19.sqlite"   # 换成实际要恢复的备份
  sudo test -s "$snapshot"                                           # 文件不存在或为空就停下

  docker compose stop contextledger
  ready="$data/.restore-$(date +%s).sqlite"
  sudo install -m 600 -o 1000 -g 1000 "$snapshot" "$ready"           # 先复制好，失败不动当前库
  keep=$(sudo mktemp -d "$data/upgraded-XXXXXXXX")                   # 升级后的数据移到这里留着
  sudo chown 1000:1000 "$keep"
  for f in ledger.sqlite ledger.sqlite-wal ledger.sqlite-shm ledger.sqlite-journal; do
    if sudo test -e "$data/$f"; then sudo mv "$data/$f" "$keep/"; fi
  done
  sudo mv "$ready" "$data/ledger.sqlite"
  docker compose up -d --no-deps contextledger
  docker compose ps contextledger
  ```

  升级之后新记下的内容不在旧备份里，回滚后网页上看不到，但还留在 `$keep` 目录里。确认不需要了再删。

## 备份

服务运行时备份：

```sh
docker compose exec contextledger bun run server.ts backup /data/backups/manual-2026-11-19.sqlite
```

服务停止时备份：

```sh
docker compose run --rm --no-deps contextledger bun run server.ts backup /data/backups/manual-2026-11-19.sqlite
```

- 每次用新文件名，目标已存在会拒绝（`backup_destination_exists`）。
- 备份被强行中断（比如容器被杀、断电）时可能留下 `.contextledger-backup-*.tmp` 文件。确认没有备份命令在运行后，可以把它和同名的 `-wal`、`-shm`、`-journal` 文件一起删掉。
- 运行时备份期间数据库没法整理日志文件，流量大时可能有几条上传被暂时拒绝（HTTP 507）而漏记。尽量挑空闲时段；不能接受漏记的话，停服务再备份。
- `backups` 目录权限必须是 700，服务会自动创建。备份文件需自行清理。目标文件系统需支持硬链接。
- 备份里是完整的对话内容，和数据库一样要保管好。

恢复：按上面「数据库格式变了」的步骤，把要恢复的备份放回去。

## 磁盘空间

`LEDGER_MAX_STORAGE_MB` 只限制数据库本身（含 `-wal`、`-shm`），快满时自动从最旧的记录开始删。备份、日志和镜像另算。

额外预留一致性快照、新库、临时文件和回退副本所需空间。按实际大小评估，备份文件不受数据库配额控制。

运行镜像默认设置 `SQLITE_TMPDIR=/data`。SQLite 迁移大量历史记录时会在此目录使用磁盘临时空间，升级前须确认数据卷有足够余量，并且容器内的 Bun 用户可写入。

## 配置

从 [ledger.env.example](ledger.env.example) 复制，权限设成 `0600`。

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `LEDGER_ADMIN_USER` | 否 | 网页登录账号，默认 `admin` |
| `LEDGER_ADMIN_PASSWORD` | 是 | 网页登录密码，至少 16 个字符 |
| `LEDGER_INGEST_TOKEN` | 是 | 插件上传用的令牌，至少 24 个字符，不要和密码相同 |
| `LEDGER_SOURCE` | 是 | 数据来源名称，要和插件里填的一致 |
| `LEDGER_MAX_STORAGE_MB` | 是 | 存储上限，十进制 MB；`10000` 就是 10 GB |
| `LEDGER_MAX_AGE_DAYS` | 否 | 记录最多保留几天，默认不限 |
| `LEDGER_DATABASE` | 否 | 数据库路径，镜像里默认 `/data/ledger.sqlite` |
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

## 已知限制

- 同一个数据库只能有一个服务进程。升级时先停旧的再起新的（`docker compose up -d` 会自动这样做）。
- new-api 交给插件的回复最多约 1 MiB；网关排队满、重启或上传失败时，个别请求可能漏记。

## 附录：从源码构建

需要 [Bun](https://bun.sh) 1.4.5。

```sh
bun install --frozen-lockfile
bun run check
bun run package:runtime --output artifacts/contextledger
docker build -t contextledger:local artifacts/contextledger
```

Compose 里把 `image` 换成 `contextledger:local`。

## 附录：数据校验

源码仓库里的 `scripts/integrity.ts` 可以检查所有数据能否完整还原，镜像里没有，要用和服务**相同版本**的源码运行。

1. 停掉服务。
2. 复制一份服务用的 `ledger.env`（权限 `0600`），把里面的 `LEDGER_DATABASE` 改成宿主机上数据库文件的绝对路径，其他配置保持不变。
3. 在源码根目录执行：

```sh
bun --env-file=/secure/maintenance.env run integrity             # 只检查
bun --env-file=/secure/maintenance.env run integrity --rebuild   # 检查通过后修复计数
```
