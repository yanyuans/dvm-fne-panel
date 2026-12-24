#!/usr/bin/env python3
"""DVM 核心网 Web 管理后台。

只依赖 Python 3 标准库：
  * 代理核心网 FNE 的 REST API（127.0.0.1:9990），提供通话组控制、设备/基站状态等接口；
  * 通过 SSE 实时推送 /var/log/dvm 下的 DVM / P25_CC 等日志文件；
  * 提供静态前端页面（static/index.html）。
"""

import base64
import contextlib
import datetime
import hashlib
import hmac
import http.cookies
import ipaddress
import json
import mimetypes
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

CONFIG_PATH = os.environ.get("DVM_WEB_CONFIG", "/etc/dvm-web/config.json")
STATE_DIR = os.environ.get("DVM_WEB_STATE", "/var/lib/dvm-web")
KMF_ONLY = os.environ.get("DVM_WEB_MODE", "full").strip().lower() == "kmf"
AUTH_PATH = os.environ.get("DVM_WEB_AUTH") or os.path.join(STATE_DIR, "auth.json")
SESSION_COOKIE = "dvm_kmf_session" if KMF_ONLY else "dvm_session"
REMARKS_PATH = os.path.join(STATE_DIR, "remarks.json")
UNIT_FORCED_PATH = os.path.join(STATE_DIR, "unit-forced.json")
PEER_META_PATH = os.path.join(STATE_DIR, "peer-meta.json")
PEER_ACTIVITY_PATH = os.path.join(STATE_DIR, "peer-activity.json")
PEER_GROUPS_PATH = os.path.join(STATE_DIR, "peer-groups.json")
UNIT_LAST_KNOWN_PATH = os.path.join(STATE_DIR, "unit-last-known.json")
PEER_STATE_LOCK = threading.RLock()
UNIT_RECOVERY_WINDOW_SEC = 300
PEER_TYPE_NAMES = ("cc", "vc", "console", "other")
PEER_TYPE_LABELS = {"cc": "控制信道 CC", "vc": "语音信道 VC", "console": "独立控制台", "other": "其他设备"}
PBKDF2_ITERATIONS = 200000
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")

SESSION_TTL = 12 * 3600
MAX_BODY = 64 * 1024
LOG_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}$")

SHUTDOWN = threading.Event()
SESSIONS = {}
SESSIONS_LOCK = threading.Lock()
VERSION_CACHE = {"ts": 0.0, "data": None}


# ---------------------------------------------------------------------------
#  配置
# ---------------------------------------------------------------------------

def load_config():
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    cfg.setdefault("listenHost", "0.0.0.0")
    cfg.setdefault("listenPort", 8088)
    cfg.setdefault("logDir", "/var/log/dvm")
    cfg.setdefault("logPrefixes", ["DVM", "P25_CC", "P25_VC1", "P25_VC2"])
    cfg.setdefault("services", [])
    cfg.setdefault("dvmBinDir", "/opt/dvm/bin")
    cfg.setdefault("webUser", "admin")
    cfg.setdefault("webPassword", "admin")
    return cfg


CONFIG = None


# ---------------------------------------------------------------------------
#  FNE REST API 客户端
# ---------------------------------------------------------------------------

