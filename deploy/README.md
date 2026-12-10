# 部署和运维

ContextLedger 服务有现成的 Docker 镜像：`ghcr.io/ca11back/contextledger`，支持 amd64 和 arm64，不需要自己构建。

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
    image: ghcr.io/ca11back/contextledger:0.5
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

镜像标签：

| 标签 | 含义 |
| --- | --- |
| `0.5` | 0.5 系列的最新修复版，**推荐** |
| `0.5.0` | 固定这一个版本 |
| `latest` | 最新版本，可能包含不兼容的变化，不建议用 |

插件和服务端各有版本号，靠上传协议的版本对接，目前只有一版协议。以后协议升级时，新服务端会同时兼容上一版，所以**先升级服务端，再升级插件**。插件 README 里写了它需要的最低服务端版本。

升级到推荐标签以外的系列（比如从 `0.3` 改成 `0.5`）前，先看更新说明。

### 构建当前源码的运行镜像

在仓库根目录运行以下命令。将 Compose 的 `image` 设为生成的本地标签后启动服务。运行包的输出路径须为空缺路径。

```sh
bun install --frozen-lockfile
bun run build
bun run package:runtime --output artifacts/contextledger-0.5.0
docker build -t local/contextledger:0.5.0 artifacts/contextledger-0.5.0
```

### 升级桌面阅读索引

服务端 0.5.0 继续使用 wire-v2，现有采集插件可继续上报。首次打开 schema 8 历史库时，从已有归档重建 schema 9 的轮次与答复索引。旧阅读坐标可以定位到保留的记录。迁移会清理经同一规则确认的历史预热、其专属上传回执和未共享的存储对象；真实续跑、原始请求编号和其余费用保留。为生产升级预留迁移时间和快照空间；先用一致性副本验证历史请求数、归档哈希和按编号定位，再切换采集服务。迁移期间只运行一个生产写入进程。若以已迁移的副本切换，切换前核对线上原库自复制以来的写入、待完成上传和回执。保留原库和切换后写入以备回退。服务端就绪后再启用采集插件 0.3.4，原实例的来源、地址、令牌和名单配置继续使用。使用本地构建的 0.5.0 制品时，将 Compose 的 `image` 指向该制品。

### 升级服务端

1. 记下现在用的镜像版本，回滚时要用：`docker compose images contextledger`。
2. 拉取新镜像，停掉旧服务：

   ```sh
   docker compose pull contextledger
   docker compose stop contextledger
   ```

3. 想另外留一份手动备份的话，用新镜像备份（旧镜像可能还没有备份命令）：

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

新版本需要升级数据库格式时，服务会在启动前自动备份一份到 `data/backups/`，备份成功才升级。数据库大的话启动会慢一些，等状态变成 healthy 就好。备份失败（比如磁盘满了、`backups` 目录权限不是 700）时服务直接退出，旧数据不会被改动，解决问题后重新启动即可。自动备份要求数据目录所在的文件系统支持硬链接，普通 Linux 磁盘都可以，部分网络盘不行。

### 回滚

- **数据库格式没变**：把 `image` 改回记下的旧版本，`docker compose up -d --no-deps contextledger`。
- **数据库格式变了**：旧版本读不了新格式，要用升级前的备份。先把 compose 里的 `image` 改回记下的旧版本，再把下面的内容保存成 `rollback.sh`，按你的挂载目录和备份文件名改好路径，用 `bash rollback.sh` 运行。任何一步失败都会停下，不会启动一个空库。不要直接粘贴进终端，`set -e` 出错时会关掉当前终端。

  ```sh
  set -eu
  data=contextledger/data
  snapshot="$data/backups/ledger-schema7-20261119T010000Z.sqlite"   # 换成实际要恢复的备份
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
- `backups` 目录权限必须是 700，服务会自动创建。自动备份（升级前那种）只保留最近两份；手动备份不会自动删除，自己清理。
- 备份里是完整的对话内容，和数据库一样要保管好。

恢复：按上面「数据库格式变了」的步骤，把要恢复的备份放回去。

## 磁盘空间

`LEDGER_MAX_STORAGE_MB` 只限制数据库本身（含 `-wal`、`-shm`），快满时自动从最旧的记录开始删。备份、日志和镜像另算。

按存储上限 10 GB 估算：数据库本身、保留的两份自动备份、升级时正在写的新备份，每份都可能接近 10 GB，这几项合计约 40 GB。在此之外再给数据库升级留些余量，加上你的手动备份、日志、镜像和同一块盘上的其他服务。调低过存储上限，或者备份来自更大的旧库时，按实际文件大小算。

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
| `LEDGER_DATABASE` | 否 | 数据库路径，镜像里默认 `/data/ledger.sqlite`，自动备份放在同目录的 `backups/` |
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

0.7.0 的对账表沿用现有 SQLite 版本号。回退时将 Compose 换回旧 CL 镜像，再恢复旧插件版本（如果已升级），继续使用原 SQLite 文件即可保留已归档的对话。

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

源码仓库里的 `scripts/integrity.ts` 可以检查所有数据能否完整还原，镜像里没有，要用和服务**相同版本**的源码运行（不同版本可能会顺手升级数据库格式）。

1. 停掉服务。
2. 复制一份服务用的 `ledger.env`（权限 `0600`），把里面的 `LEDGER_DATABASE` 改成宿主机上数据库文件的绝对路径，其他配置保持不变。
3. 在源码根目录执行：

```sh
bun --env-file=/secure/maintenance.env run integrity             # 只检查
bun --env-file=/secure/maintenance.env run integrity --rebuild   # 检查通过后修复计数
```
