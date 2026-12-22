# DVM FNE Web Panel

DVMProject 核心网 FNE（dvmfne，兼容 R06A01 系列）的 Web 管理面板，仅依赖 Python 3 标准库。
包含一个主控制台（默认 8088 端口）和一个可独立部署的 KMF / OTAR 管理界面（默认 8090 端口）。

## 功能

### 主控制台（8088）

- **总览 / 系统状态**：FNE 运行状态、版本、运行时间、服务状态与一键重启。
- **基站与 Peer**：按控制信道（CC）与语音信道（VC）关系分组显示已注册基站；
  展开可查看 WACN、SYSID、RFSS ID、Site ID、NAC 等集群参数；支持 Peer 的新增、删除、
  独立接入密码设置、Peer 列表重置与重新加载。
- **通话组**：查看、添加、删除、启用/禁用通话组（TGID），支持立即下发与重新加载。
- **RID ACL**：查看白名单、增删条目、严格模式开关（`dvm-acl-toggle`）、导入/导出、
  立即下发到基站（FNE `/force-update` 快照）。
- **单位 / 别名**：查看在线单位、RID 别名与备注。
- **日志**：按文件浏览 `/var/log/dvm`，SSE 实时日志流。
- **配置编辑**：按 `fne.yml` 分类展示全部选项（`dvm-config`）；密码、预共享密钥、
  Token 等敏感项不回显原值，留空保持不变；保存前自动备份并重启 dvmfne。
- **功能开关**：常用 OTAR / SNDCP / 调试开关的集中管理（`dvm-features`）。
- **服务控制**：dvmfne 启动 / 停止 / 重启（`dvm-fne-ctl`）。
- **账户安全**：PBKDF2-SHA256 哈希保存登录口令，支持在线修改密码。

### KMF / OTAR 界面（8090，独立登录）

- KMF 开关、KMF RSI、Warm Start、Changeover、调试日志等 `fne.yml` 配置项。
- 加密密钥容器（`key_container.ekc`）状态与热加载；只展示 TEK / UKEK / LLA 的
  名称、RSI、Keyset ID、SLN、算法 ID、KID 等元数据，**绝不显示密钥字节或容器密码**。
- 密钥与 Keyset 的在线编辑、删除；RID 策略（`kmf/ridpolicy`）。
- 单键 / 全部密钥导出为 **KFDtool 1.0 容器**（`.ekc`，使用当前容器密码加密）。
- 发起 Rekey、Changeover、Change-RSI 等 KMM 操作，并显示最近 KMM 操作记录。
- KMF 界面使用独立认证文件（`DVM_WEB_AUTH`），主控制台不显示 KMF 导航入口。

## 工作原理

面板进程以低权限用户（`dvmweb`）运行，只读写自己的状态目录。凡是需要 root 的操作
（改 `fne.yml`、重启 dvmfne、读写密钥容器、切换 ACL）都通过 **请求文件 + systemd path
单元** 交给 `/usr/local/sbin` 下的 root 辅助程序完成：

```text
面板 (dvmweb)                  root 辅助程序
  kmf-request.json      -->    dvm-kmf-ctl     (dvm-kmf.path)
  config-request.json   -->    dvm-config      (dvm-config.path)
  features-request.json -->    dvm-features    (dvm-features.path)
  fne-request.json      -->    dvm-fne-ctl     (dvm-fne-ctl.path)
  acl-request.json      -->    dvm-acl-toggle  (dvm-acl-toggle.path)
```

辅助程序读取请求、执行操作、把结果写入对应的 `*-result.json`，面板再读取结果。
这样面板本身永远不需要访问 `/etc/dvm` 下的密钥文件。

## 目录结构

```text
app.py                 后端（主控制台与 KMF 模式共用）
static/
  index.html           单页前端
  app.js
  style.css
helpers/
  dvm-kmf-ctl          KMF 配置 / 密钥容器 / KFDtool 1.0 导出辅助程序
  dvm-config           fne.yml 全量配置读写辅助程序
  dvm-features         功能开关辅助程序
  dvm-fne-ctl          dvmfne 服务控制辅助程序
  dvm-acl-toggle       RID ACL 严格模式切换辅助程序
systemd/               面板与辅助程序的 systemd 单元（.service / .path）
config.example.json    配置示例（默认口令均为 admin，部署后请修改）
.gitignore
```

## 安装