class FneError(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


class FneClient:
    """核心网 FNE REST API 客户端（自动完成 /auth 令牌认证与失效重试）。

    FNE 的 /auth 对每个来源主机只保留一个令牌，且新认证会立即让旧令牌失效。
    dvm-web（8088）、dvm-kmf-web（8090）和 root helper 都从 127.0.0.1 访问同一
    FNE；因此这里用状态目录下的共享令牌文件 + 跨进程文件锁协调，避免互相挤掉
    令牌产生大量 `invalid authentication token from host 127.0.0.1`。
    """

    def __init__(self, base_url, password, timeout=8):
        self.base = base_url.rstrip("/")
        self.password = password
        self.timeout = timeout
        self._token = None
        self._lock = threading.RLock()
        self._token_id = self._token_file_id()

    def _token_file_id(self):
        digest = hashlib.sha256(self.password.encode("utf-8")).hexdigest()
        return {"base": self.base, "passwordHash": digest}

    def _load_shared_token(self):
        try:
            with open(FNE_TOKEN_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict) or data.get("token") != data.get("token"):
            return None
        if not isinstance(data.get("token"), str) or not data["token"]:
            return None
        if data.get("base") != self._token_id["base"] or data.get("passwordHash") != self._token_id["passwordHash"]:
            return None
        return data["token"]

    def _store_shared_token(self, token):
        try:
            payload = dict(self._token_id)
            payload["token"] = token
            payload["updatedAt"] = time.strftime("%Y-%m-%d %H:%M:%S")
            _atomic_write_json(FNE_TOKEN_PATH, payload, 0o660)
            try:
                st = os.stat(STATE_DIR)
                os.chown(FNE_TOKEN_PATH, st.st_uid, st.st_gid)
            except OSError:
                pass
        except (OSError, TypeError, ValueError):
            pass

    def _auth_locked(self):
        digest = hashlib.sha256(self.password.encode("utf-8")).hexdigest()
        body = json.dumps({"auth": digest}).encode("utf-8")
        req = urllib.request.Request(
            self.base + "/auth", data=body, method="PUT",
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            try:
                msg = json.loads(raw).get("message", raw)
            except ValueError:
                msg = raw
            raise FneError("FNE 认证失败: %s" % (msg or ("HTTP %s" % e.code)), e.code)
        except Exception as e:
            raise FneError("无法连接 FNE REST API (%s): %s" % (self.base, e))
        try:
            data = json.loads(raw)
        except ValueError:
            raise FneError("FNE 认证响应不是合法 JSON")
        token = data.get("token")
        if not token:
            raise FneError("FNE 认证响应缺少 token: %s" % (data.get("message") or raw[:120]))
        self._token = str(token)
        self._store_shared_token(self._token)
        return self._token

    def _http_once(self, method, path, payload, token):
        headers = {"X-DVM-Auth-Token": token, "Accept": "application/json"}
        data = None
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
                status = resp.status
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            status = e.code
        except Exception as e:
            raise FneError("无法连接 FNE REST API (%s): %s" % (self.base, e))
        try:
            body = json.loads(raw) if raw.strip() else {}
        except ValueError:
            body = {"message": raw[:500]}
        return status, body if isinstance(body, dict) else {"data": body}

    def request(self, method, path, payload=None):
        with self._lock:
            with fne_auth_file_lock():
                force_auth = False
                for attempt in range(3):
                    if force_auth:
                        token = self._auth_locked()
                        force_auth = False
                    else:
                        token = self._load_shared_token() or self._token
                        if not token:
                            token = self._auth_locked()
                    status, body = self._http_once(method, path, payload, token)
                    inner_status = body.get("status")
                    if status == 401 or inner_status == 401:
                        if token == self._token:
                            self._token = None
                        force_auth = True
                        if attempt == 2:
                            raise FneError("FNE 认证被拒绝（已重试）", 401)
                        # 令牌已被其他进程轮换或过期；在文件锁内重新认证一次
                        continue
                    if status >= 400 or (isinstance(inner_status, int) and inner_status >= 400):
                        msg = body.get("message") if isinstance(body, dict) else None
                        raise FneError(msg or ("FNE 返回错误 (HTTP %s)" % status), status)
                    return body
        raise FneError("FNE 请求失败")

    def get(self, path):
        return self.request("GET", path)

    def put(self, path, payload=None):
        return self.request("PUT", path, payload if payload is not None else {})

    def post(self, path, payload=None):
        return self.request("POST", path, payload if payload is not None else {})


FNE = None


FNE_TOKEN_PATH = os.path.join(STATE_DIR, "fne-token.json")
FNE_AUTH_LOCK_PATH = os.path.join(STATE_DIR, "fne-auth.lock")


@contextlib.contextmanager
def fne_auth_file_lock():
    fp = None
    try:
        fd = os.open(FNE_AUTH_LOCK_PATH, os.O_RDWR | os.O_CREAT, 0o660)
        try:
            st = os.stat(STATE_DIR)
            os.fchmod(fd, 0o660)
            try:
                os.fchown(fd, st.st_uid, st.st_gid)
            except OSError:
                pass
        except OSError:
            pass
        fp = os.fdopen(fd, "a+")
        import fcntl
        fcntl.flock(fp.fileno(), fcntl.LOCK_EX)
    except Exception:
        if fp is not None:
            try:
                fp.close()
            except OSError:
                pass
        fp = None
    try:
        yield
    finally:
        if fp is not None:
            try:
                import fcntl
                fcntl.flock(fp.fileno(), fcntl.LOCK_UN)
            except Exception:
                pass
            try:
                fp.close()
            except OSError:
                pass


# ---------------------------------------------------------------------------
#  数据整形
# ---------------------------------------------------------------------------

def _int_list(value, default=None):
    """把列表里的数字规整为 int；非法时抛 ValueError。"""
    if value is None:
        return list(default or [])
    if not isinstance(value, list):
        raise ValueError("应为数组")
    out = []
    for item in value:
        if isinstance(item, bool):
            raise ValueError("数组元素应为非负整数")
        if isinstance(item, int):
            n = item
        elif isinstance(item, float) and item.is_integer():
            n = int(item)
        elif isinstance(item, str) and item.strip().isdigit():
            n = int(item.strip())
        else:
            raise ValueError("数组元素应为非负整数: %r" % (item,))
        if n < 0 or n > 4294967295:
            raise ValueError("数值超出范围: %d" % n)
        out.append(n)
    return out


def normalize_rewrite(value):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("rewrite 应为数组")
    out = []
    for rule in value:
        if not isinstance(rule, dict):
            raise ValueError("rewrite 规则应为对象")
        peerid = int(rule.get("peerid", 0))
        tgid = int(rule.get("tgid", 0))
        slot = int(rule.get("slot", 1))
        if peerid <= 0 or peerid > 4294967295 or tgid <= 0 or tgid > 16777215 or slot not in (1, 2):
            raise ValueError("rewrite 规则取值无效 (peerid=%s tgid=%s slot=%s)" % (peerid, tgid, slot))
        out.append({"peerid": peerid, "tgid": tgid, "slot": slot})
    return out


def parse_peer_payload(body):
    """校验并规整前端提交的 Peer（基站主机白名单）对象，返回 FNE REST 所需的 JSON。"""
    if not isinstance(body, dict):
        raise ValueError("请求体应为 JSON 对象")
    try:
        peer_id = int(body.get("peerId", 0))
    except (TypeError, ValueError):
        raise ValueError("Peer ID 必须是整数")
    if peer_id < 1 or peer_id > 999999999:
        raise ValueError("Peer ID 取值范围 1 - 999999999")
    alias = str(body.get("alias", "") or "").strip()
    if len(alias) > 64:
        raise ValueError("别名不超过 64 字符")
    if any(c in alias for c in (",", "\n", "\r")):
        raise ValueError("别名不能包含逗号或换行")
    password = str(body.get("password", "") or "")
    if len(password) > 64:
        raise ValueError("密码不超过 64 字符")
    if any(c in password for c in (",", "\n", "\r", " ")):
        raise ValueError("密码不能包含逗号、空格或换行")
    return {
        "peerId": peer_id,
        "peerAlias": alias,
        "peerPassword": password,
        "peerReplica": bool(body.get("replica", False)),
        "canRequestKeys": bool(body.get("canRequestKeys", False)),
        "canIssueInhibit": bool(body.get("canIssueInhibit", False)),
        "hasCallPriority": bool(body.get("hasCallPriority", False)),
        "telephoneInterconnect": bool(body.get("telephoneInterconnect", False)),
        "allowUnitToUnit": bool(body.get("allowUnitToUnit", True)),
    }


def parse_tg_type(body):
    tgtype = str(body.get("type", "dmr") or "dmr").strip().lower()
    if tgtype not in TG_TYPE_NAMES:
        raise ValueError("通话组类型只能是 dmr / p25 / nxdn / analog")
    return tgtype


def parse_tg_payload(body):
    """校验并规整前端提交的通话组对象，返回 FNE REST 所需的 JSON。"""
    if not isinstance(body, dict):
        raise ValueError("请求体应为 JSON 对象")
    name = str(body.get("name", "")).strip()
    alias = str(body.get("alias", "")).strip()
    if not name or len(name) > 64:
        raise ValueError("名称不能为空且不超过 64 字符")
    if len(alias) > 64:
        raise ValueError("别名不超过 64 字符")
    tgtype = parse_tg_type(body)
    tgid = int(body.get("tgid", 0))
    if tgid < 1 or tgid > 16777215:
        raise ValueError("TGID 取值范围 1 - 16777215")
    if tgtype != "dmr" and tgid > 65535:
        raise ValueError("%s 通话组 TGID 取值范围 1 - 65535" % TG_TYPE_LABELS[tgtype])
    if tgtype == "dmr":
        slot = int(body.get("slot", 1))
        if slot not in (1, 2):
            raise ValueError("DMR 通话组时隙只能是 1 或 2")
        strapping = 0
        rewrite = normalize_rewrite(body.get("rewrite"))
    else:
        slot = 1
        try:
            strapping = int(body.get("strapping", 0))
        except (TypeError, ValueError):
            raise ValueError("strapping 只能是 0、1 或 2")
        if strapping not in (0, 1, 2):
            raise ValueError("strapping 只能是 0（可选）、1（固定加密）或 2（固定明文）")
        rewrite = [dict(r, slot=1) for r in normalize_rewrite(body.get("rewrite"))]
    cfg = {
        "active": bool(body.get("active", True)),
        "affiliated": bool(body.get("affiliated", False)),
        "parrot": bool(body.get("parrot", False)),
        "strapping": strapping,
        "inclusion": _int_list(body.get("inclusion")),
        "exclusion": _int_list(body.get("exclusion")),
        "rewrite": rewrite,
        "always": _int_list(body.get("always")),
        "preferred": _int_list(body.get("preferred")),
        "permittedRids": _int_list(body.get("permittedRids")),
    }
    return {
        "name": name,
        "alias": alias,
        "source": {"tgid": tgid, "slot": slot},
        "config": cfg,
    }


def normalize_tg(raw):
    src = raw.get("source") or {}
    cfg = raw.get("config") or {}
    return {
        "name": raw.get("name", ""),
        "alias": raw.get("alias", ""),
        "invalid": bool(raw.get("invalid", False)),
        "tgid": int(src.get("tgid", 0)),
        "slot": int(src.get("slot", 1)),
        "active": bool(cfg.get("active", False)),
        "affiliated": bool(cfg.get("affiliated", False)),
        "parrot": bool(cfg.get("parrot", False)),
        "strapping": int(cfg.get("strapping", 0)),
        "inclusion": cfg.get("inclusion") or [],
        "exclusion": cfg.get("exclusion") or [],
        "rewrite": cfg.get("rewrite") or [],
        "always": cfg.get("always") or [],
        "preferred": cfg.get("preferred") or [],
        "permittedRids": cfg.get("permittedRids") or [],
    }


TG_TYPE_NAMES = ("dmr", "p25", "nxdn", "analog")
TG_TYPE_LABELS = {"dmr": "DMR", "p25": "P25", "nxdn": "NXDN", "analog": "模拟"}
TG_TYPES_PATH = os.path.join(STATE_DIR, "tg-types.json")
FEATURES_REQ_PATH = os.path.join(STATE_DIR, "features-request.json")
FEATURES_RES_PATH = os.path.join(STATE_DIR, "features-result.json")
FEATURES_STATE_PATH = os.path.join(STATE_DIR, "features-state.json")
CONFIG_REQ_PATH = os.path.join(STATE_DIR, "config-request.json")
CONFIG_RES_PATH = os.path.join(STATE_DIR, "config-result.json")
CONFIG_STATE_PATH = os.path.join(STATE_DIR, "config-state.json")
FEATURE_KEYS = (
    "allowDMRTraffic", "allowP25Traffic", "allowP25P2Traffic", "allowNXDNTraffic",
    "allowAnalogTraffic", "privateCallRouting.enable", "filterTerminators", "logDenials",
    "restrictGrantToAffiliatedOnly", "disallowRadioMonitor", "disallowInCallCtrl",
    "enableRIDInCallCtrl", "disallowCallTerm", "disallowAdjStsBcast",
    "disallowExtAdjStsBcast", "allowConvSiteAffOverride",
)
KMF_REQ_PATH = os.path.join(STATE_DIR, "kmf-request.json")
KMF_RES_PATH = os.path.join(STATE_DIR, "kmf-result.json")
KMF_STATE_PATH = os.path.join(STATE_DIR, "kmf-state.json")
# FNE 的 SubscriberOperationStore 只在内存中保留操作记录（默认 5 分钟），
# 服务重启也会清空；Web 端把 KMM / OTAR 操作快照落盘，避免记录“过一会就消失”。
KMF_HISTORY_PATH = os.path.join(STATE_DIR, "kmf-operations.json")
KMF_SCHEDULE_PATH = os.path.join(STATE_DIR, "kmf-tek-schedule.json")
KMF_SCHEDULE_LOCK = threading.RLock()
KMF_SCHEDULE_RUN_LOCK = threading.Lock()
KMF_SCHEDULE_HISTORY_LIMIT = 30
KMF_SCHEDULE_POLL_INTERVAL = 2.0
KMF_SCHEDULE_REKEY_TIMEOUT = 180.0
KMF_LOG_TS_RE = re.compile(r"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)")
KMF_LOG_WINDOW_OPTIONS = (0, 15, 30, 60)
KMF_HISTORY_LIMIT = 200
KMF_OPERATIONS_SHOWN = 40
KMF_HISTORY_LOCK = threading.Lock()
KMF_HISTORY_INTERVAL = 30
KMF_BOOL_CHANGES = {
    "kmf.enable", "kmf.warmStart", "kmf.changeoverAfterRekey", "kmf.debug",
    "kmf.allowRID0", "kmf.forgeSrcLLId", "kmf.encKeyRequest",
    "crypto_container.enable",
}
KMF_INT_CHANGES = {"kmf.rsi": (1, 16777215), "crypto_container.time": (1, 86400)}
KMF_LOG_RE = re.compile(
    r"(P25, KMM|OTAR KMF|crypto lookup|Warm-Start|Warm Start|KMM Services|"
    r"KMM response|REKEY_CMD|WARM_START_CMD|KMM_Rekey|KMM_Rekey_|"
    r"CHANGEOVER_CMD|CHANGE_RSI|INVENTORY_CMD|INVENTORY_RSP|ZEROIZE_CMD|ZEROIZE_RSP|"
    r"MODIFY_KEY|Modify Key|Inventory|Zeroize|KMM_Zeroize|KMM_Inventory|KMM_Modify)",
    re.IGNORECASE,
)

# 无线电 SNDCP IP 查询 / 手动连通性测试（/api/kmf/ping）。
# 仅接受服务端从 FNE 获取的 IP，绝不接受客户端提供的 IP / 主机名。
RADIO_IP_BATCH_PATH = "/p25/kmf/radio-ips"
RADIO_IP_ONE_PATH = "/p25/kmf/radio-ip/%d"
KMF_COMMAND_STATUS_PATH = "/p25/kmf/command-status/%d"
PING_BINARIES = ("/bin/ping", "/usr/bin/ping")
PING_TIMEOUT = 40.0
PING_INTERVAL_SEC = 1.0
PING_RTT_RE = re.compile(r"time[=<]\s*([0-9]+(?:\.[0-9]+)?)\s*ms", re.IGNORECASE)
PING_LOCK = threading.Lock()
PING_LAST = {}
PING_SLOTS = threading.BoundedSemaphore(4)
PING_BLOCKED_V4 = (
    ipaddress.IPv4Network("0.0.0.0/8"),
    ipaddress.IPv4Network("127.0.0.0/8"),
    ipaddress.IPv4Network("169.254.0.0/16"),
    ipaddress.IPv4Network("224.0.0.0/4"),
    ipaddress.IPv4Network("240.0.0.0/4"),
    ipaddress.IPv4Network("255.255.255.255/32"),
)
KMF_HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
KMF_RID_MIN = 1
KMF_RID_MAX = 4294967295


def load_tg_types():
    try:
        with open(TG_TYPES_PATH, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {str(k): v for k, v in raw.items() if v in TG_TYPE_NAMES}


def store_tg_types(mapping):
    _atomic_write_json(TG_TYPES_PATH, mapping, 0o644)


def fetch_tgs():
    data = FNE.get("/tg/query")
    types = load_tg_types()
    tgs = []
    for t in (data.get("tgs") or []):
        if not isinstance(t, dict):
            continue
        tg = normalize_tg(t)
        tg["type"] = types.get("%d:%d" % (tg["tgid"], tg["slot"]), "dmr")
        tgs.append(tg)
    tgs.sort(key=lambda t: (t["tgid"], t["slot"]))
    return tgs


def fetch_peers():
    errors = []
    q = {"peers": []}
    st = {"peerStats": []}
    acl = {"peers": []}
    # FNE 在没有任何 peer 连接时收到 /peer/query 会往日志写错误，先查数量再决定是否查询
    peer_count = 0
    peers_ok = False
    try:
        peer_count = int(FNE.get("/peer/count").get("peerCount", 0) or 0)
        peers_ok = True
    except FneError as e:
        errors.append("peer/count: %s" % e)
    if peer_count > 0:
        try:
            q = FNE.get("/peer/query")
            peers_ok = True
        except FneError as e:
            errors.append("peer/query: %s" % e)
    try:
        st = FNE.get("/stats")
    except FneError as e:
        errors.append("stats: %s" % e)
    try:
        acl = FNE.get("/peer/list")
    except FneError as e:
        errors.append("peer/list: %s" % e)

    stats_by_id = {}
    for p in st.get("peerStats") or []:
        if isinstance(p, dict) and "peerId" in p:
            stats_by_id[int(p["peerId"])] = p

    connected = []
    seen = set()
    for p in q.get("peers") or []:
        if not isinstance(p, dict):
            continue
        pid = int(p.get("peerId", 0))
        online = bool(p.get("connected", True))
        if online:
            seen.add(pid)
        s = stats_by_id.get(pid, {})
        cfg = p.get("config") if isinstance(p.get("config"), dict) else {}
        connected.append({
            "peerId": pid,
            "address": p.get("address", ""),
            "port": p.get("port", 0),
            "connected": bool(p.get("connected", True)),
            "connectionState": p.get("connectionState"),
            "pingsReceived": s.get("pingsReceived", p.get("pingsReceived", 0)),
            "missedMetadataUpdates": s.get("missedMetadataUpdates", 0),
            "lastPing": s.get("lastPing", ""),
            "controlChannel": p.get("controlChannel", 0),
            "voiceChannels": p.get("voiceChannels") or [],
            "identity": cfg.get("identity") or cfg.get("name") or "",
            "location": cfg.get("location", ""),
            "isNeighbor": bool(s.get("isNeighbor", False)),
            "isConsole": bool(s.get("isConsole", False)),
            "isSysView": bool(s.get("isSysView", False)),
            "parentPeerId": int(p.get("parentPeerId", 0) or 0),
            "peerClass": int(cfg.get("peerClass", 0) or 0),
            "externalPeer": bool(cfg.get("externalPeer", False)),
            "software": cfg.get("software", ""),
            "config": cfg,
        })
    connected.sort(key=lambda p: p["peerId"])

    meta = load_peer_meta()
    activity = update_peer_activity(seen, connected) if peers_ok else load_peer_activity()
    acl_list = []
    for p in acl.get("peers") or []:
        if isinstance(p, dict):
            pid = int(p.get("peerId", 0))
            acl_list.append({
                "peerId": pid,
                "alias": p.get("peerAlias") or p.get("alias") or "",
                "hasPassword": bool(p.get("peerPassword", False)),
                "replica": bool(p.get("peerReplica", False)),
                "canRequestKeys": bool(p.get("canRequestKeys", False)),
                "canIssueInhibit": bool(p.get("canIssueInhibit", False)),
                "hasCallPriority": bool(p.get("hasCallPriority", False)),
                "telephoneInterconnect": bool(p.get("telephoneInterconnect", False)),
                "allowUnitToUnit": bool(p.get("allowUnitToUnit", True)),
                "online": pid in seen,
                "type": (meta.get(str(pid)) or {}).get("type") or infer_peer_type(
                    next((c for c in connected if c["peerId"] == pid), None)),
                "group": (meta.get(str(pid)) or {}).get("group", ""),
                "parentPeerId": int((meta.get(str(pid)) or {}).get("parentPeerId", 0) or 0),
                "lastSeen": (activity.get(str(pid)) or {}).get("lastSeen", ""),
                "onlineSince": (activity.get(str(pid)) or {}).get("onlineSince", ""),
            })
    for c in connected:
        cm = meta.get(str(c["peerId"])) or {}
        c["type"] = cm.get("type") or infer_peer_type(c)
        c["group"] = cm.get("group", "")
        c["metaParentId"] = int(cm.get("parentPeerId", 0) or 0)
        c["lastSeen"] = (activity.get(str(c["peerId"])) or {}).get("lastSeen", "")
        c["onlineSince"] = (activity.get(str(c["peerId"])) or {}).get("onlineSince", "")
    acl_list.sort(key=lambda p: p["peerId"])
    groups = peer_group_list_with_peers(meta)
    return {"connected": connected, "acl": acl_list, "groups": groups, "errors": errors}


def infer_peer_type(c):
    if not isinstance(c, dict):
        return "other"
    cfg = c.get("config") if isinstance(c.get("config"), dict) else {}
    if c.get("isConsole") or cfg.get("consolePeer"):
        return "console"
    cc = int(c.get("controlChannel") or 0)
    vcs = c.get("voiceChannels") or []
    if cc:
        return "vc"
    if vcs:
        return "cc"
    if c.get("isNeighbor") or c.get("externalPeer") or cfg.get("externalPeer"):
        return "other"
    return "other"


def _load_json_file(path, default):
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        return raw if isinstance(raw, dict) else default
    except (OSError, ValueError):
        return default


def load_peer_meta():
    raw = _load_json_file(PEER_META_PATH, {})
    out = {}
    for k, v in raw.items():
        if not str(k).isdigit() or not isinstance(v, dict):
            continue
        t = str(v.get("type", "")).lower()
        if t not in PEER_TYPE_NAMES:
            t = ""
        alias = str(v.get("alias", "") or "")
        group = str(v.get("group", "") or "").strip()
        try:
            parent_peer_id = int(v.get("parentPeerId", 0) or 0)
        except (TypeError, ValueError):
            parent_peer_id = 0
        if parent_peer_id < 0:
            parent_peer_id = 0
        if not t and not alias and not group and not parent_peer_id:
            continue
        out[str(k)] = {
            "type": t,
            "alias": alias,
            "group": group[:64],
            "parentPeerId": parent_peer_id,
            "updatedAt": v.get("updatedAt", ""),
        }
    return out


def save_peer_meta(peer_id, peer_type=None, alias=None, group=None, parent_peer_id=None):
    member = str(int(peer_id))
    meta = load_peer_meta()
    cur = meta.get(member) or {}
    if peer_type is None:
        peer_type = cur.get("type") or "other"
    if peer_type not in PEER_TYPE_NAMES:
        peer_type = cur.get("type") or "other"
    if alias is None:
        alias = cur.get("alias", "")
    if group is None:
        group = cur.get("group", "")
    if parent_peer_id is None:
        parent_peer_id = cur.get("parentPeerId", 0)
    try:
        parent_peer_id = int(parent_peer_id or 0)
    except (TypeError, ValueError):
        parent_peer_id = 0
    if parent_peer_id < 0 or parent_peer_id == int(peer_id):
        parent_peer_id = 0
    group = str(group or "").strip()[:64]
    meta[member] = {
        "type": peer_type,
        "alias": str(alias or "")[:64],
        "group": group,
        "parentPeerId": parent_peer_id,
        "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    _atomic_write_json(PEER_META_PATH, meta, 0o644)
    return meta[member]


def delete_peer_meta(peer_id):
    member = str(int(peer_id))
    meta = load_peer_meta()
    changed = False
    if member in meta:
        meta.pop(member, None)
        changed = True
    for pid, m in list(meta.items()):
        if isinstance(m, dict) and int(m.get("parentPeerId", 0) or 0) == int(peer_id):
            m["parentPeerId"] = 0
            changed = True
    if changed:
        _atomic_write_json(PEER_META_PATH, meta, 0o644)


def load_peer_groups():
    raw = _load_json_file(PEER_GROUPS_PATH, {})
    groups = []
    seen = set()
    for item in raw.get("groups") or []:
        if isinstance(item, dict):
            name = str(item.get("name", "") or "").strip()[:64]
            order = item.get("order", 0)
        else:
            name = str(item or "").strip()[:64]
            order = 0
        if not name or name in seen:
            continue
        seen.add(name)
        try:
            order = int(order)
        except (TypeError, ValueError):
            order = 0
        groups.append({"name": name, "order": order})
    groups.sort(key=lambda g: (g["order"], g["name"]))
    return groups


def save_peer_groups(groups):
    clean = []
    seen = set()
    for idx, item in enumerate(groups or []):
        if isinstance(item, dict):
            name = str(item.get("name", "") or "").strip()[:64]
        else:
            name = str(item or "").strip()[:64]
        if not name or name in seen:
            continue
        seen.add(name)
        clean.append({"name": name, "order": idx})
    _atomic_write_json(PEER_GROUPS_PATH, {"groups": clean, "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S")}, 0o644)
    return clean


def peer_group_list_with_peers(meta=None):
    meta = meta if meta is not None else load_peer_meta()
    groups = load_peer_groups()
    by_name = {g["name"]: [] for g in groups}
    for pid, m in meta.items():
        g = (m or {}).get("group") or ""
        if not g:
            continue
        if g not in by_name:
            by_name[g] = []
            groups.append({"name": g, "order": len(groups)})
        if pid.isdigit():
            by_name[g].append(int(pid))
    for g in groups:
        by_name[g["name"]] = sorted(set(by_name[g["name"]]))
        g["peerIds"] = by_name[g["name"]]
    return groups


def parse_peer_group_name(value, required=True):
    name = str(value or "").strip()
    if not name:
        if required:
            raise ValueError("分组名称不能为空")
        return ""
    if len(name) > 64:
        raise ValueError("分组名称不超过 64 个字符")
    if any(c in name for c in (",", "\n", "\r")):
        raise ValueError("分组名称不能包含逗号或换行")
    return name


def peer_group_action(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    action = str(body.get("action", "") or "").strip().lower()
    with PEER_STATE_LOCK:
        groups = load_peer_groups()
        names = [g["name"] for g in groups]
        meta = load_peer_meta()
        if action == "create":
            name = parse_peer_group_name(body.get("name"))
            if name not in names:
                groups.append({"name": name, "order": len(groups)})
                names.append(name)
            save_peer_groups(groups)
            group = name
        elif action == "rename":
            old = parse_peer_group_name(body.get("oldName") or body.get("name"))
            new = parse_peer_group_name(body.get("newName"))
            if old not in names:
                raise ValueError("分组不存在: %s" % old)
            if new != old and new in names:
                raise ValueError("分组名称已存在: %s" % new)
            for g in groups:
                if g["name"] == old:
                    g["name"] = new
            save_peer_groups(groups)
            for pid, m in meta.items():
                if (m or {}).get("group") == old:
                    m["group"] = new
            if meta:
                _atomic_write_json(PEER_META_PATH, meta, 0o644)
            group = new
        elif action == "delete":
            name = parse_peer_group_name(body.get("name"))
            groups = [g for g in groups if g["name"] != name]
            save_peer_groups(groups)
            for pid, m in meta.items():
                if (m or {}).get("group") == name:
                    m["group"] = ""
            if meta:
                _atomic_write_json(PEER_META_PATH, meta, 0o644)
            group = ""
        elif action == "assign":
            peer_id = int(body.get("peerId", 0) or 0)
            if peer_id <= 0:
                raise ValueError("Peer ID 无效")
            group = parse_peer_group_name(body.get("group"), required=False)
            if group and group not in names:
                groups.append({"name": group, "order": len(groups)})
                save_peer_groups(groups)
            cur = meta.get(str(peer_id)) or {}
            parent_given = "parentPeerId" in body or "parentCc" in body
            parent_val = cur.get("parentPeerId", 0)
            if parent_given:
                try:
                    parent_val = int(body.get("parentPeerId", body.get("parentCc")) or 0)
                except (TypeError, ValueError):
                    raise ValueError("归属控制信道 Peer ID 必须是整数")
                if parent_val < 0 or parent_val == peer_id:
                    raise ValueError("归属控制信道 Peer ID 无效")
            save_peer_meta(peer_id, cur.get("type") or "other", cur.get("alias", ""), group,
                           parent_val if parent_given else None)
        elif action == "auto":
            identities = body.get("identities") if isinstance(body.get("identities"), dict) else {}
            swapped = False
            for pid, raw_ident in identities.items():
                if not str(pid).isdigit():
                    continue
                ident = str(raw_ident or "").strip()[:64]
                if not ident:
                    continue
                cur = meta.get(str(pid)) or {}
                if cur.get("group"):
                    continue
                cur = {"type": cur.get("type") or "other", "alias": cur.get("alias", ""),
                       "group": ident, "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S")}
                meta[str(pid)] = cur
                swapped = True
                if ident not in names:
                    names.append(ident)
                    groups.append({"name": ident, "order": len(groups)})
            if swapped:
                save_peer_groups(groups)
                _atomic_write_json(PEER_META_PATH, meta, 0o644)
            group = ""
        else:
            raise ValueError("不支持的设备分组操作")
        return {"groups": peer_group_list_with_peers(load_peer_meta()), "meta": load_peer_meta()}


def load_peer_activity():
    return _load_json_file(PEER_ACTIVITY_PATH, {})


def update_peer_activity(online_ids, connected):
    """记录每个 Peer 最近一次在线时间和当前连续在线起点。"""
    now = time.strftime("%Y-%m-%d %H:%M:%S")
    now_ts = time.time()
    with PEER_STATE_LOCK:
        data = load_peer_activity()
        changed = False
        for pid in online_ids:
            key = str(pid)
            cur = data.get(key) if isinstance(data.get(key), dict) else {}
            if not cur.get("onlineSince"):
                cur["onlineSince"] = now
                changed = True
            cur["lastSeen"] = now
            last_ts = float(cur.get("lastSeenTs", 0) or 0)
            if now_ts - last_ts >= 60.0:
                cur["lastSeenTs"] = int(now_ts)
                changed = True
            data[key] = cur
        for key, cur in list(data.items()):
            if key.isdigit() and int(key) not in online_ids and isinstance(cur, dict) and cur.get("onlineSince"):
                cur["onlineSince"] = ""
                cur["lastSeen"] = now
                cur["lastSeenTs"] = int(now_ts)
                changed = True
                data[key] = cur
        if changed:
            try:
                _atomic_write_json(PEER_ACTIVITY_PATH, data, 0o644)
            except OSError:
                pass
        return data


def load_unit_forced():
    raw = _load_json_file(UNIT_FORCED_PATH, {})
    return {str(k): v for k, v in raw.items() if str(k).isdigit() and isinstance(v, dict)}


def load_unit_last_known():
    raw = _load_json_file(UNIT_LAST_KNOWN_PATH, {})
    return {str(k): v for k, v in raw.items() if str(k).isdigit() and isinstance(v, dict)}


def save_unit_last_known(data):
    try:
        _atomic_write_json(UNIT_LAST_KNOWN_PATH, data, 0o644)
    except OSError:
        pass


def set_unit_forced(rid, forced, peer_id=0):
    key = str(int(rid))
    with PEER_STATE_LOCK:
        data = load_unit_forced()
        if forced:
            data[key] = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "peerId": int(peer_id or 0)}
        else:
            data.pop(key, None)
        _atomic_write_json(UNIT_FORCED_PATH, data, 0o644)
        return data


def _forget_unit_last_known(rid):
    key = str(int(rid))
    with PEER_STATE_LOCK:
        data = load_unit_last_known()
        if key in data:
            data.pop(key, None)
            save_unit_last_known(data)


def _resolve_unit_peer(rid, candidate=0):
    """尽量解析已注册电台所属的在线基站 Peer；不确定时返回 0，由 FNE 按 unit-reg 表解析/广播。"""
    if isinstance(candidate, int) and not isinstance(candidate, bool) and candidate > 0:
        return candidate
    try:
        peers = fetch_peers()
        online = {c["peerId"] for c in (peers.get("connected") or []) if c.get("connected")}
        try:
            aff = FNE.get("/report-affiliations")
            for p in aff.get("affiliations") or []:
                if not isinstance(p, dict):
                    continue
                pid = int(p.get("peerId", 0) or 0)
                if pid not in online:
                    continue
                for a in p.get("affiliations") or []:
                    if isinstance(a, dict) and int(a.get("srcId", 0) or 0) == rid:
                        return pid
        except FneError:
            pass
        try:
            reg = FNE.get("/report-unit-regs")
            if rid in {int(x) for x in (reg.get("units") or [])}:
                # 本机直接注册：若仅有一个在线 CC，则用它；否则交给 FNE 解析
                ccs = [c for c in (peers.get("connected") or [])
                       if c.get("connected") and not int(c.get("controlChannel") or 0) and not c.get("parentPeerId")]
                if len(ccs) == 1:
                    return int(ccs[0]["peerId"])
        except FneError:
            pass
    except FneError:
        pass
    return 0


def unit_action(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    action = str(body.get("action", "")).strip().lower()
    if action not in ("offline", "online", "reregister", "reaffiliate", "force-offline", "force_offline"):
        raise ValueError("action 只能是 offline / online / reregister / reaffiliate / force-offline")
    rid = body.get("rid")
    if isinstance(rid, bool) or not isinstance(rid, int) or not (1 <= rid <= 4294967295):
        raise ValueError("RID 无效")
    peer_id = body.get("peerId", 0)
    if isinstance(peer_id, bool) or not isinstance(peer_id, int) or peer_id < 0 or peer_id > 4294967295:
        peer_id = 0
    if peer_id == 0:
        peer_id = int((load_unit_forced().get(str(rid)) or {}).get("peerId", 0) or 0)
    if peer_id == 0:
        peer_id = _resolve_unit_peer(rid, 0)
    if action in ("offline", "online"):
        if action == "offline":
            set_unit_forced(rid, True, peer_id)
            return {"ok": True, "rid": rid, "action": action, "peerId": peer_id,
                    "commands": [], "message": "已将 RID %d 标记为待重新注册" % rid}
        set_unit_forced(rid, False)
        return {"ok": True, "rid": rid, "action": action, "peerId": peer_id,
                "commands": [], "message": "已清除 RID %d 的待重新注册标记" % rid}
    if action in ("force-offline", "force_offline"):
        # 强制下线：清除 FNE 注册、通话组亲和、路由和 SNDCP 绑定/IP，
        # 并删除管理台本地缓存，确保页面立即移除该电台且不被恢复窗口重新显示。
        commands = []
        errors = []
        for cmd in ("force-offline", "force_offline"):
            try:
                r = FNE.put("/p25/rid", {"command": cmd, "dstId": rid, "peerId": peer_id})
                if isinstance(r, dict) and r.get("status") not in (None, 200):
                    raise FneError("FNE 返回 status=%s %s" % (r.get("status"), r.get("message") or ""))
                commands.append(cmd)
                break
            except FneError as e:
                msg = str(e)
                if _is_route_unavailable(e) or "unsupported" in msg.lower() or "unknown command" in msg.lower() or "invalid command" in msg.lower():
                    errors.append(msg)
                    continue
                errors.append(msg)
                break
        _forget_unit_last_known(rid)
        set_unit_forced(rid, False)
        if not commands:
            raise ValueError("FNE 强制下线失败：%s" % (errors[-1] if errors else "未知错误"))
        target = ("Peer %d" % peer_id) if peer_id else "全部在线基站"
        return {"ok": True, "rid": rid, "action": action, "peerId": peer_id,
                "commands": commands, "message": "已强制下线 RID %d（目标：%s），已清除注册记录、亲和关系并释放 IP" % (rid, target)}
    # 重新注册 + 通话组附着查询：不使用 Inhibit（遥毙）
    sent = []
    try:
        r1 = FNE.put("/p25/rid", {"command": "unit-reg", "dstId": rid, "peerId": peer_id})
        sent.append("unit-reg")
        if isinstance(r1, dict) and r1.get("status") not in (None, 200):
            raise FneError("FNE 返回 status=%s %s" % (r1.get("status"), r1.get("message") or ""))
    except FneError as e:
        raise ValueError("发送重新注册（Unit Registration）失败：%s" % e)
    time.sleep(0.5)
    try:
        r2 = FNE.put("/p25/rid", {"command": "group-aff-req", "dstId": rid, "peerId": peer_id})
        sent.append("group-aff-req")
        if isinstance(r2, dict) and r2.get("status") not in (None, 200):
            raise FneError("FNE 返回 status=%s %s" % (r2.get("status"), r2.get("message") or ""))
    except FneError as e:
        raise ValueError("已发送重新注册（Unit Registration），但发送通话组附着查询失败: %s" % e)
    set_unit_forced(rid, False)
    target = ("Peer %d" % peer_id) if peer_id else "全部在线基站（FNE 将按注册表解析所属基站）"
    message = "已向 RID %d 发送重新注册（Unit Registration）与通话组附着查询（Group Affiliation Query）指令，目标：%s" % (rid, target)
    return {"ok": True, "rid": rid, "action": action, "peerId": peer_id,
            "commands": sent, "message": message}


def peer_activity_worker():
    while not SHUTDOWN.is_set():
        try:
            fetch_peers()
        except Exception:  # noqa: BLE001
            pass
        SHUTDOWN.wait(30)


def _is_route_unavailable(err):
    """判断 FNE 是否尚未提供新路由：旧版 FNE 对未知端点返回 400 bad request。"""
    if getattr(err, "status", None) in (404, 405):
        return True
    msg = str(err or "").strip().lower()
    if not msg:
        return False
    return ("bad request" in msg or "unknown endpoint" in msg or "not found" in msg
            or "未找到" in msg)


def _as_rid_int(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and value.strip().isdigit():
        try:
            return int(value.strip())
        except ValueError:
            return None
    return None


def _normalize_radio_ip_entry(raw):
    """规整 FNE /p25/kmf/radio-ip(s) 的单条记录；非法记录返回 None。"""
    if not isinstance(raw, dict):
        return None
    rid_raw = raw.get("rid")
    if rid_raw is None:
        rid_raw = raw.get("id")
    rid = _as_rid_int(rid_raw)
    if rid is None or not (KMF_RID_MIN <= rid <= KMF_RID_MAX):
        return None
    ip_raw = raw.get("ip")
    if ip_raw is None:
        ip_raw = raw.get("ipAddress")
    if ip_raw is None:
        ip_raw = raw.get("address")
    ip = ip_raw.strip() if isinstance(ip_raw, str) else ""
    if ip:
        try:
            ip = str(ipaddress.IPv4Address(ip))
        except ipaddress.AddressValueError:
            ip = ""
    source_raw = raw.get("ipSource")
    if source_raw is None:
        source_raw = raw.get("source")
    source = source_raw.strip().upper() if isinstance(source_raw, str) else ""
    if not ip:
        source = "NONE"
    elif source not in ("SNDCP", "RID"):
        source = "SNDCP"
    auth_raw = raw.get("authorized")
    if auth_raw is None:
        auth_raw = raw.get("ipAuthorized")
    if isinstance(auth_raw, bool):
        authorized = auth_raw
    elif isinstance(auth_raw, int):
        authorized = bool(auth_raw)
    elif isinstance(auth_raw, str):
        authorized = auth_raw.strip().lower() in ("1", "true", "yes")
    else:
        authorized = False
    access_raw = raw.get("ipAccessMode")
    if access_raw is None:
        access_raw = raw.get("accessMode")
    access_mode = access_raw.strip() if isinstance(access_raw, str) else ""
    nsapi_raw = raw.get("ipNsapi")
    if nsapi_raw is None:
        nsapi_raw = raw.get("nsapi")
    nsapi = nsapi_raw if isinstance(nsapi_raw, int) and not isinstance(nsapi_raw, bool) else None
    online_raw = raw.get("online")
    online = online_raw if isinstance(online_raw, bool) else None
    # RID 静态 IP 只是 ACL 配置，不代表当前会话已授权；只有活跃 SNDCP 绑定才可能已授权
    if source == "RID":
        authorized = False
    if online is False:
        authorized = False
    return {
        "rid": rid,
        "ip": ip,
        "ipSource": source,
        "ipAuthorized": bool(authorized) if ip else False,
        "ipAccessMode": access_mode,
        "ipNsapi": nsapi,
        "online": online,
    }


def _empty_radio_ip_entry(rid):
    return {"rid": int(rid), "ip": "", "ipSource": "NONE", "ipAuthorized": False,
            "ipAccessMode": "", "ipNsapi": None, "online": None}


def fetch_radio_ips():
    """一次性读取 FNE 全部电台的 SNDCP IP（GET /p25/kmf/radio-ips）。"""
    data = FNE.get(RADIO_IP_BATCH_PATH)
    raw_list = []
    if isinstance(data, list):
        raw_list = data
    elif isinstance(data, dict):
        for key in ("radios", "rids", "ips", "items", "data"):
            val = data.get(key)
            if isinstance(val, list):
                raw_list = val
                break
            if isinstance(val, dict):
                items = []
                for k, v in val.items():
                    if not isinstance(v, dict):
                        continue
                    item = dict(v)
                    if item.get("rid") is None and item.get("id") is None:
                        item["rid"] = k
                    items.append(item)
                raw_list = items
                break
    out = {}
    for item in raw_list:
        entry = _normalize_radio_ip_entry(item)
        if entry is not None:
            out[entry["rid"]] = entry
    return out


def fetch_radio_ips_or_empty(errors, label="radio-ips"):
    """批量 IP 查询失败时返回空映射；旧版 FNE 缺少该路由时静默忽略，其余错误记入 errors。"""
    try:
        return fetch_radio_ips()
    except FneError as e:
        if not _is_route_unavailable(e):
            errors.append("%s: %s" % (label, e))
        return {}


def fetch_radio_ip(rid):
    """读取单个电台的 SNDCP IP（GET /p25/kmf/radio-ip/<rid>），404/旧 FNE 时回退到批量接口。"""
    raw = None
    try:
        raw = FNE.get(RADIO_IP_ONE_PATH % rid)
    except FneError as e:
        if not _is_route_unavailable(e):
            raise
        batch = {}
        try:
            batch = fetch_radio_ips()
        except FneError as be:
            if not _is_route_unavailable(be):
                raise
        return batch.get(rid) or _empty_radio_ip_entry(rid)
    if isinstance(raw, dict):
        if isinstance(raw.get("radio"), dict):
            raw = raw["radio"]
        elif isinstance(raw.get("radios"), list):
            raw = next((x for x in raw["radios"] if isinstance(x, dict)
                        and _as_rid_int(x.get("rid") if x.get("rid") is not None else x.get("id")) == rid), None)
            if raw is None:
                return _empty_radio_ip_entry(rid)
        if isinstance(raw, dict) and raw.get("rid") is None and raw.get("id") is None:
            raw = dict(raw)
            raw["rid"] = rid
    entry = _normalize_radio_ip_entry(raw)
    if entry is None:
        return _empty_radio_ip_entry(rid)
    entry["rid"] = rid
    return entry


def _find_ping_binary():
    for path in PING_BINARIES:
        try:
            if os.path.isfile(path) and os.access(path, os.X_OK):
                return path
        except OSError:
            continue
    return None


def _summarize_ping_output(stdout, stderr, returncode):
    lines = [ln.strip() for ln in (stdout or "").splitlines() if ln.strip()]
    err_lines = [ln.strip() for ln in (stderr or "").splitlines() if ln.strip()]
    pick = ""
    for ln in lines + err_lines:
        low = ln.lower()
        if ("time=" in low or "time<" in low or "unreachable" in low
                or "packet loss" in low or "operation not permitted" in low
                or "permission denied" in low or "no route" in low):
            pick = ln
            break
    if not pick:
        pick = (lines or err_lines or ["exit=%s" % returncode])[0]
    if len(pick) > 200:
        pick = pick[:200] + "…"
    return pick


def _validate_radio_ping_ip(ip):
    """仅接受 FNE 返回的严格 IPv4，并拒绝回环 / 未指定 / 链路本地 / 组播 / 保留地址。"""
    if not isinstance(ip, str) or not ip.strip():
        raise ValueError("电台未分配 IP")
    try:
        addr = ipaddress.IPv4Address(ip.strip())
    except ipaddress.AddressValueError:
        raise ValueError("FNE 返回的电台 IP 无效")
    for net in PING_BLOCKED_V4:
        if addr in net:
            raise ValueError("FNE 返回的电台 IP 不允许探测")
    return str(addr)


def _run_ping_probe(ip):
    """对已校验的 IPv4 执行一次 ICMP ping（subprocess 列表参数，无 shell）；不抛异常。"""
    ping_bin = _find_ping_binary()
    if not ping_bin:
        msg = "系统中未找到可用的 ping 命令（/bin/ping 或 /usr/bin/ping）"
        return {"reachable": False, "rttMs": None, "output": "", "detail": msg, "error": msg, "returncode": None}
    args = [ping_bin, "-c", "2", "-W", "20", ip]
    try:
        proc = subprocess.run(args, capture_output=True, text=True, timeout=PING_TIMEOUT)
        stdout = proc.stdout or ""
        stderr = proc.stderr or ""
        returncode = proc.returncode
    except subprocess.TimeoutExpired as e:
        stdout = e.stdout.decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
        stderr = e.stderr.decode("utf-8", "replace") if isinstance(e.stderr, bytes) else (e.stderr or "")
        msg = "ping 探测超时（%.1f 秒）" % PING_TIMEOUT
        return {"reachable": False, "rttMs": None,
                "output": _summarize_ping_output(stdout, stderr, -1),
                "detail": msg, "error": msg, "returncode": -1}
    except FileNotFoundError:
        msg = "系统中未找到可用的 ping 命令"
        return {"reachable": False, "rttMs": None, "output": "", "detail": msg, "error": msg, "returncode": None}
    except PermissionError:
        msg = "无权限执行 ping 命令（请确认 ping 具备 cap_net_raw 权限）"
        return {"reachable": False, "rttMs": None, "output": "", "detail": msg, "error": msg, "returncode": None}
    except OSError as e:
        msg = "无法执行 ping 命令: %s" % e
        return {"reachable": False, "rttMs": None, "output": "", "detail": msg, "error": msg, "returncode": None}
    output = _summarize_ping_output(stdout, stderr, returncode)
    combined = (stdout + "\n" + stderr).lower()
    rtt = None
    m = PING_RTT_RE.search(stdout)
    if m:
        try:
            rtt = float(m.group(1))
        except ValueError:
            rtt = None
    if returncode == 0:
        return {"reachable": True, "rttMs": rtt, "output": output, "detail": "ICMP 回显成功", "error": "", "returncode": 0}
    if "operation not permitted" in combined or "permission denied" in combined:
        msg = "ping 无权限（dvmweb 用户缺少 cap_net_raw 权限）"
        return {"reachable": False, "rttMs": None, "output": output, "detail": msg, "error": msg, "returncode": returncode}
    detail = "ICMP 无应答（fne0 为点对点 TUN 接口，电台可能未建立 SNDCP 绑定或不响应 ICMP）"
    return {"reachable": False, "rttMs": None, "output": output, "detail": detail, "error": "", "returncode": returncode}


def ping_radio(body):
    """手动 ICMP 连通性测试：客户端只提供 rid，目标 IP 完全由 FNE 决定。"""
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    rid = body.get("rid")
    if isinstance(rid, bool) or not isinstance(rid, int) or not (KMF_RID_MIN <= rid <= KMF_RID_MAX):
        raise ValueError("RID 无效")
    now = time.time()
    with PING_LOCK:
        last = PING_LAST.get(rid)
        if last is not None and now - last < PING_INTERVAL_SEC:
            raise ValueError("探测过于频繁，请稍后再试")
        PING_LAST[rid] = now
        if len(PING_LAST) > 512:
            cutoff = now - 30.0
            for key in [k for k, v in PING_LAST.items() if v < cutoff]:
                PING_LAST.pop(key, None)
    info = fetch_radio_ip(rid)
    ip = (info.get("ip") or "").strip() if isinstance(info, dict) else ""
    if not ip:
        raise ValueError("电台当前离线或未建立 SNDCP 数据会话（未分配 IP），无法执行连通性测试")
    ip = _validate_radio_ping_ip(ip)
    if not PING_SLOTS.acquire(blocking=False):
        raise ValueError("当前探测请求过多，请稍后再试")
    try:
        probe = _run_ping_probe(ip)
    finally:
        PING_SLOTS.release()
    result = {
        "ok": True,
        "rid": rid,
        "ip": ip,
        "ipSource": info.get("ipSource") or "NONE",
        "ipAuthorized": bool(info.get("ipAuthorized", False)),
        "online": info.get("online"),
        "reachable": bool(probe.get("reachable")),
        "rttMs": probe.get("rttMs"),
        "output": probe.get("output") or "",
        "detail": probe.get("detail") or "",
        "checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if probe.get("error"):
        result["error"] = probe["error"]
    try:
        sys.stderr.write("[%s] kmf/ping rid=%d ip=%s reachable=%s rttMs=%s rc=%s\n" % (
            time.strftime("%H:%M:%S"), rid, result["ip"], result["reachable"],
            result["rttMs"], probe.get("returncode")))
    except Exception:  # noqa: BLE001
        pass
    return result


def fetch_kmf_command_status(rid):
    """查询 FNE 的 KMM 命令结果详情（GET /p25/kmf/command-status/<rid>）；无记录时返回 available=false。"""
    try:
        data = FNE.get(KMF_COMMAND_STATUS_PATH % rid)
    except FneError as e:
        if e.status == 404 or _is_route_unavailable(e):
            return {"rid": rid, "available": False, "commandStatus": None}
        raise
    if not isinstance(data, dict):
        data = {"data": data}
    out = {"rid": rid, "available": True, "commandStatus": data}
    for key in ("command", "kind", "operation", "state", "message", "result", "detail",
                "operationId", "createdAt", "updatedAt", "completedAt", "peerId"):
        if key in data and key not in out:
            out[key] = data[key]
    return out


def _rid_from_query(qs):
    raw = (qs.get("rid") or [""])[0]
    text = str(raw).strip() if raw is not None else ""
    if not re.fullmatch(r"[0-9]{1,10}", text):
        raise ValueError("RID 无效")
    rid = int(text)
    if not (KMF_RID_MIN <= rid <= KMF_RID_MAX):
        raise ValueError("RID 无效")
    return rid


def fetch_units(peers=None):
    errors = []
    reg = {"units": []}
    aff = {"affiliations": []}
    rids = {"rids": []}
    grants = {"grants": []}
    if peers is None:
        try:
            peers = fetch_peers()
        except FneError as e:
            peers = None
            errors.append("peers: %s" % e)

    conn_peers = {}
    acl_peers = {}
    peer_online_since = {}
    activity = load_peer_activity()
    for c in (peers or {}).get("connected") or []:
        conn_peers[c["peerId"]] = c.get("identity") or ""
        if c.get("connected") and c.get("onlineSince"):
            peer_online_since[c["peerId"]] = c.get("onlineSince")
        elif c.get("connected"):
            peer_online_since[c["peerId"]] = (activity.get(str(c["peerId"])) or {}).get("onlineSince", "")
    for a in (peers or {}).get("acl") or []:
        acl_peers[a["peerId"]] = a.get("alias") or ""

    def peer_info(pid):
        label = acl_peers.get(pid) or conn_peers.get(pid) or ""
        return {"peerId": pid, "label": label, "online": pid in conn_peers}

    remarks = load_remarks()
    forced = load_unit_forced()
    try:
        reg = FNE.get("/report-unit-regs")
    except FneError as e:
        errors.append("report-unit-regs: %s" % e)
    try:
        aff = FNE.get("/report-affiliations")
    except FneError as e:
        errors.append("report-affiliations: %s" % e)
    try:
        rids = FNE.get("/rid/query")
    except FneError as e:
        errors.append("rid/query: %s" % e)
    try:
        grants = FNE.get("/report-grants")
    except FneError as e:
        errors.append("report-grants: %s" % e)

    acl_by_id = {}
    for r in rids.get("rids") or []:
        if isinstance(r, dict) and "id" in r:
            acl_by_id[int(r["id"])] = r

    # 一次批量调用 FNE 获取全部电台的 SNDCP IP；失败不影响设备页其他数据
    radio_ips = fetch_radio_ips_or_empty(errors)

    units = {}

    def ensure(rid):
        u = units.get(rid)
        if u is None:
            a = acl_by_id.get(rid)
            ipe = radio_ips.get(rid) or _empty_radio_ip_entry(rid)
            u = {
                "rid": rid,
                "alias": (a or {}).get("alias", "") or "",
                "enabled": bool((a or {}).get("enabled", True)) if a else None,
                "inAcl": a is not None,
                "registered": False,
                "online": False,
                "recovering": False,
                "lastSeen": "",
                "peerIds": [],
                "talkgroups": [],
                "remark": remarks.get(str(rid), ""),
                "forcedOffline": str(rid) in forced,
                "forcedPeerId": int((forced.get(str(rid)) or {}).get("peerId", 0) or 0),
                "ip": ipe["ip"],
                "ipSource": ipe["ipSource"],
                "ipAuthorized": bool(ipe["ipAuthorized"]),
                "ipAccessMode": ipe["ipAccessMode"],
                "ipNsapi": ipe["ipNsapi"],
            }
            units[rid] = u
        return u

    direct_regs = set()
    reg_ok = True
    try:
        FNE.get("/report-unit-regs")
    except FneError:
        reg_ok = False
    for rid in reg.get("units") or []:
        direct_regs.add(int(rid))
        ensure(int(rid))["registered"] = True
    for key in forced:
        ensure(int(key))
    # ACL 中登记的 RID 与 FNE 批量返回的 RID 只用于补充本地信息（别名/IP 关联），不直接显示为在线设备
    for rid in acl_by_id:
        ensure(rid)
    for rid in radio_ips:
        ensure(rid)

    aff_ok = True
    for peer in aff.get("affiliations") or []:
        if not isinstance(peer, dict):
            continue
        pid = int(peer.get("peerId", 0))
        for a in peer.get("affiliations") or []:
            if not isinstance(a, dict):
                continue
            src = int(a.get("srcId", 0) or 0)
            if src <= 0:
                continue
            u = ensure(src)
            if pid not in u["peerIds"]:
                u["peerIds"].append(pid)
            tg = int(a.get("dstId", 0))
            if tg > 0 and tg not in u["talkgroups"]:
                u["talkgroups"].append(tg)

    # last-known 恢复兜底：记录最近一次已注册的电台及其所属基站，用于基站重连后的恢复窗口
    now = time.time()
    now_str = time.strftime("%Y-%m-%d %H:%M:%S")
    last_known = load_unit_last_known()
    current_registered = {}
    for u in units.values():
        if u["registered"] and not u["forcedOffline"]:
            reg_peers = sorted(u["peerIds"])
            if u["rid"] in direct_regs and not reg_peers:
                # 本机直接注册但暂未上报通话组附着：保留已有 peerIds 或稍后由在线 CC 推断
                reg_peers = sorted((last_known.get(str(u["rid"])) or {}).get("peerIds") or [])
            current_registered[u["rid"]] = {
                "peerIds": reg_peers,
                "talkgroups": sorted(u["talkgroups"]),
                "alias": u["alias"],
                "lastSeen": now_str,
                "lastSeenTs": int(now),
            }

    # 判断每个“已注册”设备是否当前在线：直接注册可视为在线（FNE 当前注册表有效），
    # 级联/关联设备要求其所属 Peer 当前在线
    for u in units.values():
        reg_peers = [pid for pid in u["peerIds"] if pid in conn_peers]
        if u["rid"] in direct_regs:
            u["online"] = True
            if not u["peerIds"]:
                # 无 affiliation 时用唯一在线 CC 推断所属基站
                ccs = [c["peerId"] for c in ((peers or {}).get("connected") or [])
                       if c.get("connected") and not int(c.get("controlChannel") or 0) and not c.get("parentPeerId")]
                lk_peers = (last_known.get(str(u["rid"])) or {}).get("peerIds") or []
                guess = lk_peers or ccs
                if len(guess) == 1:
                    u["peerIds"].append(int(guess[0]))
        elif u["peerIds"]:
            u["registered"] = True
            u["online"] = bool(reg_peers)
            if reg_peers:
                u["peerIds"] = reg_peers
        else:
            u["online"] = False

    # 电台正常关机/注销后 FNE 已明确清除该 RID，管理台不应再凭本地缓存显示“恢复中”。
    # 只保存 FNE 当前真实已注册设备，不再保留已注销/离线设备缓存用于“恢复中”。
    if reg_ok:
        new_lk = {}
        for rid, rec in current_registered.items():
            new_lk[str(rid)] = rec
        if new_lk != last_known:
            save_unit_last_known(new_lk)

    grant_list = []
    for g in grants.get("grants") or []:
        if isinstance(g, dict):
            grant_list.append({
                "srcId": int(g.get("srcId", 0)),
                "dstId": int(g.get("dstId", 0)),
                "ssrc": int(g.get("ssrc", 0)),
            })

    unit_list = sorted(units.values(), key=lambda u: u["rid"])
    for u in unit_list:
        u["peerIds"].sort()
        u["peerInfo"] = [peer_info(pid) for pid in u["peerIds"]]
        if u["forcedOffline"]:
            fent = forced.get(str(u["rid"])) or {}
            u["offlineSince"] = fent.get("at", "")
            u["forcedPeerId"] = int(fent.get("peerId", 0) or 0)
        else:
            u["offlineSince"] = ""
            u["forcedPeerId"] = 0
        # 级联站点的电台在本地 FNE 注册，中心只收到复制来的 Affiliation；有关联上报且所属 Peer 在线视为已注册在线
        u["directRegistered"] = u["rid"] in direct_regs
        u["unaffiliated"] = bool(u["registered"] and not u["talkgroups"])
        # IP 授权口径：仅当前注册且在线、且为活跃 SNDCP 绑定（online 不为 false）才视为已授权
        if u["ipSource"] == "RID":
            u["ipAuthorized"] = False
        if (not u["registered"]) or (not u["online"]) or (radio_ips.get(u["rid"]) or {}).get("online") is False:
            u["ip"] = ""
            u["ipSource"] = "NONE"
            u["ipAuthorized"] = False
            u["ipAccessMode"] = ""
            u["ipNsapi"] = None
        elif u["ipSource"] != "SNDCP":
            u["ipAuthorized"] = False

    # 页面只显示 FNE 当前真实注册且在线的设备；电台关机/注销后立即从列表移除并释放 IP。
    visible_units = [u for u in unit_list if u["registered"] and u["online"] and not u["forcedOffline"] and not u["recovering"]]
    total_registered = len(visible_units)
    total_unaffiliated = sum(1 for u in visible_units if u["unaffiliated"])
    return {
        "units": visible_units,
        "allUnits": unit_list,
        "totalRegistered": total_registered,
        "totalDirect": sum(1 for u in visible_units if u["directRegistered"]),
        "totalAffiliations": sum(len(u["talkgroups"]) for u in visible_units),
        "totalUnaffiliated": total_unaffiliated,
        "totalRecovering": sum(1 for u in visible_units if u["recovering"]),
        "grants": grant_list,
        "errors": errors,
    }


# ---------------------------------------------------------------------------
#  日志与系统信息
# ---------------------------------------------------------------------------

def resolve_log_path(name):
    if not name or not LOG_NAME_RE.match(name):
        return None
    log_dir = CONFIG.get("logDir", "/var/log/dvm")
    if name.endswith(".log"):
        path = os.path.join(log_dir, name)
    else:
        path = os.path.join(log_dir, "%s-%s.log" % (name, time.strftime("%Y-%m-%d")))
    real_dir = os.path.realpath(log_dir)
    if not os.path.realpath(path).startswith(real_dir + os.sep):
        return None
    return path


def list_log_files():
    log_dir = CONFIG.get("logDir", "/var/log/dvm")
    entries = []
    try:
        names = os.listdir(log_dir)
    except OSError:
        names = []
    for name in names:
        if not name.endswith(".log") or not LOG_NAME_RE.match(name):
            continue
        path = os.path.join(log_dir, name)
        try:
            st = os.stat(path)
        except OSError:
            continue
        entries.append({
            "name": name,
            "size": st.st_size,
            "mtime": st.st_mtime,
        })
    entries.sort(key=lambda e: (e["mtime"], e["name"]), reverse=True)
    return entries


def tail_lines(path, count):
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            start = max(0, size - 262144)
            f.seek(start)
            chunk = f.read()
    except OSError:
        return []
    lines = chunk.decode("utf-8", "replace").splitlines()
    if start > 0 and lines:
        lines = lines[1:]
    if count <= 0:
        return []
    return lines[-count:]


def run_cmd(args, timeout=3):
    try:
        r = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return (r.stdout or "").strip()
    except Exception:
        return ""


def system_info():
    services = []
    for svc in CONFIG.get("services", []):
        state = run_cmd(["systemctl", "is-active", svc]) or "unknown"
        services.append({"name": svc, "state": state})

    now = time.time()
    cached = VERSION_CACHE["data"]
    if cached is None or now - VERSION_CACHE["ts"] > 300:
        bin_dir = CONFIG.get("dvmBinDir", "/opt/dvm/bin")
        vers = {}
        for b in ("dvmfne", "dvmhost"):
            path = os.path.join(bin_dir, b)
            if os.path.exists(path):
                out = run_cmd([path, "-v"]).splitlines()
                vers[b] = out[0].strip() if out else ""
            else:
                vers[b] = ""
        cached = {"versions": vers, "favicon": None}
        VERSION_CACHE["data"] = cached
        VERSION_CACHE["ts"] = now
    try:
        load1, load5, load15 = os.getloadavg()
    except OSError:
        load1 = load5 = load15 = 0.0
    return {
        "services": services,
        "versions": cached["versions"],
        "host": os.uname().nodename,
        "load": [round(load1, 2), round(load5, 2), round(load15, 2)],
        "time": time.strftime("%Y-%m-%d %H:%M:%S"),
    }


# ---------------------------------------------------------------------------
#  RID ACL（电台白名单与 rejectUnknownRID 严格模式开关）
# ---------------------------------------------------------------------------

ACL_REQ_PATH = os.path.join(STATE_DIR, "acl-request.json")
ACL_RES_PATH = os.path.join(STATE_DIR, "acl-result.json")
ACL_STATE_PATH = os.path.join(STATE_DIR, "acl-state.json")
FNE_REQ_PATH = os.path.join(STATE_DIR, "fne-request.json")
FNE_RES_PATH = os.path.join(STATE_DIR, "fne-result.json")


def read_strict_mode():
    try:
        with open(ACL_STATE_PATH, "r", encoding="utf-8") as f:
            st = json.load(f)
        if isinstance(st, dict) and isinstance(st.get("enabled"), bool):
            return st["enabled"]
    except (OSError, ValueError):
        pass
    path = resolve_log_path("DVM")
    if path:
        for line in reversed(tail_lines(path, 5000)):
            m = re.search(r"Reject Unknown RIDs:\s*(yes|no)", line, re.I)
            if m:
                return m.group(1).lower() == "yes"
    return False


def toggle_strict_mode(want, timeout=25):
    nonce = secrets.token_hex(8)
    try:
        os.unlink(ACL_RES_PATH)
    except OSError:
        pass
    tmp = ACL_REQ_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"enabled": want, "nonce": nonce}, f)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, ACL_REQ_PATH)
    deadline = time.time() + timeout
    res = None
    while time.time() < deadline:
        try:
            with open(ACL_RES_PATH, "r", encoding="utf-8") as f:
                cur = json.load(f)
            if isinstance(cur, dict) and cur.get("nonce") == nonce:
                res = cur
                break
        except (OSError, ValueError):
            pass
        time.sleep(0.25)
    if res is None:
        raise ValueError("等待 FNE 应用 ACL 开关超时（请确认 dvm-acl-toggle.path 服务已启用）")
    if not res.get("ok"):
        raise ValueError("ACL 开关应用失败: %s" % (res.get("error") or "未知错误"))


def fetch_rid_acl():
    enabled = read_strict_mode()
    q = FNE.get("/rid/query")
    rids = []
    for r in q.get("rids") or []:
        if not isinstance(r, dict) or "id" not in r:
            continue
        rids.append({
            "rid": int(r.get("id", 0)),
            "enabled": bool(r.get("enabled", True)),
            "alias": r.get("alias", "") or "",
            "canRequestKeys": bool(r.get("canRequestKeys", False)),
            "canRekey": bool(r.get("canRekey", False)),
            "allowedKIds": r.get("allowedKIds") or [],
        })
    rids.sort(key=lambda x: x["rid"])
    return {"enabled": enabled, "rids": rids}


def wait_fne_ready(timeout=15):
    deadline = time.time() + timeout
    last_err = None
    while time.time() < deadline:
        try:
            FNE.get("/version")
            return
        except FneError as e:
            last_err = e
            time.sleep(0.4)
    raise ValueError("FNE 重启后暂不可达: %s" % last_err)


def control_fne(action, timeout=25):
    nonce = secrets.token_hex(8)
    try:
        os.unlink(FNE_RES_PATH)
    except OSError:
        pass
    tmp = FNE_REQ_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"action": action, "nonce": nonce}, f)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, FNE_REQ_PATH)
    deadline = time.time() + timeout
    res = None
    while time.time() < deadline:
        try:
            with open(FNE_RES_PATH, "r", encoding="utf-8") as f:
                cur = json.load(f)
            if isinstance(cur, dict) and cur.get("nonce") == nonce:
                res = cur
                break
        except (OSError, ValueError):
            pass
        time.sleep(0.25)
    if res is None:
        raise ValueError("等待 FNE 控制操作超时（请确认 dvm-fne-ctl.path 服务已启用）")
    if not res.get("ok"):
        raise ValueError("FNE %s 失败: %s" % (action, res.get("error") or "未知错误"))
    if action in ("start", "restart"):
        wait_fne_ready()
    elif action == "stop":
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                FNE.get("/version")
                time.sleep(0.3)
            except FneError:
                break


