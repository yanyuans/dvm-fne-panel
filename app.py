#!/usr/bin/env python3
"""DVM 核心网 Web 管理后台。

只依赖 Python 3 标准库：
  * 代理核心网 FNE 的 REST API（127.0.0.1:9990），提供通话组控制、设备/基站状态等接口；
  * 通过 SSE 实时推送 /var/log/dvm 下的 DVM / P25_CC 等日志文件；
  * 提供静态前端页面（static/index.html）。
"""

import base64
import hashlib
import hmac
import http.cookies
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
    """核心网 FNE REST API 客户端（自动完成 /auth 令牌认证与失效重试）。"""

    def __init__(self, base_url, password, timeout=8):
        self.base = base_url.rstrip("/")
        self.password = password
        self.timeout = timeout
        self._token = None
        self._lock = threading.Lock()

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

    def request(self, method, path, payload=None):
        with self._lock:
            for attempt in (0, 1):
                if self._token is None:
                    self._auth_locked()
                headers = {"X-DVM-Auth-Token": self._token, "Accept": "application/json"}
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
                inner_status = body.get("status") if isinstance(body, dict) else None
                if attempt == 0 and (status == 401 or inner_status == 401):
                    self._token = None
                    continue
                if status >= 400 or (isinstance(inner_status, int) and inner_status >= 400):
                    msg = body.get("message") if isinstance(body, dict) else None
                    raise FneError(msg or ("FNE 返回错误 (HTTP %s)" % status), status)
                return body if isinstance(body, dict) else {"data": body}
        raise FneError("FNE 请求失败")

    def get(self, path):
        return self.request("GET", path)

    def put(self, path, payload=None):
        return self.request("PUT", path, payload if payload is not None else {})

    def post(self, path, payload=None):
        return self.request("POST", path, payload if payload is not None else {})


