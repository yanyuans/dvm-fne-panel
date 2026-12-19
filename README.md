# DVM FNE Web Panel

DVMProject 核心网 FNE（06.01A / R06A01 兼容）的轻量级 Web 管理面板，仅依赖 Python 3 标准库。

## 功能

- 通过 FNE REST API（默认 `http://127.0.0.1:9990`）读取运行状态、Peer、TG、RID ACL、别名等数据。
- 总览、基站注册、通话组、RID ACL、设备别名、日志实时查看（SSE）、服务状态/重启。
- 基站按控制信道（CC）与语音信道（VC）关系分组显示：`100300 PTBS-CC` 下挂 `100301/100302/100303`。
- 展开“集群参数”显示基站上报的 WACN（网络 ID）、Site ID、SYSID、RFSS ID、NAC。
- “立即下发到基站”按钮调用 FNE `/force-update`，向已连接基站下发 ACL / TGID / 别名 / Peer 列表快照。
- 支持修改登录密码；密码使用 PBKDF2-SHA256 哈希保存到 `/var/lib/dvm-web/auth.json`。

## 目录结构

```text
app.py                 后端（Python 3 标准库）
static/
  index.html           单页前端
  app.js
  style.css
config.example.json    配置示例（默认口令均为 admin，请部署后修改）
dvm-web.service        systemd 服务示例
```

## 安装

```bash
sudo mkdir -p /opt/dvm-web/static /etc/dvm-web /var/lib/dvm-web
sudo cp app.py /opt/dvm-web/
sudo cp static/* /opt/dvm-web/static/
sudo cp config.example.json /etc/dvm-web/config.json
sudo cp dvm-web.service /etc/systemd/system/dvm-web.service
sudo useradd --system --no-create-home --shell /usr/sbin/nologin dvmweb 2>/dev/null || true
sudo chown -R dvmweb:dvmweb /opt/dvm-web /var/lib/dvm-web
sudo chown root:dvmweb /etc/dvm-web/config.json
sudo chmod 640 /etc/dvm-web/config.json
# 编辑 /etc/dvm-web/config.json 中的 FNE REST 密码、监听端口等
sudo systemctl daemon-reload
sudo systemctl enable --now dvm-web.service
```

## 配置

参考 `config.example.json`：

- `listenHost` / `listenPort`：面板监听地址，默认 `0.0.0.0:8088`。
- `fne.url`：FNE REST API 地址。
- `fne.password`：FNE REST 认证密码（示例为 `admin`，务必修改为实际密码）。
- `webUser` / `webPassword`：首次启动时的初始登录账号密码，示例均为 `admin`。
- `logDir` / `logPrefixes`：日志目录及文件名前缀。
- `services`：面板中可查看/控制的服务名。
- `dvmBinDir`：FNE 二进制目录。

也可通过环境变量 `DVM_WEB_CONFIG`、`DVM_WEB_STATE` 覆盖配置与状态目录。

## 默认登录

- 用户名：`admin`
- 默认密码：`admin`

首次登录后请立即在面板中修改密码。

## 安全说明

- 上传仓库内所有默认/示例密码均为 `admin`，不包含任何真实环境密码、域名或内网地址。
- 生产环境请修改默认面板密码及 `fne.password`，并通过反向代理 / 防火墙限制面板访问来源。