def fetch_features():
    try:
        with open(FEATURES_STATE_PATH, "r", encoding="utf-8") as f:
            st = json.load(f)
    except (OSError, ValueError):
        raise ValueError("尚未读取到 FNE 功能配置状态（请确认 dvm-features.path 服务已部署）")
    raw = st.get("features") if isinstance(st, dict) else None
    if not isinstance(raw, dict):
        raise ValueError("FNE 功能配置状态文件格式无效")
    feats = {k: bool(raw.get(k, False)) for k in FEATURE_KEYS}
    return {"features": feats, "updated": st.get("updated", "")}


def save_features(changes, timeout=25):
    if not isinstance(changes, dict) or not changes:
        raise ValueError("没有需要保存的功能开关更改")
    clean = {}
    for key, val in changes.items():
        if key not in FEATURE_KEYS:
            raise ValueError("不支持的功能项: %s" % key)
        if not isinstance(val, bool):
            raise ValueError("功能开关值必须是布尔值: %s" % key)
        clean[key] = val
    nonce = secrets.token_hex(8)
    try:
        os.unlink(FEATURES_RES_PATH)
    except OSError:
        pass
    tmp = FEATURES_REQ_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"features": clean, "nonce": nonce}, f)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, FEATURES_REQ_PATH)
    deadline = time.time() + timeout
    res = None
    while time.time() < deadline:
        try:
            with open(FEATURES_RES_PATH, "r", encoding="utf-8") as f:
                cur = json.load(f)
            if isinstance(cur, dict) and cur.get("nonce") == nonce:
                res = cur
                break
        except (OSError, ValueError):
            pass
        time.sleep(0.25)
    if res is None:
        raise ValueError("等待 FNE 应用功能开关超时（请确认 dvm-features.path 服务已启用）")
    if not res.get("ok"):
        raise ValueError("FNE 功能开关应用失败: %s" % (res.get("error") or "未知错误"))
    return res