FNE = None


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
    r"KMM response|REKEY_CMD|WARM_START_CMD|KMM_Rekey|KMM_Rekey_)",
    re.IGNORECASE,
)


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
    try:
        peer_count = int(FNE.get("/peer/count").get("peerCount", 0) or 0)
    except FneError as e:
        errors.append("peer/count: %s" % e)
    if peer_count > 0:
        try:
            q = FNE.get("/peer/query")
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
            })
    acl_list.sort(key=lambda p: p["peerId"])
    return {"connected": connected, "acl": acl_list, "errors": errors}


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
    for c in (peers or {}).get("connected") or []:
        conn_peers[c["peerId"]] = c.get("identity") or ""
    for a in (peers or {}).get("acl") or []:
        acl_peers[a["peerId"]] = a.get("alias") or ""

    def peer_info(pid):
        label = acl_peers.get(pid) or conn_peers.get(pid) or ""
        return {"peerId": pid, "label": label, "online": pid in conn_peers}

    remarks = load_remarks()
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

    units = {}

    def ensure(rid):
        u = units.get(rid)
        if u is None:
            a = acl_by_id.get(rid)
            u = {
                "rid": rid,
                "alias": (a or {}).get("alias", "") or "",
                "enabled": bool((a or {}).get("enabled", True)) if a else None,
                "inAcl": a is not None,
                "registered": False,
                "peerIds": [],
                "talkgroups": [],
                "remark": remarks.get(str(rid), ""),
            }
            units[rid] = u
        return u

    direct_regs = set()
    for rid in reg.get("units") or []:
        direct_regs.add(int(rid))
        ensure(int(rid))["registered"] = True

    for peer in aff.get("affiliations") or []:
        if not isinstance(peer, dict):
            continue
        pid = int(peer.get("peerId", 0))
        for a in peer.get("affiliations") or []:
            if not isinstance(a, dict):
                continue
            u = ensure(int(a.get("srcId", 0)))
            if pid not in u["peerIds"]:
                u["peerIds"].append(pid)
            tg = int(a.get("dstId", 0))
            if tg not in u["talkgroups"]:
                u["talkgroups"].append(tg)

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
        # 级联站点的电台在本地 FNE 注册，中心只收到复制来的 Affiliation；有关联上报即视为已注册
        if u["peerIds"]:
            u["registered"] = True
        u["directRegistered"] = u["rid"] in direct_regs
    total_registered = sum(1 for u in unit_list if u["registered"])
    return {
        "units": unit_list,
        "totalRegistered": total_registered,
        "totalDirect": len(direct_regs),
        "totalAffiliations": sum(len(u["talkgroups"]) for u in unit_list),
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
        if not ("kmm" in low or "rekey" in low or "otar" in low or "changeover" in low):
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


def fetch_kmf_payload():
    state = load_kmf_state_file()
    if state is None:
        request_kmf("refresh", timeout=15)
        state = load_kmf_state_file()
        if state is None:
            raise ValueError("尚未读取到 KMF 状态（请确认 dvm-kmf-ctl 已安装并初始化）")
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
    operations = []
    try:
        op_res = FNE.get("/rid/operation/last/64")
        raw_ops = op_res.get("operations") if isinstance(op_res.get("operations"), list) else []
        operations = normalize_kmf_operations(raw_ops)
    except FneError as e:
        errors.append("operations: %s" % e)
    # FNE 只保留最近约 5 分钟的操作记录且重启即清空，这里合并 Web 端落盘历史
    operations = merge_kmf_operations(operations)[:KMF_OPERATIONS_SHOWN]
    log_lines = []
    try:
        log_path = resolve_log_path("DVM")
        if log_path and os.path.isfile(log_path):
            for line in tail_lines(log_path, 4000):
                if not KMF_LOG_RE.search(line):
                    continue
                if len(line) > 600:
                    line = line[:600] + "…"
                log_lines.append(line)
            log_lines = log_lines[-60:]
    except OSError:
        pass
    return {"ok": True, "state": state, "live": live, "rids": rids, "operations": operations, "logs": log_lines, "errors": errors}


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


def _clean_kmf_key(data):
    if not isinstance(data, dict):
        raise ValueError("缺少密钥数据")
    kind = str(data.get("type", "")).lower()
    if kind not in KMF_KEY_TYPES:
        raise ValueError("密钥类型必须是 TEK、UKEK 或 LLA")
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
        "keysetId": as_int("keysetId", 1, 15, "Keyset ID"),
        "sln": as_int("sln", 0, 4095, "SLN"),
        "algId": as_int("algId", 0, 255, "算法 ID"),
        "kId": as_int("kId", 0, 65535, "Key ID"),
        "rsiId": 0 if kind == "tek" else as_int("rsiId", 1, 16777215, "RSI"),
    }
    key_hex = re.sub(r"[\s:_-]", "", str(data.get("key", ""))).upper()
    if key_hex:
        if not re.fullmatch(r"[0-9A-F]+", key_hex) or len(key_hex) % 2:
            raise ValueError("密钥必须是十六进制字符串")
        if len(key_hex) not in (32, 48, 64):
            raise ValueError("密钥长度必须为 16 / 24 / 32 字节（32 / 48 / 64 个十六进制字符）")
        if out["algId"] == 132 and len(key_hex) != 64:
            raise ValueError("AES-256 密钥必须为 64 个十六进制字符")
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


def request_remote_rekey(body):
    if not isinstance(body, dict):
        raise ValueError("请求格式无效")
    rid = body.get("rid")
    if isinstance(rid, bool) or not isinstance(rid, int) or not (1 <= rid <= 4294967295):
        raise ValueError("RID 无效")
    return FNE.put("/p25/kmf/rekey", {"rid": rid})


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
            return self._send_json(fetch_kmf_payload())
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
            "totalAffiliations": u["totalAffiliations"],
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
            FNE.put("/peer/add", payload)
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