```bash
sudo mkdir -p /opt/dvm-web/static /etc/dvm-web /var/lib/dvm-web
sudo cp app.py /opt/dvm-web/
sudo cp static/* /opt/dvm-web/static/
sudo cp config.example.json /etc/dvm-web/config.json
sudo cp systemd/dvm-web.service /etc/systemd/system/
sudo useradd --system --no-create-home --shell /usr/sbin/nologin dvmweb 2>/dev/null || true
sudo chown -R dvmweb:dvmweb /opt/dvm-web /var/lib/dvm-web
sudo chown root:dvmweb /etc/dvm-web/config.json
sudo chmod 640 /etc/dvm-web/config.json
# 编辑 /etc/dvm-web/config.json：FNE REST 密码、监听端口等
sudo systemctl daemon-reload
sudo systemctl enable --now dvm-web.service
```

### KMF / OTAR 独立界面（8090）

```bash
sudo install -o root -g root -m 0755 helpers/dvm-kmf-ctl /usr/local/sbin/dvm-kmf-ctl
sudo install -o root -g root -m 0644 systemd/dvm-kmf.path systemd/dvm-kmf.service systemd/dvm-kmf-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dvm-kmf.path
sudo systemctl enable --now dvm-kmf-web.service   # 见 systemd/dvm-kmf-web.service
```

`dvm-kmf-web.service` 通过环境变量切换为 KMF 专用模式：

```text
DVM_WEB_MODE=kmf
DVM_WEB_PORT=8090
DVM_WEB_AUTH=/var/lib/dvm-kmf/auth.json
```

主控制台与 KMF 界面共用同一份 `app.py` 与静态文件，但使用不同的认证文件，
因此可以给 KMF 设置独立的口令。

### 其它辅助程序

```bash
sudo install -o root -g root -m 0755 helpers/dvm-config helpers/dvm-features helpers/dvm-fne-ctl helpers/dvm-acl-toggle /usr/local/sbin/
sudo install -o root -g root -m 0644 systemd/dvm-config.* systemd/dvm-features.* systemd/dvm-fne-ctl.* systemd/dvm-acl-toggle.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dvm-config.path dvm-features.path dvm-fne-ctl.path dvm-acl-toggle.path
```

`dvm-kmf-ctl` 依赖 Python 3 的 `cryptography` 库来读写 `key_container.ekc`；
状态 JSON 只包含密钥元数据，不包含密钥字节、容器密码或 `presharedKey`。

## 配置

参考 `config.example.json`：

- `listenHost` / `listenPort`：监听地址，默认 `0.0.0.0:8088`。
- `fne.url`：FNE REST API 地址，默认 `http://127.0.0.1:9990`。
- `fne.password`：FNE REST 认证密码（示例为 `admin`，请改为实际值）。
- `webUser` / `webPassword`：首次启动的初始登录账号，示例为 `admin` / `admin`。
- `logDir` / `logPrefixes`：日志目录与文件名前缀。
- `services`：面板中可查看 / 控制的服务名。
- `dvmBinDir`：FNE 二进制目录。

环境变量：`DVM_WEB_CONFIG`、`DVM_WEB_STATE`、`DVM_WEB_AUTH`、`DVM_WEB_MODE`、
`DVM_WEB_PORT`。

## 主要 API

```text
/api/overview  /api/stats  /api/system
/api/peers  /api/peers/save  /api/peers/delete  /api/peers/reset  /api/peers/reload
/api/talkgroups  /api/talkgroups/save  /api/talkgroups/delete  /api/talkgroups/toggle  /api/talkgroups/reload
/api/units  /api/units/remark
/api/acl  /api/acl/save  /api/acl/delete  /api/acl/enable  /api/acl/reload
/api/logs  /api/logs/files  /api/logs/stream
/api/config  /api/config/save  /api/features  /api/features/save
/api/fne/control  /api/reload  /api/sync
/api/kmf  /api/kmf/config  /api/kmf/keys  /api/kmf/keys/delete  /api/kmf/keyset
/api/kmf/rekey  /api/kmf/export  /api/kmf/refresh  /api/kmf/reload  /api/kmf/ridpolicy
/api/login  /api/logout  /api/me  /api/password  /api/setup
```

## 安全说明

- 仓库内所有默认 / 示例密码均为 `admin`，示例 RID 使用 `1000001` 等通用值。
- 不包含真实环境密码、密钥容器、`.ekc` 文件、域名、内网地址、RID 或呼号。
- 生产部署请修改默认口令、限制面板访问来源，并通过 HTTPS 反向代理暴露。