def fetch_config():
    try:
        with open(CONFIG_STATE_PATH, "r", encoding="utf-8") as f:
            st = json.load(f)
    except (OSError, ValueError):
        raise ValueError("尚未读取到 FNE 配置状态（请确认 dvm-config.path 服务已部署）")
    if not isinstance(st, dict) or not isinstance(st.get("sections"), list):
        raise ValueError("FNE 配置状态文件格式无效")
    return {"sections": st.get("sections") or [], "updated": st.get("updated", ""),
            "total": st.get("total")}


def save_config(changes, timeout=40):
    if not isinstance(changes, dict) or not changes:
        raise ValueError("没有需要保存的配置更改")
    clean = {}
    for path, val in changes.items():
        if not isinstance(path, str) or not path or "\n" in path:
            raise ValueError("配置项名称无效")
        if isinstance(val, bool):
            clean[path] = val
        elif isinstance(val, int):
            clean[path] = val
        elif isinstance(val, float):
            clean[path] = val
        elif isinstance(val, str) and len(val) <= 4096:
            clean[path] = val
        else:
            raise ValueError("配置项值无效: %s" % path)
    nonce = secrets.token_hex(8)
    try:
        os.unlink(CONFIG_RES_PATH)
    except OSError:
        pass
    tmp = CONFIG_REQ_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"changes": clean, "nonce": nonce}, f, ensure_ascii=False)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, CONFIG_REQ_PATH)
    deadline = time.time() + timeout
    res = None
    while time.time() < deadline:
        try:
            with open(CONFIG_RES_PATH, "r", encoding="utf-8") as f:
                cur = json.load(f)
            if isinstance(cur, dict) and cur.get("nonce") == nonce:
                res = cur
                break
        except (OSError, ValueError):
            pass
        time.sleep(0.25)
    if res is None:
        raise ValueError("等待 FNE 应用配置超时（请确认 dvm-config.path 服务已启用）")
    if not res.get("ok"):
        raise ValueError("FNE 配置应用失败: %s" % (res.get("error") or "未知错误"))
    return res


def _write_kmf_request(payload):
    tmp = KMF_REQ_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, KMF_REQ_PATH)


def request_kmf(action, extra=None, timeout=30):
    nonce = secrets.token_hex(8)
    try:
        os.unlink(KMF_RES_PATH)
    except OSError:
        pass
    payload = {"action": action, "nonce": nonce}
    if extra:
        payload.update(extra)
    _write_kmf_request(payload)
    deadline = time.time() + timeout
    res = None
    retried = False
    while time.time() < deadline:
        try:
            with open(KMF_RES_PATH, "r", encoding="utf-8") as f:
                cur = json.load(f)
            if isinstance(cur, dict) and cur.get("nonce") == nonce:
                res = cur
                break
        except (OSError, ValueError):
            pass
        if not retried and time.time() >= deadline - timeout + 15:
            # systemd may collapse a request written while the helper is still
            # running; rewriting the file retriggers the path unit
            retried = True
            _write_kmf_request(payload)
        time.sleep(0.25)
    if res is None:
        raise ValueError("等待 KMF 控制服务响应超时（请确认 dvm-kmf.path 服务已启用）")
    if not res.get("ok"):
        raise ValueError("KMF 操作失败: %s" % (res.get("error") or "未知错误"))
    return res


OTAR_KEYSET_STATE_PATH = os.environ.get("DVM_OTAR_KEYSET_STATE", "/etc/dvm/otar_keyset.state")


def read_live_otar_keysets():
    entries = []
    try:
        with open(OTAR_KEYSET_STATE_PATH, "r", encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
                    entries.append({"rsi": int(parts[0]), "keyset": int(parts[1])})
    except OSError:
        return None
    if not entries:
        return None
    entries.sort(key=lambda x: x["rsi"])
    return entries


def load_kmf_state_file():
    try:
        with open(KMF_STATE_PATH, "r", encoding="utf-8") as f:
            st = json.load(f)
    except (OSError, ValueError):
        return None
    return st if isinstance(st, dict) else None


def _kmf_op_key(op):
    """操作快照去重键：FNE 重启后 operationId 会从 1 重新计数，必须带上 createdAt。"""
    try:
        created = int(op.get("createdAt") or 0)
    except (TypeError, ValueError):
        created = 0
    return (created, str(op.get("operationId") or ""),
            str(op.get("operation") or ""), str(op.get("targetId") or ""))


def _kmf_op_int(op, name):
    try:
        return int(op.get(name) or 0)
    except (TypeError, ValueError):
        return 0


def _kmf_op_rank(op):
    """判断两个同键快照哪个更新：已完成状态优先，其次看完成时间。"""
    state = str(op.get("state") or "").lower()
    final = state in ("completed", "complete", "success", "succeeded", "failed",
                      "error", "timeout", "timed-out", "expired", "cancelled", "rejected")
    return (1 if final else 0, _kmf_op_int(op, "completedAt"))


def load_kmf_operations():
    try:
        with open(KMF_HISTORY_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return []
    raw = data.get("operations") if isinstance(data, dict) else None
    if not isinstance(raw, list):
        return []
    return [op for op in raw if isinstance(op, dict) and op.get("operation")]


def merge_kmf_operations(current):
    """把本次 FNE 快照合并进落盘历史（同一操作只留最新状态，最多 KMF_HISTORY_LIMIT 条）。"""
    if not isinstance(current, list):
        current = []
    with KMF_HISTORY_LOCK:
        stored = load_kmf_operations()
        merged = {}
        for op in stored:
            merged[_kmf_op_key(op)] = op
        changed = len(stored) > KMF_HISTORY_LIMIT
        for op in current:
            if not isinstance(op, dict) or not op.get("operation"):
                continue
            key = _kmf_op_key(op)
            prev = merged.get(key)
            if prev is None or _kmf_op_rank(op) > _kmf_op_rank(prev):
                changed = True
            if prev is None or _kmf_op_rank(op) >= _kmf_op_rank(prev):
                merged[key] = op
        operations = sorted(
            merged.values(),
            key=lambda o: (_kmf_op_int(o, "createdAt"), _kmf_op_int(o, "operationId")),
            reverse=True,
        )[:KMF_HISTORY_LIMIT]
        if changed:
            try:
                _atomic_write_json(KMF_HISTORY_PATH, {
                    "updated": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "operations": operations,
                }, 0o644)
            except (OSError, TypeError, ValueError):
                # 状态目录不可写时不影响页面实时显示，只是本次无法落盘
                pass
        return operations


def normalize_kmf_operations(raw_ops):
    operations = []
    for op in raw_ops or []:
        if not isinstance(op, dict):
            continue
        name = str(op.get("operation", ""))
        low = name.lower()
        # kmm-* 涵盖 rekey / changeover / changersi，以及新增的 kmm-inventory / kmm-zeroize / kmm-modify
        if not ("kmm" in low or "rekey" in low or "otar" in low or "changeover" in low
                or "inventory" in low or "zeroize" in low or "modify" in low):
            continue
        operations.append({
            "operationId": op.get("operationId"),
            "protocol": op.get("protocol", ""),
            "operation": name,
            "state": op.get("state", ""),
            "targetId": op.get("targetId"),
            "peerId": op.get("peerId"),
            "requestValue": op.get("requestValue"),
            "resultValue": op.get("resultValue"),
            "createdAt": op.get("createdAt"),
            "completedAt": op.get("completedAt"),
        })
    operations.sort(key=lambda x: (_kmf_op_int(x, "createdAt"), _kmf_op_int(x, "operationId")), reverse=True)
    return operations


def collect_kmf_operations():
    """后台定期采集 FNE 操作快照并落盘，页面未打开时也不会漏记。"""
    try:
        op_res = FNE.get("/rid/operation/last/64")
    except FneError:
        return []
    raw_ops = op_res.get("operations") if isinstance(op_res.get("operations"), list) else []
    return merge_kmf_operations(normalize_kmf_operations(raw_ops))


def kmf_history_worker():
    while not SHUTDOWN.is_set():
        try:
            collect_kmf_operations()
        except Exception:  # noqa: BLE001 - 后台采集不能影响主服务
            pass
        SHUTDOWN.wait(KMF_HISTORY_INTERVAL)


def kmf_rid_prerequisites(state, rids, rid):
    """检查远程 OTAR 下发的真实前置条件（与 FNE requestRekey 的门槛一致）。"""
    cfg = (state or {}).get("config") or {}
    kmf_cfg = cfg.get("kmf") or {}
    crypto_cfg = cfg.get("crypto") or {}
    cont = (state or {}).get("container") or {}
    entry = next((r for r in (rids or []) if int(r.get("rid", 0)) == int(rid)), None)
    teks = [t for t in (cont.get("teks") or []) if int(t.get("algId", 0)) == 132]
    ukeks = cont.get("ukeks") or []
    matching_ukek = [u for u in ukeks if int(u.get("algId", 0)) == 132 and int(u.get("rsiId", 0)) in (int(rid), 0)]
    allowed = [int(x) for x in ((entry or {}).get("allowedKIds") or [])]
    eligible_teks = teks if not allowed else [t for t in teks if int(t.get("kId", 0)) in allowed]
    checks = [
        {"id": "kmf.enable", "label": "启用 KMF / OTAR 服务（kmf.enable）", "required": True,
         "ok": bool(kmf_cfg.get("enable")), "detail": "关闭时 FNE 直接拒绝远程换钥"},
        {"id": "kmf.warmStart", "label": "Warm Start 重密钥（kmf.warmStart）", "required": True,
         "ok": bool(kmf_cfg.get("warmStart")), "detail": "当前 FNE 的 KMF 主动换钥要求开启 Warm Start"},
        {"id": "crypto_container.enable", "label": "启用加密密钥容器（crypto_container.enable）", "required": True,
         "ok": bool(crypto_cfg.get("enable")), "detail": "关闭后 FNE 无法加载 TEK / UKEK"},
        {"id": "container.decrypt", "label": "密钥容器可解密加载", "required": True,
         "ok": bool(cont.get("decryptOk")), "detail": cont.get("error") or "使用 /etc/dvm/key_container.ekc"},
        {"id": "ukek", "label": "存在可用的 UKEK", "required": True,
         "ok": bool(matching_ukek), "detail": "需要 RSI 匹配（或 RSI 0 默认项）的 AES-256 UKEK"},
        {"id": "rid", "label": "RID %s 在 ACL 中存在且启用" % rid, "required": True,
         "ok": bool(entry and entry.get("enabled")), "detail": "RID ACL 中没有该电台或已被禁用"},
        {"id": "canRekey", "label": "RID %s 允许可信换钥（canRekey）" % rid, "required": True,
         "ok": bool(entry and entry.get("canRekey")), "detail": "需要在 RID ACL 中勾选可换密钥（canRekey）"},
        {"id": "tek", "label": "存在可下发的 AES-256 TEK", "required": True,
         "ok": bool(eligible_teks),
         "detail": ("允许的 KID：%s" % (", ".join(str(x) for x in allowed) if allowed else "全部 AES-256 TEK"))},
    ]
    return checks


def kmf_preflight_ok(state, rids, rid):
    return all(c["ok"] for c in kmf_rid_prerequisites(state, rids, rid) if c.get("required"))


def _kmf_schedule_defaults():
    return {
        "version": 1,
        "enabled": False,
        "intervalMinutes": 1440,
        "targetRids": [],
        "keysetId": 1,
        "sln": 1,
        "kid": 50,
        "namePrefix": "AUTO TEK",
        "onlyWhenOnline": True,
        "ensureAllowedKid": True,
        "running": False,
        "runningSince": 0,
        "lastRunAt": 0,
        "nextRunAt": 0,
        "lastStatus": "idle",
        "lastMessage": "",
        "history": [],
    }


def load_kmf_schedule():
    out = _kmf_schedule_defaults()
    try:
        with open(KMF_SCHEDULE_PATH, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return out
    if not isinstance(raw, dict):
        return out
    for key in ("enabled", "onlyWhenOnline", "ensureAllowedKid", "running"):
        if isinstance(raw.get(key), bool):
            out[key] = raw[key]
    for key, lo, hi in (("intervalMinutes", 5, 43200), ("keysetId", 1, 255), ("sln", 1, 61439), ("kid", 1, 65535)):
        val = raw.get(key)
        if isinstance(val, int) and not isinstance(val, bool) and lo <= val <= hi:
            out[key] = val
    if isinstance(raw.get("namePrefix"), str) and raw["namePrefix"].strip():
        out["namePrefix"] = raw["namePrefix"].strip()[:48]
    if isinstance(raw.get("targetRids"), list):
        rids = []
        for item in raw["targetRids"]:
            if isinstance(item, int) and not isinstance(item, bool) and 1 <= item <= 4294967295 and item not in rids:
                rids.append(item)
        out["targetRids"] = rids[:32]
    for key in ("lastRunAt", "nextRunAt", "runningSince"):
        val = raw.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool) and val >= 0:
            out[key] = float(val) if key in ("nextRunAt", "runningSince") else int(val)
    if isinstance(raw.get("lastStatus"), str):
        out["lastStatus"] = raw["lastStatus"]
    if isinstance(raw.get("lastMessage"), str):
        out["lastMessage"] = raw["lastMessage"][:500]
    if isinstance(raw.get("history"), list):
        out["history"] = [h for h in raw["history"] if isinstance(h, dict)][:KMF_SCHEDULE_HISTORY_LIMIT]
    return out


def _save_kmf_schedule(sch):
    _atomic_write_json(KMF_SCHEDULE_PATH, sch, 0o644)


def clean_kmf_schedule(body, existing=None):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    sch = load_kmf_schedule() if existing is None else dict(existing)
    if "enabled" in body:
        if not isinstance(body["enabled"], bool):
            raise ValueError("enabled 必须是布尔值")
        sch["enabled"] = body["enabled"]
    if "onlyWhenOnline" in body:
        if not isinstance(body["onlyWhenOnline"], bool):
            raise ValueError("onlyWhenOnline 必须是布尔值")
        sch["onlyWhenOnline"] = body["onlyWhenOnline"]
    if "ensureAllowedKid" in body:
        if not isinstance(body["ensureAllowedKid"], bool):
            raise ValueError("ensureAllowedKid 必须是布尔值")
        sch["ensureAllowedKid"] = body["ensureAllowedKid"]
    if "intervalMinutes" in body:
        val = body["intervalMinutes"]
        if isinstance(val, bool) or not isinstance(val, int) or not (5 <= val <= 43200):
            raise ValueError("执行间隔取值范围为 5 - 43200 分钟")
        sch["intervalMinutes"] = val
    if "targetRids" in body:
        raw = body["targetRids"]
        if isinstance(raw, str):
            parts = re.split(r"[\s,，;；]+", raw.strip())
            raw = [p for p in parts if p]
        if not isinstance(raw, list):
            raise ValueError("目标 RID 必须是数组或逗号分隔字符串")
        rids = []
        for item in raw:
            if isinstance(item, str) and item.strip().isdigit():
                item = int(item.strip())
            if isinstance(item, bool) or not isinstance(item, int) or not (1 <= item <= 4294967295):
                raise ValueError("目标 RID 取值范围为 1 - 4294967295")
            if item not in rids:
                rids.append(item)
        sch["targetRids"] = rids[:32]
    for key, lo, hi, label in (("keysetId", 1, 255, "Keyset ID"), ("sln", 1, 61439, "SLN"), ("kid", 1, 65535, "Key ID")):
        if key in body:
            val = body[key]
            if isinstance(val, bool) or not isinstance(val, int) or not (lo <= val <= hi):
                raise ValueError("%s 取值范围为 %d - %d" % (label, lo, hi))
            sch[key] = val
    if "namePrefix" in body:
        val = str(body["namePrefix"] or "").strip()
        if not val or len(val) > 48:
            raise ValueError("名称前缀必须为 1 - 48 个字符")
        sch["namePrefix"] = val
    if sch.get("enabled"):
        if not sch.get("targetRids"):
            raise ValueError("启用定时任务前请至少填写一个目标 RID")
        if not sch.get("nextRunAt"):
            sch["nextRunAt"] = time.time() + int(sch["intervalMinutes"]) * 60
    else:
        sch["nextRunAt"] = 0
    return sch


def _kmf_op_state_final(state):
    return str(state or "").lower() in (
        "completed", "complete", "success", "succeeded", "failed",
        "error", "timeout", "timed-out", "expired", "cancelled", "rejected",
    )


def _wait_kmf_operation(rid, kind, since_ms, timeout=KMF_SCHEDULE_REKEY_TIMEOUT):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            res = FNE.get("/rid/operation/last/64")
            raw = res.get("operations") if isinstance(res.get("operations"), list) else []
            ops = normalize_kmf_operations(raw)
            matches = [
                op for op in ops
                if int(op.get("targetId") or 0) == int(rid)
                and str(op.get("operation") or "").lower() == kind.lower()
                and _kmf_op_int(op, "createdAt") >= int(since_ms)
            ]
            if matches:
                matches.sort(key=lambda o: (_kmf_op_int(o, "createdAt"), _kmf_op_int(o, "operationId")), reverse=True)
                last = matches[0]
                if _kmf_op_state_final(last.get("state")):
                    return last
        except FneError:
            pass
        if SHUTDOWN.wait(KMF_SCHEDULE_POLL_INTERVAL):
            break
    return last


def _run_kmf_tek_schedule_locked(trigger):
    sch = load_kmf_schedule()
    started_at = int(time.time() * 1000)
    started_str = time.strftime("%Y-%m-%d %H:%M:%S")
    items = []
    overall_ok = True
    key_meta = None
    error_text = ""
    try:
        state = load_kmf_state_file()
        if state is None:
            request_kmf("refresh", timeout=15)
            state = load_kmf_state_file()
        if state is None:
            raise ValueError("无法读取 KMF 状态")
        acl = fetch_rid_acl()
        rids = acl.get("rids", [])
        targets = [int(x) for x in sch.get("targetRids", [])]
        if not targets:
            raise ValueError("未设置目标 RID")

        online = None
        if sch.get("onlyWhenOnline", True):
            try:
                units = fetch_units()
                online = set()
                for u in units.get("units", []):
                    if u.get("registered"):
                        online.add(int(u.get("rid", 0)))
            except FneError:
                online = None

        active_targets = []
        for rid in targets:
            if online is not None and rid not in online:
                items.append({"rid": rid, "status": "skipped", "message": "电台当前不在线，跳过（onlyWhenOnline=true）", "rekeyState": "", "changeoverState": ""})
            else:
                active_targets.append(rid)
        if not active_targets:
            raise ValueError("没有在线且需要执行的目标电台")

        kid = int(sch.get("kid", 1))
        if sch.get("ensureAllowedKid", True):
            for rid in active_targets:
                entry = next((r for r in rids if int(r.get("rid", 0)) == rid), None)
                allowed = [int(x) for x in ((entry or {}).get("allowedKIds") or [])]
                if entry is not None and allowed and kid not in allowed:
                    allowed.append(kid)
                    set_rid_key_policy({"rid": rid, "allowedKIds": allowed})
            acl = fetch_rid_acl()
            rids = acl.get("rids", [])

        key_name = "%s KID %04d" % (sch.get("namePrefix") or "AUTO TEK", kid)
        key_hex = secrets.token_hex(32).upper()
        saved = save_kmf_key({"key": {
            "type": "tek",
            "name": key_name,
            "keysetId": int(sch.get("keysetId", 1)),
            "sln": int(sch.get("sln", 1)),
            "algId": 132,
            "kId": kid,
            "rsiId": 0,
            "key": key_hex,
        }})
        key_meta = saved.get("key") or {}
        state = load_kmf_state_file() or state
        cfg = (state.get("config") or {})
        kmf_cfg = cfg.get("kmf") or {}

        for rid in active_targets:
            item = {"rid": rid, "status": "skipped", "message": "", "rekeyState": "", "changeoverState": ""}
            try:
                checks = kmf_rid_prerequisites(state, rids, rid)
                failed = [c for c in checks if c.get("required") and not c.get("ok")]
                if failed:
                    item["status"] = "failed"
                    item["message"] = "前置条件不满足：" + "；".join(c["label"] for c in failed)
                    overall_ok = False
                    items.append(item)
                    continue

                since_ms = int(time.time() * 1000) - 1500
                FNE.put("/p25/kmf/rekey", {"rid": rid})
                rekey_op = _wait_kmf_operation(rid, "kmm-rekey", since_ms, KMF_SCHEDULE_REKEY_TIMEOUT)
                if not rekey_op:
                    item["status"] = "failed"
                    item["message"] += "未观察到 FNE 的 KMM Rekey 操作记录"
                    overall_ok = False
                    items.append(item)
                    continue
                rekey_state = str(rekey_op.get("state") or "")
                item["rekeyState"] = rekey_state
                if rekey_state.lower() != "succeeded":
                    item["status"] = "failed"
                    item["message"] += "Rekey 结果：%s" % (rekey_state or "unknown")
                    overall_ok = False
                    items.append(item)
                    continue
                if kmf_cfg.get("changeoverAfterRekey"):
                    co_since = int(time.time() * 1000) - 5000
                    co_op = _wait_kmf_operation(rid, "kmm-changeover", co_since, KMF_SCHEDULE_REKEY_TIMEOUT)
                    co_state = str((co_op or {}).get("state") or "not-observed")
                    item["changeoverState"] = co_state
                    if co_state.lower() != "succeeded":
                        item["status"] = "failed"
                        item["message"] += "Changeover 结果：%s" % co_state
                        overall_ok = False
                        items.append(item)
                        continue
                item["status"] = "succeeded"
                item["message"] += "TEK KID %d 已重新生成并完成 OTAR 下发" % int(sch.get("kid", 1))
            except Exception as e:  # noqa: BLE001
                item["status"] = "failed"
                item["message"] = "执行失败：%s" % e
                overall_ok = False
            items.append(item)
    except Exception as e:  # noqa: BLE001
        error_text = str(e)
        overall_ok = False

    finished_at = int(time.time() * 1000)
    msg_parts = []
    if error_text:
        msg_parts.append(error_text)
    for it in items:
        msg_parts.append("RID %s：%s%s" % (it["rid"], it["status"], ("（%s）" % it["message"]) if it.get("message") else ""))
    message = "；".join(msg_parts) if msg_parts else ("完成" if overall_ok else "失败")
    record = {
        "id": "sched-%d" % finished_at,
        "trigger": trigger,
        "startedAt": started_at,
        "finishedAt": finished_at,
        "status": "succeeded" if overall_ok else "failed",
        "message": message[:500],
        "key": key_meta,
        "items": items,
    }
    with KMF_SCHEDULE_LOCK:
        cur = load_kmf_schedule()
        cur["running"] = False
        cur["runningSince"] = 0
        cur["lastRunAt"] = started_at
        cur["lastStatus"] = record["status"]
        cur["lastMessage"] = message[:500]
        cur["lastTrigger"] = trigger
        cur["lastKey"] = key_meta
        cur["lastItems"] = items
        if cur.get("enabled"):
            interval = max(5, int(cur.get("intervalMinutes", 1440))) * 60
            if trigger != "manual" or not cur.get("nextRunAt"):
                cur["nextRunAt"] = time.time() + interval
        else:
            cur["nextRunAt"] = 0
        hist = [record] + [h for h in (cur.get("history") or []) if isinstance(h, dict)]
        cur["history"] = hist[:KMF_SCHEDULE_HISTORY_LIMIT]
        _save_kmf_schedule(cur)
    return record


def _kmf_schedule_run_worker(trigger):
    if not KMF_SCHEDULE_RUN_LOCK.acquire(blocking=False):
        return
    try:
        _run_kmf_tek_schedule_locked(trigger)
    except Exception as e:  # noqa: BLE001
        with KMF_SCHEDULE_LOCK:
            cur = load_kmf_schedule()
            cur["running"] = False
            cur["runningSince"] = 0
            cur["lastStatus"] = "failed"
            cur["lastMessage"] = ("执行异常：%s" % e)[:500]
            cur["lastRunAt"] = int(time.time() * 1000)
            if cur.get("enabled"):
                cur["nextRunAt"] = time.time() + max(5, int(cur.get("intervalMinutes", 1440))) * 60
            else:
                cur["nextRunAt"] = 0
            _save_kmf_schedule(cur)
    finally:
        KMF_SCHEDULE_RUN_LOCK.release()


def start_kmf_schedule_run(trigger="manual"):
    with KMF_SCHEDULE_LOCK:
        cur = load_kmf_schedule()
        if cur.get("running"):
            raise ValueError("已有定时任务正在执行，请稍候")
        if trigger != "manual":
            cur["nextRunAt"] = time.time() + max(5, int(cur.get("intervalMinutes", 1440))) * 60
        cur["running"] = True
        cur["runningSince"] = time.time()
        cur["lastStatus"] = "running"
        cur["lastMessage"] = "正在重新生成并下发 TEK…"
        _save_kmf_schedule(cur)
    threading.Thread(target=_kmf_schedule_run_worker, args=(trigger,), name="kmf-schedule-run", daemon=True).start()
    return load_kmf_schedule()


def kmf_schedule_worker():
    while not SHUTDOWN.is_set():
        try:
            sch = load_kmf_schedule()
            stale = (sch.get("running") and not KMF_SCHEDULE_RUN_LOCK.locked()
                     and time.time() - float(sch.get("runningSince") or 0) > 15)
            if stale:
                # 进程重启后恢复：没有正在执行的任务时清除残留的运行标记
                with KMF_SCHEDULE_LOCK:
                    cur = load_kmf_schedule()
                    if cur.get("running") and not KMF_SCHEDULE_RUN_LOCK.locked() and time.time() - float(cur.get("runningSince") or 0) > 15:
                        cur["running"] = False
                        cur["runningSince"] = 0
                        cur["lastStatus"] = "failed"
                        cur["lastMessage"] = "上次执行被中断（服务重启）"
                        if cur.get("enabled") and not cur.get("nextRunAt"):
                            cur["nextRunAt"] = time.time() + max(5, int(cur.get("intervalMinutes", 1440))) * 60
                        _save_kmf_schedule(cur)
            elif sch.get("enabled") and not sch.get("running"):
                now = time.time()
                next_run = float(sch.get("nextRunAt") or 0)
                if next_run and now >= next_run:
                    start_kmf_schedule_run("schedule")
        except Exception:  # noqa: BLE001
            pass
        SHUTDOWN.wait(10)


def save_kmf_schedule(body):
    with KMF_SCHEDULE_LOCK:
        cur = load_kmf_schedule()
        sch = clean_kmf_schedule(body, existing=cur)
        if sch.get("enabled") and (not cur.get("enabled") or "intervalMinutes" in body or "nextRunAt" in body):
            sch["nextRunAt"] = time.time() + int(sch.get("intervalMinutes", 1440)) * 60
        _save_kmf_schedule(sch)
        return sch


def _parse_log_ts(text):
    try:
        return datetime.datetime.strptime(text, "%Y-%m-%dT%H:%M:%S.%f").timestamp()
    except ValueError:
        try:
            return datetime.datetime.strptime(text, "%Y-%m-%dT%H:%M:%S").timestamp()
        except ValueError:
            return None


def _read_log_tail_lines(path, max_bytes=4 * 1024 * 1024):
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            start = max(0, size - max_bytes)
            f.seek(start)
            chunk = f.read()
    except OSError:
        return []
    lines = chunk.decode("utf-8", "replace").splitlines()
    if start > 0 and lines:
        lines = lines[1:]
    return lines


def read_kmf_log_entries(minutes=0, limit=200):
    """读取 KMF/OTAR 日志；无时间戳的 KMM 行继承前一条带时间戳行的时刻。"""
    minutes = int(minutes or 0)
    log_dir = CONFIG.get("logDir", "/var/log/dvm") if CONFIG else "/var/log/dvm"
    now = time.time()
    paths = []
    today = resolve_log_path("DVM")
    if today:
        paths.append(today)
    if minutes > 0:
        prev = os.path.join(log_dir, "DVM-%s.log" % time.strftime("%Y-%m-%d", time.localtime(now - 86400)))
        real_dir = os.path.realpath(log_dir)
        if os.path.realpath(prev).startswith(real_dir + os.sep) and os.path.isfile(prev):
            paths.insert(0, prev)
    cutoff = now - minutes * 60 if minutes > 0 else None
    entries = []
    last_ts = None
    for path in paths:
        if not path or not os.path.isfile(path):
            continue
        for line in _read_log_tail_lines(path):
            m = KMF_LOG_TS_RE.search(line)
            if m:
                ts = _parse_log_ts(m.group(1))
                if ts is not None:
                    last_ts = ts
            if not KMF_LOG_RE.search(line):
                continue
            if cutoff is not None:
                if last_ts is None or last_ts < cutoff:
                    continue
            if len(line) > 600:
                line = line[:600] + "…"
            entries.append(line)
    if minutes > 0:
        return entries[-limit:]
    return entries[-60:]


def fetch_kmf_payload(log_minutes=0):
    state = load_kmf_state_file()
    if state is None:
        request_kmf("refresh", timeout=15)
        state = load_kmf_state_file()
        if state is None:
            raise ValueError("尚未读取到 KMF 状态（请确认 dvm-kmf-ctl 已安装并初始化）")
    live_keysets = read_live_otar_keysets()
    if live_keysets is not None and isinstance(state, dict):
        state = dict(state)
        state["keysets"] = live_keysets
    errors = []
    live = {}
    rids = []
    try:
        stats = FNE.get("/stats")
        tll = stats.get("tableLastLoad") if isinstance(stats.get("tableLastLoad"), dict) else {}
        live = {
            "cryptoKeyTotalEntries": stats.get("cryptoKeyTotalEntries"),
            "cryptoKeyLastLoadTime": tll.get("cryptoKeyLastLoadTime", ""),
        }
    except FneError as e:
        errors.append("stats: %s" % e)
    try:
        acl = fetch_rid_acl()
        rids = acl.get("rids", [])
    except (FneError, ValueError) as e:
        errors.append("rids: %s" % e)
    # 为 KMF 页的 RID 列表附带 SNDCP IP（KMF_ONLY 模式下 /api/units 被禁用，这里一并返回）
    radio_ips = fetch_radio_ips_or_empty(errors)
    enriched_rids = []
    for r in rids:
        if not isinstance(r, dict):
            continue
        item = dict(r)
        ipe = radio_ips.get(int(item.get("rid", 0) or 0)) or _empty_radio_ip_entry(int(item.get("rid", 0) or 0))
        for key in ("ip", "ipSource", "ipAuthorized", "ipAccessMode", "ipNsapi"):
            item[key] = ipe[key]
        enriched_rids.append(item)
    rids = enriched_rids
    operations = []
    try:
        op_res = FNE.get("/rid/operation/last/64")
        raw_ops = op_res.get("operations") if isinstance(op_res.get("operations"), list) else []
        operations = normalize_kmf_operations(raw_ops)
    except FneError as e:
        errors.append("operations: %s" % e)
    # FNE 只保留最近约 5 分钟的操作记录且重启即清空，这里合并 Web 端落盘历史
    operations = merge_kmf_operations(operations)[:KMF_OPERATIONS_SHOWN]
    try:
        log_lines = read_kmf_log_entries(log_minutes)
    except OSError:
        log_lines = []
    return {
        "ok": True, "state": state, "live": live, "rids": rids, "operations": operations,
        "logs": log_lines, "logMinutes": int(log_minutes or 0),
        "preflight": {str(r.get("rid")): kmf_rid_prerequisites(state, rids, r.get("rid")) for r in rids},
        "schedule": load_kmf_schedule(), "errors": errors,
    }


def save_kmf_config(changes, timeout=40):
    if not isinstance(changes, dict) or not changes:
        raise ValueError("没有需要保存的 KMF 配置更改")
    clean = {}
    for key, val in changes.items():
        if key in KMF_BOOL_CHANGES:
            if not isinstance(val, bool):
                raise ValueError("%s 必须是布尔值" % key)
            clean[key] = val
        elif key in KMF_INT_CHANGES:
            if isinstance(val, bool) or not isinstance(val, int):
                raise ValueError("%s 必须是整数" % key)
            lo, hi = KMF_INT_CHANGES[key]
            if val < lo or val > hi:
                raise ValueError("%s 取值范围为 %d - %d" % (key, lo, hi))
            clean[key] = val
        else:
            raise ValueError("不支持的 KMF 配置项: %s" % key)
    return request_kmf("save", {"changes": clean}, timeout=timeout)


KMF_KEY_TYPES = {"tek": "TEK", "ukek": "UKEK", "lla": "LLA"}
KMF_KEY_RULES = {
    "tek": {
        "label": "TEK",
        "algId": 132,
        "algLabel": "AES-256 (132)",
        "keyHexLength": 64,
        "keyBytes": 32,
        "keysetId": (1, 255),
        "sln": (0, 65535),
        "kId": (1, 65535),
        "rsiRequired": False,
    },
    "ukek": {
        "label": "UKEK",
        "algId": 132,
        "algLabel": "AES-256 (132)",
        "keyHexLength": 64,
        "keyBytes": 32,
        "keysetId": (1, 255),
        "sln": (0, 65535),
        "kId": (1, 65535),
        "rsiRequired": True,
    },
    "lla": {
        "label": "LLA",
        "algId": 133,
        "algLabel": "AES-128 (133)",
        "keyHexLength": 32,
        "keyBytes": 16,
        "keysetId": (1, 255),
        "sln": (0, 65535),
        "kId": (1, 65535),
        "rsiRequired": True,
    },
}


def _clean_kmf_key(data):
    if not isinstance(data, dict):
        raise ValueError("缺少密钥数据")
    kind = str(data.get("type", "")).lower()
    if kind not in KMF_KEY_TYPES:
        raise ValueError("密钥类型必须是 TEK、UKEK 或 LLA")
    rule = KMF_KEY_RULES[kind]
    name = str(data.get("name", "")).strip()
    if not name or len(name) > 64:
        raise ValueError("名称必须为 1 - 64 个字符")
    def as_int(key, lo, hi, label):
        val = data.get(key)
        if isinstance(val, bool) or not isinstance(val, int):
            raise ValueError("%s 必须是整数" % label)
        if val < lo or val > hi:
            raise ValueError("%s 取值范围为 %d - %d" % (label, lo, hi))
        return val
    out = {
        "type": kind,
        "name": name,
        "keysetId": as_int("keysetId", rule["keysetId"][0], rule["keysetId"][1], "Keyset ID"),
        "sln": as_int("sln", rule["sln"][0], rule["sln"][1], "%s SLN" % rule["label"]),
        "algId": as_int("algId", 0, 255, "算法 ID"),
        "kId": as_int("kId", rule["kId"][0], rule["kId"][1], "Key ID"),
        "rsiId": 0 if not rule["rsiRequired"] else as_int("rsiId", 1, 16777215, "RSI"),
    }
    if out["algId"] != rule["algId"]:
        raise ValueError("%s 必须使用算法 %s" % (rule["label"], rule["algLabel"]))
    key_hex = re.sub(r"[\s:_-]", "", str(data.get("key", ""))).upper()
    if key_hex:
        if not re.fullmatch(r"[0-9A-F]+", key_hex) or len(key_hex) % 2:
            raise ValueError("密钥必须是十六进制字符串")
        if len(key_hex) != rule["keyHexLength"]:
            raise ValueError("%s 密钥必须为 %d 字节（%d 个十六进制字符）" % (
                rule["label"], rule["keyBytes"], rule["keyHexLength"]))
    out["key"] = key_hex
    return out


def save_kmf_key(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    key = _clean_kmf_key(body.get("key"))
    extra = {"type": key["type"], "key": key}
    original = body.get("original")
    if isinstance(original, dict):
        if isinstance(original.get("kId"), int) and not isinstance(original.get("kId"), bool):
            extra["originalKId"] = original["kId"]
        if isinstance(original.get("rsiId"), int) and not isinstance(original.get("rsiId"), bool):
            extra["originalRsiId"] = original["rsiId"]
    return request_kmf("key_set", extra, timeout=45)


def delete_kmf_key(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    kind = str(body.get("type", "")).lower()
    if kind not in KMF_KEY_TYPES:
        raise ValueError("密钥类型无效")
    k_id = body.get("kId")
    rsi_id = body.get("rsiId", 0)
    if isinstance(k_id, bool) or not isinstance(k_id, int) or not (0 <= k_id <= 65535):
        raise ValueError("Key ID 无效")
    if isinstance(rsi_id, bool) or not isinstance(rsi_id, int):
        raise ValueError("RSI 无效")
    return request_kmf("key_delete", {"type": kind, "kId": k_id, "rsiId": rsi_id}, timeout=45)


KMF_STORE_NAME_RE = re.compile(r"kmf-export-[A-Za-z0-9_-]{1,64}\.ekc")
KMF_BAD_NAME_CHARS = set('\\/:*?"<>|')


def _safe_kmf_download_name(raw, fallback):
    """Validate the browser download name produced by dvm-kmf-ctl."""
    if not isinstance(raw, str):
        return fallback
    name = raw.strip()
    if not name or len(name) > 160 or not name.lower().endswith(".ekc"):
        return fallback
    if any(ch in KMF_BAD_NAME_CHARS or ord(ch) < 0x20 or ord(ch) == 0x7f for ch in name):
        return fallback
    if name in (".", ".."):
        return fallback
    return name


def export_kmf_key(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    if body.get("all"):
        res = request_kmf("key_export", {"all": True}, timeout=45)
    else:
        kind = str(body.get("type", "")).lower()
        if kind not in KMF_KEY_TYPES:
            raise ValueError("密钥类型无效")
        k_id = body.get("kId")
        rsi_id = body.get("rsiId", 0)
        if isinstance(k_id, bool) or not isinstance(k_id, int) or not (0 <= k_id <= 65535):
            raise ValueError("Key ID 无效")
        if isinstance(rsi_id, bool) or not isinstance(rsi_id, int):
            raise ValueError("RSI 无效")
        res = request_kmf("key_export", {"type": kind, "kId": k_id, "rsiId": rsi_id}, timeout=45)
    name = str(res.get("exportFile", ""))
    if not KMF_STORE_NAME_RE.fullmatch(name):
        raise ValueError("KMF 导出的容器文件名无效")
    download_name = _safe_kmf_download_name(res.get("downloadName"), name)
    path = os.path.join(STATE_DIR, name)
    try:
        with open(path, "rb") as f:
            blob = f.read()
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    return {
        "filename": download_name,
        "data": base64.b64encode(blob).decode("ascii"),
        "size": len(blob),
        "count": res.get("count"),
        "format": res.get("format"),
    }


def set_kmf_keyset(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    rsi = body.get("rsi")
    keyset = body.get("keyset")
    if isinstance(rsi, bool) or not isinstance(rsi, int) or not (1 <= rsi <= 16777215):
        raise ValueError("RSI 取值范围为 1 - 16777215")
    if isinstance(keyset, bool) or not isinstance(keyset, int) or not (1 <= keyset <= 15):
        raise ValueError("Keyset 取值范围为 1 - 15")
    return request_kmf("keyset_set", {"rsi": rsi, "keyset": keyset}, timeout=30)


def set_rid_key_policy(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    rid = body.get("rid")
    if isinstance(rid, bool) or not isinstance(rid, int) or not (1 <= rid <= 4294967295):
        raise ValueError("RID 无效")
    raw = body.get("allowedKIds")
    if not isinstance(raw, list):
        raise ValueError("allowedKIds 必须是数组")
    allowed = []
    for item in raw:
        if isinstance(item, bool) or not isinstance(item, int) or not (0 <= item <= 65535):
            raise ValueError("allowedKIds 只能包含 0 - 65535 的整数")
        if item not in allowed:
            allowed.append(item)
    current = fetch_rid_acl()
    entry = next((r for r in current.get("rids", []) if int(r.get("rid", 0)) == rid), None)
    if entry is None:
        raise ValueError("RID %u 不在 ACL 中" % rid)
    FNE.put("/rid/add", {
        "rid": rid,
        "enabled": bool(entry.get("enabled", True)),
        "alias": entry.get("alias", "") or "",
        "canRequestKeys": bool(entry.get("canRequestKeys", False)),
        "canRekey": bool(entry.get("canRekey", False)),
        "allowedKIds": allowed,
    })
    FNE.get("/rid/commit")
    return fetch_rid_acl()


def _require_rid(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    rid = body.get("rid")
    if isinstance(rid, bool) or not isinstance(rid, int) or not (KMF_RID_MIN <= rid <= KMF_RID_MAX):
        raise ValueError("RID 无效")
    return rid


def _require_int_range(body, key, lo, hi, label):
    val = body.get(key)
    if isinstance(val, bool) or not isinstance(val, int) or not (lo <= val <= hi):
        raise ValueError("%s 取值范围为 %d - %d" % (label, lo, hi))
    return val


def request_remote_rekey(body):
    rid = _require_rid(body)
    return FNE.put("/p25/kmf/rekey", {"rid": rid})


def request_remote_inventory(body):
    """下发 KMM Inventory Command（查询电台 keyset / key ID 清单）。"""
    rid = _require_rid(body)
    return FNE.put("/p25/kmf/inventory", {"rid": rid})


def request_remote_zeroize(body):
    """下发 KMM Zeroize Command；必须由前端显式携带 confirm=true 二次确认。"""
    rid = _require_rid(body)
    if body.get("confirm") is not True:
        raise ValueError("需要二次确认")
    return FNE.put("/p25/kmf/zeroize", {"rid": rid, "confirm": True})


def request_remote_modify_key(body):
    """下发 KMM Modify Key（写入/擦除单个密钥槽）。

    安全约束：只把校验后的密钥材料发给 FNE，绝不记录日志、落盘或回显给客户端。
    """
    rid = _require_rid(body)
    action = body.get("action")
    if not isinstance(action, str) or action.strip().lower() not in ("modify", "erase"):
        raise ValueError("action 只能是 modify 或 erase")
    action = action.strip().lower()
    keyset_id = _require_int_range(body, "keysetId", 1, 15, "Keyset ID")
    sln = _require_int_range(body, "sln", 0, 65535, "SLN")
    kid = _require_int_range(body, "kid", 0, 65535, "Key ID")
    payload = {
        "rid": rid,
        "action": action,
        "keysetId": keyset_id,
        "sln": sln,
        "kid": kid,
    }
    if action == "modify":
        key_raw = body.get("key")
        if not isinstance(key_raw, str) or not KMF_HEX64_RE.fullmatch(key_raw):
            raise ValueError("密钥必须为 64 个十六进制字符（AES-256）")
        alg_id = body.get("algId", 132)
        if isinstance(alg_id, bool) or not isinstance(alg_id, int) or alg_id != 132:
            raise ValueError("算法 ID 仅支持 132（AES-256）")
        # 密钥只随本次 PUT 发给 FNE，不记录日志、不落盘、不回显
        payload["key"] = key_raw.lower()
        payload["algId"] = 132
    else:
        # erase 不需要密钥材料；显式传入非空 key 时直接拒绝，避免密钥被误发或误留
        if body.get("key") not in (None, ""):
            raise ValueError("erase 操作不能携带密钥")
        alg_id = body.get("algId")
        if alg_id is not None and (isinstance(alg_id, bool) or not isinstance(alg_id, int) or alg_id != 132):
            raise ValueError("算法 ID 仅支持 132（AES-256）")
    res = FNE.put("/p25/kmf/modify-key", payload)
    # 不把请求载荷（可能含密钥）合并进响应，避免回显密钥材料
    if not isinstance(res, dict):
        res = {"result": res}
    res = dict(res)
    for secret_key in ("key", "keyHex", "keyMaterial"):
        res.pop(secret_key, None)
    return res


def _redact_modify_result(res):
    """返回给前端前的兜底脱敏：递归移除任何 key 字段。"""
    if isinstance(res, dict):
        out = {}
        for k, v in res.items():
            if k in ("key", "keyHex", "keyMaterial"):
                continue
            out[k] = _redact_modify_result(v)
        return out
    if isinstance(res, list):
        return [_redact_modify_result(x) for x in res]
    return res


# ---------------------------------------------------------------------------
#  登录凭据（PBKDF2 哈希存储于 /var/lib/dvm-web/auth.json）与设备备注
# ---------------------------------------------------------------------------

def _atomic_write_json(path, obj, mode=0o600):
    tmp = "%s.tmp.%d.%d" % (path, os.getpid(), threading.get_ident())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _hash_password(password, salt_hex, iterations):
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), int(iterations)).hex()


def load_auth():
    """auth.json 优先；不存在时回退到 config.json 中的初始账号口令。"""
    try:
        with open(AUTH_PATH, "r", encoding="utf-8") as f:
            a = json.load(f)
        if isinstance(a, dict) and a.get("hash") and a.get("salt") and a.get("username"):
            return {
                "stored": True,
                "username": str(a["username"]),
                "salt": str(a["salt"]),
                "hash": str(a["hash"]),
                "iterations": int(a.get("iterations", PBKDF2_ITERATIONS)),
            }
    except (OSError, ValueError, TypeError):
        pass
    return {
        "stored": False,
        "username": str(CONFIG.get("webUser", "admin")),
        "password": str(CONFIG.get("webPassword", "admin") or "admin"),
    }


def verify_login(username, password):
    a = load_auth()
    if not hmac.compare_digest(str(username).encode("utf-8"), a["username"].encode("utf-8")):
        return False
    if a["stored"]:
        digest = _hash_password(password, a["salt"], a["iterations"])
        return hmac.compare_digest(digest.encode("ascii"), a["hash"].encode("ascii"))
    return hmac.compare_digest(password.encode("utf-8"), a["password"].encode("utf-8"))


def store_password(new_password):
    a = load_auth()
    salt = secrets.token_hex(16)
    digest = _hash_password(new_password, salt, PBKDF2_ITERATIONS)
    _atomic_write_json(AUTH_PATH, {
        "username": a["username"],
        "algorithm": "pbkdf2_sha256",
        "iterations": PBKDF2_ITERATIONS,
        "salt": salt,
        "hash": digest,
        "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
    })


def load_remarks():
    try:
        with open(REMARKS_PATH, "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    out = {}
    for k, v in raw.items():
        try:
            out[str(int(k))] = str(v)
        except (TypeError, ValueError):
            continue
    return out


def store_remark(rid, text):
    remarks = load_remarks()
    if text:
        remarks[str(rid)] = text
    else:
        remarks.pop(str(rid), None)
    _atomic_write_json(REMARKS_PATH, remarks, 0o644)
    return remarks


# ---------------------------------------------------------------------------
#  会话
# ---------------------------------------------------------------------------

def new_session():
    token = secrets.token_urlsafe(32)
    with SESSIONS_LOCK:
        now = time.time()
        for k in [k for k, v in SESSIONS.items() if v < now]:
            del SESSIONS[k]
        SESSIONS[token] = now + SESSION_TTL
    return token


def session_valid(token):
    if not token:
        return False
    with SESSIONS_LOCK:
        exp = SESSIONS.get(token)
        if exp is None:
            return False
        if exp < time.time():
            del SESSIONS[token]
            return False
        return True


def drop_session(token):
    with SESSIONS_LOCK:
        SESSIONS.pop(token, None)


# ---------------------------------------------------------------------------
#  HTTP 处理
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "DvmWeb/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    # ---- helpers ----

    def _cookies(self):
        raw = self.headers.get("Cookie", "")
        c = http.cookies.SimpleCookie()
        try:
            c.load(raw)
        except http.cookies.CookieError:
            pass
        return c

    def _session_token(self):
        c = self._cookies()
        return c[SESSION_COOKIE].value if SESSION_COOKIE in c else None

    def _authed(self):
        return session_valid(self._session_token())

    def _send_json(self, obj, status=200, extra_headers=None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            return None
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        return data

    def _query(self):
        u = urllib.parse.urlsplit(self.path)
        return urllib.parse.parse_qs(u.query, keep_blank_values=True), u.path

    # ---- verbs ----

    def do_GET(self):
        qs, path = self._query()
        if path == "/api/me":
            return self._send_json({
                "authenticated": self._authed(),
                "username": load_auth()["username"],
                "setupRequired": KMF_ONLY and not os.path.exists(AUTH_PATH),
            })
        if not path.startswith("/api/"):
            return self._serve_static(path)
        if not self._authed():
            return self._send_json({"ok": False, "error": "未登录或会话已过期"}, 401)
        try:
            return self._api_get(path, qs)
        except FneError as e:
            return self._send_json({"ok": False, "error": str(e)}, 502)
        except ValueError as e:
            return self._send_json({"ok": False, "error": str(e)}, 400)
        except Exception as e:  # noqa: BLE001
            self.log_message("GET %s failed: %r", path, e)
            return self._send_json({"ok": False, "error": "服务器内部错误: %s" % e}, 500)

    def do_POST(self):
        qs, path = self._query()
        # 必须始终读完请求体，否则 keep-alive 连接上残留的字节会污染下一个请求
        body = self._read_json()
        if path == "/api/login":
            return self._api_login(body)
        if path == "/api/setup":
            return self._api_setup(body)
        if path == "/api/logout":
            drop_session(self._session_token() or "")
            return self._send_json({"ok": True}, 200, [("Set-Cookie", "%s=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict" % SESSION_COOKIE)])
        if not self._authed():
            return self._send_json({"ok": False, "error": "未登录或会话已过期"}, 401)
        if body is None:
            return self._send_json({"ok": False, "error": "请求体不是合法 JSON"}, 400)
        try:
            return self._api_post(path, body)
        except FneError as e:
            return self._send_json({"ok": False, "error": str(e)}, 502)
        except ValueError as e:
            return self._send_json({"ok": False, "error": str(e)}, 400)
        except Exception as e:  # noqa: BLE001
            self.log_message("POST %s failed: %r", path, e)
            return self._send_json({"ok": False, "error": "服务器内部错误: %s" % e}, 500)

    # ---- static ----

    def _serve_static(self, path):
        if path in ("/", "/index.html"):
            rel = "index.html"
        elif path.startswith("/static/"):
            rel = path[len("/static/"):]
        else:
            return self._send_json({"ok": False, "error": "not found"}, 404)
        if ".." in rel or rel.startswith("/") or "\\" in rel:
            return self._send_json({"ok": False, "error": "bad path"}, 400)
        full = os.path.join(STATIC_DIR, rel)
        if not os.path.isfile(full):
            return self._send_json({"ok": False, "error": "not found"}, 404)
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        try:
            with open(full, "rb") as f:
                data = f.read()
        except OSError:
            return self._send_json({"ok": False, "error": "not found"}, 404)
        if rel == "index.html" and KMF_ONLY:
            marker = b"<head>"
            if marker in data:
                data = data.replace(marker, marker + b'\n<script>window.DVM_KMF_ONLY=true;</script>', 1)
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    # ---- auth ----

    def _api_login(self, body):
        if not isinstance(body, dict):
            return self._send_json({"ok": False, "error": "请求体不是合法 JSON"}, 400)
        if KMF_ONLY and not os.path.exists(AUTH_PATH):
            return self._send_json({"ok": False, "error": "请先完成管理员账号初始化"}, 400)
        password = body.get("password", "")
        if not isinstance(password, str):
            password = ""
        username = body.get("username", load_auth()["username"])
        if not verify_login(username, password):
            time.sleep(0.6)
            return self._send_json({"ok": False, "error": "用户名或密码错误"}, 401)
        token = new_session()
        cookie = "%s=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=%d" % (SESSION_COOKIE, token, SESSION_TTL)
        return self._send_json({"ok": True}, 200, [("Set-Cookie", cookie)])

    def _api_setup(self, body):
        if not KMF_ONLY:
            return self._send_json({"ok": False, "error": "not found"}, 404)
        if os.path.exists(AUTH_PATH):
            return self._send_json({"ok": False, "error": "管理员账号已初始化"}, 400)
        if not isinstance(body, dict):
            return self._send_json({"ok": False, "error": "请求体不是合法 JSON"}, 400)
        username = str(body.get("username", "")).strip()
        password = str(body.get("password", ""))
        if not (3 <= len(username) <= 32):
            return self._send_json({"ok": False, "error": "用户名长度需为 3 - 32 个字符"}, 400)
        if len(password) < 8:
            return self._send_json({"ok": False, "error": "密码至少 8 个字符"}, 400)
        salt = secrets.token_hex(16)
        digest = _hash_password(password, salt, PBKDF2_ITERATIONS)
        _atomic_write_json(AUTH_PATH, {
            "username": username,
            "algorithm": "pbkdf2_sha256",
            "iterations": PBKDF2_ITERATIONS,
            "salt": salt,
            "hash": digest,
            "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        })
        token = new_session()
        cookie = "%s=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=%d" % (SESSION_COOKIE, token, SESSION_TTL)
        return self._send_json({"ok": True}, 200, [("Set-Cookie", cookie)])

    # ---- GET APIs ----

    def _api_get(self, path, qs):
        if KMF_ONLY and not (path.startswith("/api/kmf") or path == "/api/password"):
            raise ValueError("KMF 平台仅提供密钥管理功能")
        if path == "/api/overview":
            return self._send_json(self._overview())
        if path == "/api/talkgroups":
            tgs = fetch_tgs()
            return self._send_json({"ok": True, "tgs": tgs})
        if path == "/api/peers":
            data = fetch_peers()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/peer-groups":
            data = fetch_peers()
            return self._send_json({"ok": True, "groups": data.get("groups", []),
                                    "connected": data.get("connected", []), "acl": data.get("acl", [])})
        if path == "/api/units":
            data = fetch_units()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/acl":
            data = fetch_rid_acl()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/features":
            data = fetch_features()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/config":
            data = fetch_config()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/kmf":
            if (qs.get("refresh") or [""])[0] in ("1", "true", "yes"):
                request_kmf("refresh", timeout=15)
            try:
                log_minutes = int((qs.get("logMinutes") or ["0"])[0])
            except ValueError:
                log_minutes = 0
            if log_minutes not in KMF_LOG_WINDOW_OPTIONS:
                log_minutes = 0
            return self._send_json(fetch_kmf_payload(log_minutes))
        if path == "/api/kmf/radio-ip":
            rid = _rid_from_query(qs)
            entry = fetch_radio_ip(rid)
            entry = dict(entry)
            entry.update({"ok": True, "rid": rid})
            return self._send_json(entry)
        if path == "/api/kmf/radio-ips":
            available = True
            try:
                ips = fetch_radio_ips()
            except FneError as e:
                if not _is_route_unavailable(e):
                    raise
                ips = {}
                available = False
            return self._send_json({"ok": True, "available": available, "radios": list(ips.values())})
        if path == "/api/kmf/command-status":
            rid = _rid_from_query(qs)
            data = fetch_kmf_command_status(rid)
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/stats":
            stats = FNE.get("/stats")
            health = None
            try:
                health = FNE.get("/health")
            except FneError:
                pass
            return self._send_json({"ok": True, "stats": stats, "health": health})
        if path == "/api/system":
            data = system_info()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/logs/files":
            return self._send_json({"ok": True, "prefixes": CONFIG.get("logPrefixes", []), "files": list_log_files()})
        if path == "/api/logs":
            name = (qs.get("file") or ["DVM"])[0]
            try:
                lines = max(0, min(3000, int((qs.get("lines") or ["300"])[0])))
            except ValueError:
                lines = 300
            resolved = resolve_log_path(name)
            if not resolved:
                return self._send_json({"ok": False, "error": "非法日志文件名"}, 400)
            exists = os.path.isfile(resolved)
            return self._send_json({
                "ok": True,
                "file": os.path.basename(resolved),
                "exists": exists,
                "lines": tail_lines(resolved, lines) if exists else [],
            })
        if path == "/api/logs/stream":
            return self._stream_log(qs)
        return self._send_json({"ok": False, "error": "未知接口"}, 404)

    def _overview(self):
        errors = []
        out = {"ok": True, "time": time.strftime("%Y-%m-%d %H:%M:%S")}

        def attempt(key, fn):
            try:
                out[key] = fn()
            except FneError as e:
                errors.append("%s: %s" % (key, e))
                out[key] = None

        attempt("version", lambda: FNE.get("/version"))
        attempt("status", lambda: FNE.get("/status"))
        attempt("stats", lambda: (lambda s: {
            k: s.get(k) for k in (
                "totalCallsProcessed", "totalCallCollisions", "totalCallSwitches", "totalActiveCalls",
                "ridTotalEntries", "tgTotalEntries", "peerListTotalEntries", "adjSiteMapTotalEntries",
                "tableLastLoad")
        })(FNE.get("/stats")))
        attempt("health", lambda: (FNE.get("/health") or {}).get("health"))
        attempt("peers", fetch_peers)
        tgs_holder = {}
        try:
            tgs_holder["tgs"] = fetch_tgs()
        except FneError as e:
            errors.append("talkgroups: %s" % e)
            tgs_holder["tgs"] = []
        attempt("units", lambda: (lambda u: {
            "totalRegistered": u["totalRegistered"], "totalDirect": u["totalDirect"],
            "totalAffiliations": u["totalAffiliations"], "totalRecovering": u.get("totalRecovering", 0),
            "grants": u["grants"], "count": len(u["units"]), "items": u["units"],
        })(fetch_units(out.get("peers"))))
        out["tgs"] = tgs_holder["tgs"]
        out["system"] = system_info()
        out["errors"] = errors
        return out

    # ---- POST APIs ----

    def _api_post(self, path, body):
        if KMF_ONLY and not (path.startswith("/api/kmf") or path == "/api/password"):
            raise ValueError("KMF 平台仅提供密钥管理功能")
        if path == "/api/talkgroups/save":
            tgtype = parse_tg_type(body)
            payload = parse_tg_payload(body)
            orig = body.get("orig")
            orig_key = None
            if orig is not None:
                if not isinstance(orig, dict):
                    raise ValueError("orig 应为对象")
                try:
                    o_tgid = int(orig.get("tgid", 0))
                    o_slot = int(orig.get("slot", 0))
                except (TypeError, ValueError):
                    raise ValueError("orig 参数无效")
                if o_tgid < 1 or o_tgid > 16777215 or o_slot not in (1, 2):
                    raise ValueError("orig 参数无效")
                orig_key = "%d:%d" % (o_tgid, o_slot)
            FNE.put("/tg/add", payload)
            warnings = []
            new_src = payload["source"]
            new_key = "%d:%d" % (new_src["tgid"], new_src["slot"])
            if orig_key and orig_key != new_key:
                try:
                    FNE.put("/tg/delete", {"tgid": int(orig_key.split(":")[0]), "slot": int(orig_key.split(":")[1])})
                except FneError as e:
                    warnings.append("旧 TG 条目删除失败: %s" % e)
            commit_ok, commit_err = True, None
            try:
                FNE.get("/tg/commit")
            except FneError as e:
                commit_ok, commit_err = False, str(e)
            try:
                types = load_tg_types()
                if orig_key and orig_key != new_key:
                    types.pop(orig_key, None)
                types[new_key] = tgtype
                store_tg_types(types)
            except OSError as e:
                warnings.append("通话组类型信息保存失败: %s" % e)
            if not commit_err and warnings:
                commit_err = "; ".join(warnings)
            return self._send_json({"ok": True, "committed": commit_ok, "warning": commit_err, "tgs": fetch_tgs()})
        if path == "/api/talkgroups/toggle":
            tgid = int(body.get("tgid", 0))
            slot = int(body.get("slot", 1))
            active = bool(body.get("active"))
            current = None
            for t in fetch_tgs():
                if t["tgid"] == tgid and t["slot"] == slot:
                    current = t
                    break
            if current is None:
                raise ValueError("未找到通话组 TGID=%s 时隙=%s" % (tgid, slot))
            current["active"] = active
            payload = parse_tg_payload(current)
            FNE.put("/tg/add", payload)
            commit_ok, commit_err = True, None
            try:
                FNE.get("/tg/commit")
            except FneError as e:
                commit_ok, commit_err = False, str(e)
            return self._send_json({"ok": True, "committed": commit_ok, "warning": commit_err, "tgs": fetch_tgs()})
        if path == "/api/talkgroups/delete":
            tgid = int(body.get("tgid", 0))
            slot = int(body.get("slot", 1))
            FNE.put("/tg/delete", {"tgid": tgid, "slot": slot})
            commit_ok, commit_err = True, None
            try:
                FNE.get("/tg/commit")
            except FneError as e:
                commit_ok, commit_err = False, str(e)
            try:
                types = load_tg_types()
                types.pop("%d:%d" % (tgid, slot), None)
                store_tg_types(types)
            except OSError:
                pass
            return self._send_json({"ok": True, "committed": commit_ok, "warning": commit_err, "tgs": fetch_tgs()})
        if path == "/api/talkgroups/reload":
            FNE.get("/reload-tgs")
            return self._send_json({"ok": True, "tgs": fetch_tgs()})
        if path == "/api/peers/reset":
            peer_id = int(body.get("peerId", 0))
            if peer_id <= 0:
                raise ValueError("peerId 无效")
            FNE.put("/peer/reset", {"peerId": peer_id})
            return self._send_json({"ok": True})
        if path == "/api/peers/save":
            payload = parse_peer_payload(body)
            clear_password = bool(body.get("clearPassword", False))
            peer_type = str(body.get("peerType", "") or "").strip().lower()
            if peer_type and peer_type not in PEER_TYPE_NAMES:
                raise ValueError("Peer 类型只能是 cc / vc / console / other")
            group_given = "group" in body or "folder" in body
            group_val = body.get("group", body.get("folder")) if group_given else None
            if group_given and group_val is not None:
                group_val = parse_peer_group_name(group_val, required=False)
            parent_given = "parentPeerId" in body or "parentCc" in body
            parent_val = body.get("parentPeerId", body.get("parentCc")) if parent_given else None
            if parent_given:
                try:
                    parent_val = int(parent_val or 0)
                except (TypeError, ValueError):
                    raise ValueError("归属控制信道 Peer ID 必须是整数")
                if parent_val < 0 or parent_val > 999999999:
                    raise ValueError("归属控制信道 Peer ID 取值范围 0 - 999999999")
                if parent_val == payload["peerId"]:
                    raise ValueError("Peer 不能归属到自身")

            # 编辑已有 Peer 时，如果只调整本地类型/分组/归属关系且不修改 FNE 白名单字段，
            # 不触碰 FNE /peer/add，避免误清独立接入密码或打断在线连接。
            existing_acl = None
            try:
                acl_data = FNE.get("/peer/list")
                existing_acl = next((p for p in (acl_data.get("peers") or [])
                                     if int(p.get("peerId", 0) or 0) == payload["peerId"]), None)
            except FneError:
                existing_acl = None
            if existing_acl is not None:
                acl_fields = (
                    "peerAlias", "peerReplica", "canRequestKeys",
                    "canIssueInhibit", "hasCallPriority", "telephoneInterconnect", "allowUnitToUnit",
                )
                def _same_acl_value(a, b):
                    if isinstance(a, bool) or isinstance(b, bool):
                        return bool(a) == bool(b)
                    return a == b
                local_only = (not payload["peerPassword"] and not clear_password and
                              all(_same_acl_value(payload[k], existing_acl.get(k)) for k in acl_fields))
                if local_only:
                    try:
                        with PEER_STATE_LOCK:
                            cur = load_peer_meta().get(str(payload["peerId"])) or {}
                            save_peer_meta(payload["peerId"], peer_type or cur.get("type") or "other",
                                           payload.get("peerAlias", ""),
                                           group_val if group_given else None,
                                           parent_val if parent_given else None)
                            if group_given and group_val:
                                names = [g["name"] for g in load_peer_groups()]
                                if group_val not in names:
                                    groups = load_peer_groups()
                                    groups.append({"name": group_val, "order": len(groups)})
                                    save_peer_groups(groups)
                    except OSError as e:
                        raise ValueError("本地类型/分组/归属信息保存失败: %s" % e)
                    data = fetch_peers()
                    data["ok"] = True
                    data["committed"] = True
                    data["warning"] = None
                    return self._send_json(data)

            if not payload["peerPassword"] and not clear_password and existing_acl and existing_acl.get("peerPassword"):
                raise ValueError("该 Peer 已配置独立接入密码；留空保存会清空密码导致基站无法登录。请重新输入密码，或勾选“清除独立密码（改用 master 密码）”后再保存。")
            FNE.put("/peer/add", payload)
            if peer_type or group_given or parent_given:
                try:
                    with PEER_STATE_LOCK:
                        cur = load_peer_meta().get(str(payload["peerId"])) or {}
                        save_peer_meta(payload["peerId"], peer_type or cur.get("type") or "other",
                                       payload.get("peerAlias", ""),
                                       group_val if group_given else None,
                                       parent_val if parent_given else None)
                        if group_given and group_val:
                            names = [g["name"] for g in load_peer_groups()]
                            if group_val not in names:
                                groups = load_peer_groups()
                                groups.append({"name": group_val, "order": len(groups)})
                                save_peer_groups(groups)
                except OSError as e:
                    raise ValueError("Peer 已写入，但本地类型/分组信息保存失败: %s" % e)
            commit_ok, commit_err = True, None
            try:
                FNE.get("/peer/commit")
            except FneError as e:
                commit_ok, commit_err = False, str(e)
            data = fetch_peers()
            data["ok"] = True
            data["committed"] = commit_ok
            data["warning"] = commit_err
            return self._send_json(data)
        if path == "/api/peers/delete":
            try:
                peer_id = int(body.get("peerId", 0))
            except (TypeError, ValueError):
                raise ValueError("Peer ID 必须是整数")
            if peer_id <= 0:
                raise ValueError("Peer ID 无效")
            FNE.put("/peer/delete", {"peerId": peer_id})
            try:
                with PEER_STATE_LOCK:
                    delete_peer_meta(peer_id)
            except OSError:
                pass
            commit_ok, commit_err = True, None
            try:
                FNE.get("/peer/commit")
            except FneError as e:
                commit_ok, commit_err = False, str(e)
            data = fetch_peers()
            data["ok"] = True
            data["committed"] = commit_ok
            data["warning"] = commit_err
            return self._send_json(data)
        if path == "/api/peers/reload":
            FNE.get("/reload-peers")
            data = fetch_peers()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/peer-groups":
            result = peer_group_action(body)
            data = fetch_peers()
            data.update({"ok": True, "groups": result["groups"]})
            return self._send_json(data)
        if path == "/api/reload":
            what = str(body.get("what", ""))
            mapping = {"tgs": "/reload-tgs", "rids": "/reload-rids", "peers": "/reload-peers"}
            if what not in mapping:
                raise ValueError("不支持的重新加载类型")
            FNE.get(mapping[what])
            return self._send_json({"ok": True})
        if path == "/api/sync":
            FNE.get("/force-update")
            return self._send_json({"ok": True, "message": "已请求 FNE 立即向已连接基站下发配置数据（ACL / TGID / 别名 / Peer 列表）"})
        if path == "/api/fne/control":
            action = str(body.get("action", ""))
            if action not in ("start", "stop", "restart"):
                raise ValueError("action 只能是 start / stop / restart")
            control_fne(action)
            state = run_cmd(["systemctl", "is-active", "dvmfne.service"]) or "unknown"
            return self._send_json({"ok": True, "action": action, "state": state})
        if path == "/api/acl/enable":
            want = body.get("enabled")
            if not isinstance(want, bool):
                raise ValueError("enabled 必须是布尔值")
            toggle_strict_mode(want)
            wait_fne_ready()
            data = fetch_rid_acl()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/features/save":
            changes = body.get("features")
            res = save_features(changes)
            if res.get("restarted"):
                wait_fne_ready()
            data = fetch_features()
            data.update({"ok": True, "changed": res.get("changed", []), "restarted": bool(res.get("restarted"))})
            return self._send_json(data)
        if path == "/api/config/save":
            res = save_config(body.get("changes"))
            if res.get("restarted"):
                wait_fne_ready()
            data = fetch_config()
            data.update({"ok": True, "changed": res.get("changed", []), "restarted": bool(res.get("restarted"))})
            return self._send_json(data)
        if path == "/api/kmf/refresh":
            res = request_kmf("refresh", timeout=15)
            data = fetch_kmf_payload()
            data.update({"ok": True, "changed": res.get("changed", []), "restarted": bool(res.get("restarted"))})
            return self._send_json(data)
        if path == "/api/kmf/config":
            res = save_kmf_config(body.get("changes"))
            if res.get("restarted"):
                wait_fne_ready()
            data = fetch_kmf_payload()
            data.update({"ok": True, "changed": res.get("changed", []), "restarted": bool(res.get("restarted"))})
            return self._send_json(data)
        if path == "/api/kmf/reload":
            FNE.get("/reload-crypto")
            time.sleep(0.3)
            res = request_kmf("refresh", timeout=15)
            data = fetch_kmf_payload()
            data.update({"ok": True, "changed": [], "restarted": False, "reloaded": True})
            return self._send_json(data)
        if path == "/api/kmf/keys":
            res = save_kmf_key(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "saved": res.get("key"), "warning": res.get("warning")})
            return self._send_json(data)
        if path == "/api/kmf/keys/delete":
            res = delete_kmf_key(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "deleted": res.get("deleted"), "warning": res.get("warning")})
            return self._send_json(data)
        if path == "/api/kmf/export":
            payload = export_kmf_key(body)
            return self._send_json({"ok": True, "container": payload})
        if path == "/api/kmf/keyset":
            res = set_kmf_keyset(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "keyset": res.get("keyset"), "warning": res.get("warning")})
            return self._send_json(data)
        if path == "/api/kmf/ridpolicy":
            acl = set_rid_key_policy(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "rids": acl.get("rids", []), "warning": acl.get("warning")})
            return self._send_json(data)
        if path == "/api/kmf/rekey":
            res = request_remote_rekey(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "rekey": res})
            return self._send_json(data)
        if path == "/api/kmf/inventory":
            res = request_remote_inventory(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "inventory": res})
            return self._send_json(data)
        if path == "/api/kmf/zeroize":
            res = request_remote_zeroize(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "zeroize": res})
            return self._send_json(data)
        if path == "/api/kmf/modify-key":
            res = _redact_modify_result(request_remote_modify_key(body))
            data = fetch_kmf_payload()
            data.update({"ok": True, "modify": res})
            return self._send_json(data)
        if path == "/api/kmf/ping":
            return self._send_json(ping_radio(body))
        if path == "/api/kmf/schedule":
            sch = save_kmf_schedule(body)
            data = fetch_kmf_payload()
            data.update({"ok": True, "schedule": sch})
            return self._send_json(data)
        if path == "/api/kmf/schedule/run":
            sch = start_kmf_schedule_run("manual")
            data = fetch_kmf_payload()
            data.update({"ok": True, "schedule": sch})
            return self._send_json(data)
        if path == "/api/acl/save":
            try:
                rid = int(body.get("rid", 0))
            except (TypeError, ValueError):
                raise ValueError("RID 必须是整数")
            if rid < 1 or rid > 4294967295:
                raise ValueError("RID 取值范围 1 - 4294967295")
            enabled = body.get("enabled", True)
            if not isinstance(enabled, bool):
                raise ValueError("enabled 必须是布尔值")
            alias = body.get("alias", "")
            if not isinstance(alias, str):
                raise ValueError("别名必须是字符串")
            alias = alias.strip()
            if len(alias) > 64:
                raise ValueError("别名不超过 64 个字符")
            if any(c in alias for c in ",\r\n"):
                raise ValueError("别名不能包含逗号或换行")
            payload = {
                "rid": rid,
                "enabled": enabled,
                "alias": alias,
                "canRequestKeys": bool(body.get("canRequestKeys", False)),
                "canRekey": bool(body.get("canRekey", False)),
            }
            FNE.put("/rid/add", payload)
            commit_ok, commit_err = True, None
            try:
                FNE.get("/rid/commit")
            except FneError as e:
                commit_ok, commit_err = False, str(e)
            data = fetch_rid_acl()
            data.update({"ok": True, "committed": commit_ok, "warning": commit_err})
            return self._send_json(data)
        if path == "/api/acl/delete":
            try:
                rid = int(body.get("rid", 0))
            except (TypeError, ValueError):
                raise ValueError("RID 必须是整数")
            if rid < 1 or rid > 4294967295:
                raise ValueError("RID 无效")
            FNE.put("/rid/delete", {"rid": rid})
            commit_ok, commit_err = True, None
            try:
                FNE.get("/rid/commit")
            except FneError as e:
                commit_ok, commit_err = False, str(e)
            data = fetch_rid_acl()
            data.update({"ok": True, "committed": commit_ok, "warning": commit_err})
            return self._send_json(data)
        if path == "/api/acl/reload":
            FNE.get("/reload-rids")
            data = fetch_rid_acl()
            data["ok"] = True
            return self._send_json(data)
        if path == "/api/password":
            current = body.get("current", "")
            new = body.get("new", "")
            if not isinstance(current, str) or not isinstance(new, str):
                raise ValueError("密码必须是字符串")
            username = load_auth()["username"]
            if not verify_login(username, current):
                time.sleep(0.4)
                raise ValueError("当前密码不正确")
            if len(new) < 8 or len(new) > 128:
                raise ValueError("新密码长度需为 8 - 128 个字符")
            if new.strip() != new:
                raise ValueError("新密码首尾不能有空白字符")
            if verify_login(username, new):
                raise ValueError("新密码不能与当前密码相同")
            store_password(new)
            cur = self._session_token()
            with SESSIONS_LOCK:
                for k in [k for k in SESSIONS if k != cur]:
                    del SESSIONS[k]
            return self._send_json({"ok": True, "message": "登录密码已修改，其他已登录会话已失效"})
        if path == "/api/units/remark":
            try:
                rid = int(body.get("rid", 0))
            except (TypeError, ValueError):
                raise ValueError("RID 必须是整数")
            if rid < 1 or rid > 4294967295:
                raise ValueError("RID 取值范围 1 - 4294967295")
            remark = body.get("remark", "")
            if not isinstance(remark, str):
                raise ValueError("备注必须是字符串")
            remark = remark.strip()
            if len(remark) > 80:
                raise ValueError("备注不超过 80 个字符")
            if any(ord(c) < 32 for c in remark):
                raise ValueError("备注不能包含换行或控制字符")
            store_remark(rid, remark)
            data = fetch_units()
            data["ok"] = True
            data["savedRid"] = rid
            return self._send_json(data)
        if path == "/api/units/action":
            result = unit_action(body)
            result["units"] = fetch_units()
            return self._send_json(result)
        return self._send_json({"ok": False, "error": "未知接口"}, 404)

    # ---- SSE 日志流 ----

    def _stream_log(self, qs):
        name = (qs.get("file") or ["DVM"])[0]
        try:
            tail = max(0, min(2000, int((qs.get("tail") or ["200"])[0])))
        except ValueError:
            tail = 200
        path = resolve_log_path(name)
        if not path:
            return self._send_json({"ok": False, "error": "非法日志文件名"}, 400)

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

        def send(payload):
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.wfile.write(b"data: " + data + b"\n\n")
            self.wfile.flush()

        pos = 0
        pending = ""
        try:
            if os.path.isfile(path):
                with open(path, "rb") as fp:
                    fp.seek(0, os.SEEK_END)
                    pos = fp.tell()
                send({"type": "lines", "file": os.path.basename(path), "exists": True, "lines": tail_lines(path, tail)})
            else:
                send({"type": "lines", "file": os.path.basename(name), "exists": False, "lines": []})
            last_beat = time.time()
            while not SHUTDOWN.is_set():
                new_path = resolve_log_path(name) or path
                if new_path != path:
                    path = new_path
                    pos = 0
                    pending = ""
                    exists = os.path.isfile(path)
                    send({"type": "switch", "file": os.path.basename(path), "exists": exists, "lines": tail_lines(path, tail) if exists else []})
                if os.path.isfile(path):
                    try:
                        size = os.path.getsize(path)
                    except OSError:
                        size = pos
                    if size < pos:
                        pos = 0
                        pending = ""
                    if size > pos:
                        try:
                            with open(path, "rb") as fp:
                                fp.seek(pos)
                                data = fp.read(min(size - pos, 262144))
                                pos = fp.tell()
                        except OSError:
                            data = b""
                        if data:
                            pending += data.decode("utf-8", "replace")
                            parts = pending.split("\n")
                            pending = parts.pop()
                            if parts:
                                send({"type": "lines", "file": os.path.basename(path), "lines": parts})
                if time.time() - last_beat >= 15:
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    last_beat = time.time()
                time.sleep(0.4)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return


class WebServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    global CONFIG, FNE
    CONFIG = load_config()
    FNE = FneClient(CONFIG["fne"]["url"], CONFIG["fne"]["password"])
    if KMF_ONLY:
        threading.Thread(target=kmf_history_worker, name="kmf-history", daemon=True).start()
        threading.Thread(target=kmf_schedule_worker, name="kmf-schedule", daemon=True).start()
    else:
        threading.Thread(target=peer_activity_worker, name="peer-activity", daemon=True).start()
    listen_port = int(os.environ.get("DVM_WEB_PORT") or CONFIG["listenPort"])
    httpd = WebServer((CONFIG["listenHost"], listen_port), Handler)

    def _stop(*_):
        SHUTDOWN.set()
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    import signal
    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    sys.stderr.write("DVM Web manager listening on http://%s:%s\n" % (CONFIG["listenHost"], listen_port))
    try:
        httpd.serve_forever(poll_interval=0.5)
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
