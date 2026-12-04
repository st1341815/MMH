#!/usr/bin/env python3
"""MMH Memo Gateway — 独立端口 7776 的移动端接入层。

设计约束（与方案一致）：
  * 不修改 MMH 任何代码、不新增 MMH 设置项。
  * 客户端只持有本网关签发的 gw_key，永不下发 MMH 的 Access Key。
  * 只做「鉴权 + 转发 + 投影」，绝不在网关里重算余额或收支。

已落地：M1 ping/accounts/categories，M2 只读三屏，M3 记账 CRUD（新增/改/删）。
OCR（ocr/scan）在 M4，路由先占位。

M3 的核心难点不是转发，是 MMH 的 **PUT 是整体替换**：不传 date 就变成今天、
不传 note 就清空、不传 tagIds 就清空标签。App 只想改备注时，若直接 PUT
{id, note}，这一笔的日期和标签会被静默改掉。所以网关的 PUT 必须做「读-改-写」，
并且硬性拒绝 amount/date/type/accountId —— 改这些会静默断开报销单与业务关联。
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import math
import os
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib import error as urlerror
from urllib import request as urlrequest
from urllib.parse import quote, unquote

GATEWAY_VERSION = "0.1.0-m3"
KEY_PREFIX = "mmhg_"
DEFAULT_CONFIG = "config.json"


# ─────────────────────────── 配置 ───────────────────────────


def _default_config() -> dict:
    return {
        "listen_host": "0.0.0.0",
        "listen_port": 7776,
        # 网关所在机器如何访问 MMH。systemd 部署用回环地址即可。
        "mmh_base": "http://127.0.0.1:7777",
        # 在 MMH「设置 → MCP 接入说明」创建、scope=write 的 Access Key。
        # 留空时只有 ping 可用，转发端点返回 502 CONFIG_MISSING_MMH_KEY。
        "mmh_api_key": "",
        # M4 才会用到；M1 仅做健康探测的可选展示。
        "ocr_base": "http://127.0.0.1:8009",
        "upstream_timeout_sec": 15,
        "max_body_bytes": 10485760,
        "keys_file": "keys.json",
        "log_file": "",
        # 管理接口（/admin/v1/*）的共享令牌。只有 MMH 服务端会带它调用，
        # 留空 = 管理接口关闭。生成：python3 -c "import secrets;print(secrets.token_urlsafe(32))"
        "admin_token": "",
        "rate_limit": {"max_failures": 10, "cooldown_sec": 60},
    }


def load_config(path: str) -> dict:
    cfg = _default_config()
    if path and os.path.exists(path):
        with open(path, "r", encoding="utf-8") as fh:
            user = json.load(fh)
        if not isinstance(user, dict):
            raise SystemExit(f"配置文件格式错误：{path} 顶层必须是对象")
        cfg.update(user)
    # 相对路径按配置文件所在目录解析，避免 systemd 的 WorkingDirectory 依赖
    base_dir = os.path.dirname(os.path.abspath(path)) if path else os.getcwd()
    for key in ("keys_file", "log_file"):
        if cfg.get(key) and not os.path.isabs(cfg[key]):
            cfg[key] = os.path.join(base_dir, cfg[key])
    if not cfg.get("keys_file"):
        cfg["keys_file"] = os.path.join(base_dir, "keys.json")
    return cfg


def save_config(path: str, cfg: dict) -> None:
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


# ─────────────────────── 客户端 Key 仓库 ───────────────────────


def _hash_key(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _key_preview(raw_hash: str) -> str:
    # 只用于日志与列表展示：哈希本身不可逆，取前 8 位当指纹
    return raw_hash[:8]


class KeyStore:
    """keys.json 的读写与校验。

    文件里只有 sha256 哈希，没有明文，所以这个文件即使被读走也拿不到 Key。
    """

    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        self._keys: list[dict] = []
        self._mtime_ns = 0
        self._load()

    def _load(self) -> None:
        if not os.path.exists(self.path):
            self._keys = []
            self._flush()
            return
        with open(self.path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        self._keys = list(raw.get("keys", []))
        self._mtime_ns = os.stat(self.path).st_mtime_ns

    def _reload_if_changed_locked(self) -> None:
        """`gw.py key revoke` 由另一个进程改文件，服务进程必须跟上。

        吊销手机上的 Key 不能等重启网关 —— 这是安全操作，要秒级生效。
        """
        try:
            st = os.stat(self.path)
        except OSError:
            return
        if st.st_mtime_ns == self._mtime_ns:
            return
        try:
            with open(self.path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
            self._keys = list(raw.get("keys", []))
            self._mtime_ns = st.st_mtime_ns
        except (OSError, json.JSONDecodeError) as exc:
            print(f"[gw] keys.json 重载失败，继续用内存态：{exc}", file=sys.stderr)

    def _flush(self) -> None:
        payload = {"version": 1, "keys": self._keys}
        tmp = f"{self.path}.tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    # ── 写 ──

    def create(self, name: str, scope: str) -> str:
        if scope not in ("read", "write"):
            raise ValueError("scope 只能是 read 或 write")
        raw = KEY_PREFIX + secrets.token_urlsafe(24)
        record = {
            "id": secrets.token_hex(8),
            "name": name,
            "scope": scope,
            "hash": _hash_key(raw),
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "lastUsedAt": None,
            "enabled": True,
        }
        with self._lock:
            if any(k["name"] == name for k in self._keys):
                raise ValueError(f"名称已存在：{name}")
            self._keys.append(record)
            self._flush()
        return raw

    def revoke(self, name: str) -> bool:
        with self._lock:
            for k in self._keys:
                if k["name"] == name:
                    k["enabled"] = False
                    self._flush()
                    return True
        return False

    def delete(self, name: str) -> bool:
        with self._lock:
            before = len(self._keys)
            self._keys = [k for k in self._keys if k["name"] != name]
            if len(self._keys) != before:
                self._flush()
                return True
        return False

    def touch(self, record: dict) -> None:
        # lastUsedAt 只做粗粒度记录，避免每次请求都落盘
        last = record.get("lastUsedAt")
        now = time.time()
        if last and now - float(last) < 60:
            return
        with self._lock:
            for k in self._keys:
                if k["id"] == record["id"]:
                    k["lastUsedAt"] = now
                    self._flush()
                    return

    # ── 读 ──

    def verify(self, raw: str) -> dict | None:
        digest = _hash_key(raw)
        with self._lock:
            self._reload_if_changed_locked()
            for k in self._keys:
                if k.get("enabled") and hmac.compare_digest(k.get("hash", ""), digest):
                    return dict(k)
        return None

    def list(self) -> list[dict]:
        with self._lock:
            return [
                {
                    "id": k["id"],
                    "name": k["name"],
                    "scope": k["scope"],
                    "fingerprint": _key_preview(k["hash"]),
                    "createdAt": k.get("createdAt"),
                    "lastUsedAt": k.get("lastUsedAt"),
                    "enabled": k.get("enabled", True),
                }
                for k in self._keys
            ]


# ─────────────────────────── 限流 ───────────────────────────


class FailureLimiter:
    """同一来源连续失败过多时冷却一段时间。内存态，重启即清空。"""

    def __init__(self, max_failures: int, cooldown_sec: int):
        self.max = max_failures
        self.cooldown = cooldown_sec
        self._lock = threading.Lock()
        self._state: dict[str, dict] = {}

    def blocked(self, ip: str) -> int:
        """返回剩余冷却秒数，0 表示未封。"""
        with self._lock:
            st = self._state.get(ip)
            if not st:
                return 0
            remain = int(st["until"] - time.time())
            return remain if remain > 0 else 0

    def fail(self, ip: str) -> None:
        with self._lock:
            st = self._state.setdefault(ip, {"count": 0, "until": 0.0})
            st["count"] += 1
            if st["count"] >= self.max:
                st["until"] = time.time() + self.cooldown
                st["count"] = 0

    def reset(self, ip: str) -> None:
        with self._lock:
            self._state.pop(ip, None)


# ─────────────────────── 上游转发 ───────────────────────


class GatewayError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class Upstream:
    def __init__(self, cfg: dict):
        self.base = str(cfg.get("mmh_base") or "").rstrip("/")
        self.api_key = str(cfg.get("mmh_api_key") or "").strip()
        self.timeout = float(cfg.get("upstream_timeout_sec") or 15)

    def _request(self, method: str, path: str, query: str = "", body: bytes | None = None,
                 with_auth: bool = True, timeout: float | None = None) -> tuple[int, bytes]:
        url = f"{self.base}{path}"
        if query:
            url = f"{url}?{query}"
        req = urlrequest.Request(url, data=body, method=method)
        req.add_header("Accept", "application/json")
        if body is not None:
            req.add_header("Content-Type", "application/json")
        if with_auth:
            if not self.api_key:
                raise GatewayError(
                    502,
                    "CONFIG_MISSING_MMH_KEY",
                    "网关未配置 MMH Access Key，请在 config.json 填写 mmh_api_key",
                )
            req.add_header("Authorization", f"Bearer {self.api_key}")
        try:
            with urlrequest.urlopen(req, timeout=timeout or self.timeout) as resp:
                return resp.status, resp.read()
        except urlerror.HTTPError as exc:
            return exc.code, exc.read()
        except urlerror.URLError as exc:
            raise GatewayError(502, "UPSTREAM_UNREACHABLE", f"连不上 MMH：{exc.reason}") from exc
        except TimeoutError as exc:
            raise GatewayError(504, "UPSTREAM_TIMEOUT", "MMH 响应超时") from exc

    def json_call(self, method: str, path: str, query: str = "", body: bytes | None = None) -> tuple[int, dict]:
        status, raw = self._request(method, path, query, body)
        try:
            payload = json.loads(raw.decode("utf-8")) if raw else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise GatewayError(502, "UPSTREAM_BAD_RESPONSE", f"MMH 返回了非 JSON 内容（HTTP {status}）") from exc

        if status in (401, 403) and isinstance(payload, dict):
            # 到这里说明客户端 gw_key 是好的，坏的是网关持有的 MMH Key。
            # 绝不能把 401 透给 App，否则用户会以为自己的 Key 填错了。
            raise GatewayError(
                502,
                "UPSTREAM_AUTH_FAILED",
                "网关持有的 MMH Access Key 无效或已吊销，请到 MMH 设置页重新创建并更新 config.json",
            )
        return status, payload

    def health(self) -> dict:
        try:
            status, raw = self._request("GET", "/api/health", with_auth=False, timeout=5)
            data = json.loads(raw.decode("utf-8")) if raw else {}
            return {"reachable": status == 200, "status": status, "version": data.get("version"), "db": data.get("db")}
        except GatewayError as exc:
            return {"reachable": False, "error": exc.code}
        except json.JSONDecodeError:
            return {"reachable": False, "error": "BAD_RESPONSE"}


# ─────────────────────── 字段投影 ───────────────────────

ACCOUNT_FIELDS = (
    "id", "name", "kind", "balance", "currency", "groupName",
    "institutionName", "usageCount", "lastUsedAt", "isAggregate", "investProductType",
)


def project_account(row: dict) -> dict:
    """只保留移动端要用的字段；balance 原样透传，绝不重算。"""
    out = {k: row.get(k) for k in ACCOUNT_FIELDS}
    out["balance"] = row.get("balance", 0)
    return out


CATEGORY_TYPES = ("expense", "income", "advance", "transfer", "investment")

# 流水列表只投影这 14 个字段：MMH 的原始行带 attachments / 业务关联 / 对账快照，
# 移动端一屏用不上，全量下发会让首屏慢 3~5 倍。
ENTRY_FIELDS = (
    "id", "date", "postedAt", "type", "amount", "displayAmount", "currency",
    "categoryId", "categoryName", "accountId", "accountName", "toAccountName",
    "note", "source", "fundSubtype",
)


def build_category_tree(rows: list[dict]) -> dict:
    """扁平分类 → {byType: {expense: [树], ...}}，供 App 直接渲染三级选择器。"""
    nodes = {r["id"]: {**r, "children": []} for r in rows}
    roots_by_type: dict[str, list[dict]] = {t: [] for t in CATEGORY_TYPES}
    for r in rows:
        parent_id = r.get("parentId")
        node = nodes[r["id"]]
        if parent_id and parent_id in nodes:
            nodes[parent_id]["children"].append(node)
        else:
            roots_by_type.setdefault(r.get("type") or "expense", []).append(node)

    def strip(node: dict) -> dict:
        return {
            "id": node["id"],
            "name": node["name"],
            "type": node.get("type"),
            "children": [strip(c) for c in node["children"]],
        }

    return {t: [strip(n) for n in sorted(items, key=lambda x: x.get("sortOrder") or 0)]
            for t, items in roots_by_type.items()}


# ──────────────────── M3 记账写路由（入参校验） ────────────────────

# App 只做这三种。advance（代付）要选往来对象、investment（投资）要选产品与份额，
# 表单复杂度远超「记一笔」——不做，比做了但记错强。
WRITE_TYPES = ("expense", "income", "transfer")

# 编辑只开放这三项。其余字段 MMH 的 PUT 虽然「能吃」，但会静默断开
# 报销单 / 业务关联 / 基金份额，属于 Web 端才该做的事（那里会列出影响并让你确认）。
EDITABLE_FIELDS = ("note", "categoryId", "tagIds")
LOCKED_ON_EDIT = ("amount", "date", "postedAt", "type", "accountId", "toAccountId")

MAX_AMOUNT = 1_000_000_000


def _today() -> str:
    return time.strftime("%Y-%m-%d")


def _parse_json_body(raw: bytes) -> dict:
    try:
        body = json.loads(raw.decode("utf-8")) if raw else {}
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise GatewayError(400, "INVALID_REQUEST_BODY", "请求体不是合法 JSON") from exc
    if not isinstance(body, dict):
        raise GatewayError(400, "INVALID_REQUEST_BODY", "请求体必须是 JSON 对象")
    return body


def _require_amount(value) -> float:
    # bool 是 int 的子类，`True` 会被当成 1 块钱 —— 这种账比报错更难排查。
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise GatewayError(400, "INVALID_AMOUNT", "金额必须是数字")
    amount = float(value)
    if not math.isfinite(amount):
        raise GatewayError(400, "INVALID_AMOUNT", "金额不是有效数字")
    if amount <= 0:
        # 正负号由 MMH 按 type 决定，客户端只填绝对值，避免「支出记成 -32」这种双负。
        raise GatewayError(400, "INVALID_AMOUNT", "金额必须大于 0（正负号由记账类型决定）")
    if amount > MAX_AMOUNT:
        raise GatewayError(400, "INVALID_AMOUNT", "金额超出合理范围")
    return amount


def _require_date(value) -> str:
    """MMH 收到非法日期是**静默回退到今天**（`new Date()`），网关必须在入口挡掉。"""
    text = str(value or "").strip()
    if not text:
        raise GatewayError(400, "INVALID_DATE", "缺少日期（YYYY-MM-DD）")
    try:
        time.strptime(text, "%Y-%m-%d")
    except ValueError as exc:
        raise GatewayError(400, "INVALID_DATE", f"日期必须是合法的 YYYY-MM-DD：{text}") from exc
    return text


def _ymd(value) -> str:
    """记录里的 date 是 ISO 时间串，PUT 只认 YYYY-MM-DD。"""
    if isinstance(value, str) and len(value) >= 10 and value[4] == "-" and value[7] == "-":
        return value[:10]
    return _today()


def _clean_note(value) -> str:
    """空串是合法值（表示清空备注），所以不能用 `if value` 判断。"""
    return str(value or "").strip()[:200]


def build_update_payload(entry_id: str, entry: dict, body: dict) -> dict:
    """把「只想改备注」翻译成 MMH 能接受的**整行** PUT。

    MMH 的 PUT 是整体替换：省略 date → 变成今天；省略 note → 清空；
    省略 tagIds → 清空标签。所以先拿现值，再把白名单字段叠上去。
    """
    merged = {
        "id": entry_id,
        "type": entry.get("type"),
        "date": _ymd(entry.get("date")),
        "amount": abs(float(entry.get("amount") or 0)),
        "accountId": entry.get("accountId"),
        "categoryId": entry.get("categoryId") or None,
        "note": entry.get("note") or "",
        "tagIds": [t.get("tagId") for t in (entry.get("entryTags") or []) if t and t.get("tagId")],
    }

    if "note" in body:
        merged["note"] = _clean_note(body.get("note"))
    if "categoryId" in body:
        # "" 与 null 都表示「清掉分类」，这里统一成 None，别让空串飘到上游
        merged["categoryId"] = str(body.get("categoryId") or "").strip() or None
    if "tagIds" in body:
        raw = body.get("tagIds")
        if not isinstance(raw, list):
            raise GatewayError(400, "INVALID_TAG_IDS", "tagIds 必须是数组")
        merged["tagIds"] = [str(t) for t in raw if isinstance(t, str) and t]

    if not merged["accountId"]:
        raise GatewayError(502, "UPSTREAM_BAD_RESPONSE", "上游记录缺少 accountId，无法安全修改")
    return merged


# ─────────────────────── HTTP 层 ───────────────────────


class Gateway:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.store = KeyStore(cfg["keys_file"])
        self.limiter = FailureLimiter(
            int(cfg["rate_limit"]["max_failures"]),
            int(cfg["rate_limit"]["cooldown_sec"]),
        )
        self.upstream = Upstream(cfg)
        self._log_lock = threading.Lock()
        self.log_file = cfg.get("log_file") or ""
        self._cat_cache: tuple[float, dict] | None = None
        self._acc_cache: tuple[float, dict] | None = None

    def account_index(self) -> dict:
        """账户表 30 秒缓存。MMH 对不存在的账户会抛异常返回 **500 INTERNAL_ERROR**，
        App 会把那当成「服务器挂了」，而不是「这个账户已经被删了」。"""
        now = time.time()
        if self._acc_cache and now - self._acc_cache[0] < 30:
            return self._acc_cache[1]
        _, payload = self.upstream.json_call("GET", "/api/v1/accounts", "")
        index = {a["id"]: a for a in (payload.get("accounts") or []) if a.get("id")}
        self._acc_cache = (now, index)
        return index

    def validate_account(self, account_id: str, label: str = "账户") -> None:
        try:
            index = self.account_index()
        except GatewayError:
            return
        row = index.get(account_id)
        if row is None:
            raise GatewayError(400, "ACCOUNT_NOT_FOUND", f"{label}不存在或已被删除，请重新选择")
        if row.get("isAggregate"):
            raise GatewayError(400, "ACCOUNT_NOT_WRITABLE", f"{label}「{row.get('name')}」是汇总视图，不能用来记账")

    def category_index(self) -> dict:
        """分类表 30 秒缓存。只为校验用：MMH 对不存在 / 类型不匹配的分类是**静默置空**的，
        用户在 App 里选了「咖啡」，服务端悄悄记成「未分类」，这比报错更难发现。"""
        now = time.time()
        if self._cat_cache and now - self._cat_cache[0] < 30:
            return self._cat_cache[1]
        _, payload = self.upstream.json_call("GET", "/api/v1/category", "")
        index = {r["id"]: r for r in (payload.get("categories") or []) if r.get("id")}
        self._cat_cache = (now, index)
        return index

    def validate_category(self, category_id: str, entry_type: str) -> None:
        try:
            index = self.category_index()
        except GatewayError:
            # 上游一时拿不到分类表，不该因此把用户的记账请求挡死 —— 让 MMH 自己去判。
            return
        row = index.get(category_id)
        if row is None:
            raise GatewayError(400, "CATEGORY_NOT_FOUND", "分类不存在或已被删除，请重新选择")
        if row.get("type") and row.get("type") != entry_type:
            raise GatewayError(
                400, "CATEGORY_TYPE_MISMATCH",
                f"这个分类属于「{row.get('type')}」，与记账类型「{entry_type}」不符",
            )

    def audit(self, entry: dict) -> None:
        line = json.dumps(entry, ensure_ascii=False)
        if not self.log_file:
            return
        with self._log_lock:
            try:
                with open(self.log_file, "a", encoding="utf-8") as fh:
                    fh.write(line + "\n")
            except OSError:
                pass


class Handler(BaseHTTPRequestHandler):
    server_version = f"mmh-gateway/{GATEWAY_VERSION}"
    gateway: Gateway  # 由 make_server 注入

    # ── 基础工具 ──

    def log_message(self, fmt: str, *args) -> None:  # 静默默认 access log
        return

    def _client_ip(self) -> str:
        return self.client_address[0]

    def _read_body(self) -> bytes:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise GatewayError(400, "BAD_CONTENT_LENGTH", "Content-Length 不合法")
        if length > int(self.gateway.cfg["max_body_bytes"]):
            raise GatewayError(413, "BODY_TOO_LARGE", "请求体过大")
        return self.rfile.read(length) if length > 0 else b""

    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, X-Api-Key, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def _fail(self, status: int, code: str, message: str) -> None:
        self._json(status, {"ok": False, "code": code, "error": message})

    # ── 鉴权 ──

    def _client_key(self) -> str:
        auth = self.headers.get("authorization") or ""
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        return (self.headers.get("x-api-key") or "").strip()

    def _authenticate(self, need_write: bool) -> dict:
        ip = self._client_ip()
        remain = self.gateway.limiter.blocked(ip)
        if remain > 0:
            raise GatewayError(429, "TOO_MANY_FAILURES", f"尝试过于频繁，请 {remain} 秒后再试")

        raw = self._client_key()
        if not raw:
            raise GatewayError(401, "UNAUTHORIZED", "缺少 API Key（Authorization: Bearer <key>）")
        # 格式不对与不存在返回同一个错误码，避免被用来枚举 Key
        record = self.gateway.store.verify(raw) if raw.startswith(KEY_PREFIX) else None
        if record is None:
            self.gateway.limiter.fail(ip)
            raise GatewayError(401, "INVALID_API_KEY", "API Key 无效")

        if need_write and record.get("scope") != "write":
            raise GatewayError(403, "API_KEY_SCOPE_DENIED", "这把 Key 只有只读权限")

        self.gateway.limiter.reset(ip)
        self.gateway.store.touch(record)
        return record

    # ── 管理接口（只给 MMH 服务端调用）──

    def _authenticate_admin(self) -> None:
        """共享令牌鉴权。

        这条路径不对外反代（Lucky 只转 /gw/v1/*），令牌是第二道锁：
        即使有人从内网直连 7776，没有令牌也拿不到 Key 管理能力。
        """
        expected = str(self.gateway.cfg.get("admin_token") or "")
        if not expected:
            raise GatewayError(503, "ADMIN_DISABLED", "网关未配置 admin_token，管理接口不可用")
        got = (self.headers.get("x-gateway-admin-token") or "").strip()
        if not got or not secrets.compare_digest(got, expected):
            raise GatewayError(401, "ADMIN_UNAUTHORIZED", "管理令牌无效")

    def _admin_route(self, method: str, path: str, query: str) -> tuple[dict, int, dict]:
        self._authenticate_admin()
        store = self.gateway.store

        if method == "GET" and path == "/admin/v1/keys":
            rows = store.list()
            return {"ok": True, "data": {"keys": rows, "count": len(rows)}}, 200, {}

        if method == "POST" and path == "/admin/v1/keys":
            body = _parse_json_body(self._read_body())
            name = str(body.get("name") or "").strip()
            scope = str(body.get("scope") or "write").strip()
            if not name:
                raise GatewayError(400, "NAME_REQUIRED", "请填写 Key 名称")
            if len(name) > 64:
                raise GatewayError(400, "NAME_TOO_LONG", "名称最多 64 个字符")
            if scope not in ("read", "write"):
                raise GatewayError(400, "INVALID_SCOPE", "scope 只能是 read 或 write")
            try:
                raw = store.create(name, scope)
            except ValueError as exc:
                raise GatewayError(400, "KEY_CREATE_FAILED", str(exc))
            return {"ok": True, "data": {"key": raw, "name": name, "scope": scope}}, 201, {}

        if method == "DELETE" and path.startswith("/admin/v1/keys/"):
            name = unquote(path[len("/admin/v1/keys/"):])
            if not name:
                raise GatewayError(400, "NAME_REQUIRED", "缺少 Key 名称")
            purge = "purge=1" in query
            ok = store.delete(name) if purge else store.revoke(name)
            if not ok:
                raise GatewayError(404, "KEY_NOT_FOUND", f"没有这把 Key：{name}")
            return {"ok": True, "data": {"name": name, "purged": purge}}, 200, {}

        raise GatewayError(404, "NOT_FOUND", f"未知管理端点：{method} {path}")

    # ── 路由 ──

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, X-Api-Key, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        self._dispatch("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._dispatch("POST")

    def do_PUT(self) -> None:  # noqa: N802
        self._dispatch("PUT")

    def do_DELETE(self) -> None:  # noqa: N802
        self._dispatch("DELETE")

    def _dispatch(self, method: str) -> None:
        started = time.time()
        path, _, query = self.path.partition("?")
        record: dict = {}
        status = 500
        try:
            payload, status, record = self._route(method, path, query)
            self._json(status, payload)
        except GatewayError as exc:
            self._fail(exc.status, exc.code, exc.message)
            status = exc.status
        except Exception as exc:  # noqa: BLE001 — 兜底，绝不让异常泄漏堆栈给客户端
            self._fail(500, "INTERNAL_ERROR", "网关内部错误")
            status = 500
            print(f"[gw] unhandled {method} {path}: {exc}", file=sys.stderr)
        finally:
            self.gateway.audit({
                "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "ip": self._client_ip(),
                "method": method,
                "path": path,
                "status": status,
                "key": record.get("name"),
                "ms": int((time.time() - started) * 1000),
            })

    # ── M3：记账 CRUD ──

    def _fetch_entry(self, entry_id: str) -> tuple[int, dict, dict]:
        status, payload = self.gateway.upstream.json_call(
            "GET", "/api/v1/transactions/detail", f"id={quote(entry_id, safe='')}"
        )
        return status, payload, (payload.get("data") or {})

    def _create_entry(self, record: dict) -> tuple[dict, int, dict]:
        body = _parse_json_body(self._read_body())

        entry_type = str(body.get("type") or "").strip()
        if entry_type not in WRITE_TYPES:
            raise GatewayError(
                400, "UNSUPPORTED_TYPE",
                f"只支持支出 / 收入 / 转账，收到「{entry_type or '空'}」。代付与投资请到 Web 端记录。",
            )
        amount = _require_amount(body.get("amount"))
        date = _require_date(body.get("date"))

        account_id = str(body.get("accountId") or "").strip()
        if not account_id:
            raise GatewayError(400, "MISSING_ACCOUNT", "请选择账户")
        self.gateway.validate_account(account_id)

        payload: dict = {"type": entry_type, "amount": amount, "date": date, "accountId": account_id}
        note = _clean_note(body.get("note"))
        if note:
            payload["note"] = note

        if entry_type == "transfer":
            to_id = str(body.get("toAccountId") or "").strip()
            if not to_id:
                raise GatewayError(400, "MISSING_TO_ACCOUNT", "转账必须选择转入账户")
            if to_id == account_id:
                raise GatewayError(400, "SAME_ACCOUNT", "转出与转入不能是同一个账户")
            self.gateway.validate_account(to_id, "转入账户")
            payload["toAccountId"] = to_id
        else:
            category_id = str(body.get("categoryId") or "").strip()
            if category_id:
                self.gateway.validate_category(category_id, entry_type)
                payload["categoryId"] = category_id

        status, result = self.gateway.upstream.json_call(
            "POST", "/api/v1/transactions/detail", "",
            json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        )
        if not result.get("ok"):
            return result, status, record

        created = result.get("data") or {}
        return {
            "ok": True,
            "data": {
                "id": created.get("id"),
                "type": entry_type,
                "date": date,
                "amount": amount,
                "accountId": account_id,
                "categoryId": payload.get("categoryId"),
                "toAccountId": payload.get("toAccountId"),
                "note": note,
            },
        }, 201, record

    def _get_entry(self, record: dict, entry_id: str) -> tuple[dict, int, dict]:
        status, payload, entry = self._fetch_entry(entry_id)
        if not payload.get("ok"):
            return payload, status, record
        return {
            "ok": True,
            "data": {
                **{k: entry.get(k) for k in ENTRY_FIELDS if entry.get(k) is not None},
                "tagIds": [t.get("tagId") for t in (entry.get("entryTags") or []) if t and t.get("tagId")],
            },
        }, 200, record

    def _update_entry(self, record: dict, entry_id: str) -> tuple[dict, int, dict]:
        body = _parse_json_body(self._read_body())

        locked = [f for f in LOCKED_ON_EDIT if f in body]
        if locked:
            raise GatewayError(
                400, "FIELD_NOT_EDITABLE",
                "App 里只能改备注、分类和标签；" + "、".join(locked) +
                " 请到 Web 端修改（那里会列出对报销单 / 业务关联的影响）。金额记错请删了重记。",
            )
        if not any(f in body for f in EDITABLE_FIELDS):
            raise GatewayError(400, "NOTHING_TO_UPDATE", "没有需要修改的字段")

        status, payload, entry = self._fetch_entry(entry_id)
        if not payload.get("ok"):
            return payload, status, record

        entry_type = entry.get("type")
        if entry_type not in ("expense", "income"):
            raise GatewayError(
                409, "UNSUPPORTED_TYPE",
                f"这笔是「{entry_type}」，转账 / 代付 / 投资记录不能在 App 里编辑，请到 Web 端改。",
            )

        if "categoryId" in body:
            new_category = str(body.get("categoryId") or "").strip()
            if new_category:
                self.gateway.validate_category(new_category, entry_type)

        upstream_body = build_update_payload(entry_id, entry, body)
        status, result = self.gateway.upstream.json_call(
            "PUT", "/api/v1/transactions/detail", "",
            json.dumps(upstream_body, ensure_ascii=False).encode("utf-8"),
        )
        if not result.get("ok"):
            return result, status, record

        return {
            "ok": True,
            "data": {
                "id": entry_id,
                "type": upstream_body["type"],
                # 回显「改完之后」的整行，App 可以据此确认日期与标签没被动过
                "date": upstream_body["date"],
                "amount": upstream_body["amount"],
                "categoryId": upstream_body["categoryId"],
                "note": upstream_body["note"],
                "tagIds": upstream_body["tagIds"],
                "updated": [f for f in EDITABLE_FIELDS if f in body],
            },
        }, 200, record

    def _delete_entry(self, record: dict, entry_id: str) -> tuple[dict, int, dict]:
        status, payload = self.gateway.upstream.json_call(
            "DELETE", "/api/v1/transactions/detail", f"id={quote(entry_id, safe='')}"
        )
        if not payload.get("ok"):
            return payload, status, record
        return {
            "ok": True,
            "data": {
                "id": entry_id,
                "deletedCount": payload.get("deletedCount", 0),
                "accountIds": payload.get("accountIds") or [],
            },
        }, 200, record

    def _route(self, method: str, path: str, query: str) -> tuple[dict, int, dict]:
        # 管理接口先分流：它用共享令牌鉴权，与手机 Key 体系完全独立。
        if path.startswith("/admin/v1/"):
            return self._admin_route(method, path, query)

        need_write = method in ("POST", "PUT", "DELETE")

        # ping 不需要任何前置知识，但仍要求 Key —— 它用来验证「Key 对不对 + 服务器通不通」，
        # 若允许匿名，App 的连接测试就测不出 Key 是否有效了。
        if method == "GET" and path == "/gw/v1/ping":
            record = self._authenticate(False)
            health = self.gateway.upstream.health()
            return {
                "ok": True,
                "data": {
                    "gateway": GATEWAY_VERSION,
                    "serverTime": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                    "key": {"name": record["name"], "scope": record.get("scope")},
                    "mmh": health,
                    "mmhKeyConfigured": bool(self.gateway.upstream.api_key),
                },
            }, 200, record

        record = self._authenticate(need_write)

        if method == "GET" and path == "/gw/v1/accounts":
            # query 必须透传：MMH 的 accounts 支持 kind / investProductType 过滤
            status, payload = self.gateway.upstream.json_call("GET", "/api/v1/accounts", query)
            if not payload.get("ok"):
                return payload, status, record
            accounts = [project_account(a) for a in payload.get("accounts", [])]
            return {"ok": True, "data": {"accounts": accounts, "count": len(accounts)}}, 200, record

        if method == "GET" and path == "/gw/v1/categories":
            # 只把 App 认得的 type 透传过去，非法值让 MMH 返回空列表也无所谓
            upstream_query = query
            status, payload = self.gateway.upstream.json_call("GET", "/api/v1/category", upstream_query)
            if not payload.get("ok"):
                return payload, status, record
            rows = payload.get("categories", [])
            return {
                "ok": True,
                "data": {
                    "byType": build_category_tree(rows),
                    "count": len(rows),
                },
            }, 200, record

        if method == "GET" and path == "/gw/v1/stats":
            status, payload = self.gateway.upstream.json_call("GET", "/api/v1/statistics", query)
            if not payload.get("ok"):
                return payload, status, record
            data = payload.get("data") or {}
            months = [
                {
                    "month": m.get("month"),
                    "income": m.get("income"),
                    "expense": m.get("expense"),
                    "investPnL": m.get("investPnL"),
                    "net": m.get("netTotal"),
                }
                for m in (data.get("monthData") or [])
            ]
            return {
                "ok": True,
                "data": {
                    "year": data.get("year"),
                    "totalIncome": data.get("totalIncome"),
                    "totalExpense": data.get("totalExpense"),
                    "totalNet": data.get("totalNet"),
                    "months": months,
                },
            }, 200, record

        if method == "GET" and path == "/gw/v1/entries":
            # App 不传 accountId 时默认取「全部现金账户」范围（MMH Web 的「全部」）。
            # 这个魔法值属于 MMH 内部约定，不该漏到客户端。
            upstream_query = query
            if "accountId=" not in upstream_query:
                upstream_query = (upstream_query + "&" if upstream_query else "") + "accountId=__all_cash__"
            status, payload = self.gateway.upstream.json_call(
                "GET", "/api/v1/transactions/detail", upstream_query
            )
            if not payload.get("ok"):
                return payload, status, record
            data = payload.get("data") or {}
            rows = data.get("entries") or []
            return {
                "ok": True,
                "data": {
                    "totalCount": data.get("totalCount", 0),
                    "page": data.get("page", 1),
                    "pageSize": data.get("pageSize", 20),
                    "accountBalance": data.get("accountBalance"),
                    "entries": [
                        {k: r[k] for k in ENTRY_FIELDS if r.get(k) is not None} for r in rows
                    ],
                },
            }, 200, record

        if path == "/gw/v1/entries":
            if method == "POST":
                return self._create_entry(record)
            raise GatewayError(405, "METHOD_NOT_ALLOWED", f"流水集合不支持 {method}")

        if path.startswith("/gw/v1/entries/"):
            entry_id = path[len("/gw/v1/entries/"):].strip("/")
            if not entry_id:
                raise GatewayError(400, "MISSING_ID", "缺少记录 id")
            if method == "GET":
                return self._get_entry(record, entry_id)
            if method == "PUT":
                return self._update_entry(record, entry_id)
            if method == "DELETE":
                return self._delete_entry(record, entry_id)
            raise GatewayError(405, "METHOD_NOT_ALLOWED", f"单笔记录不支持 {method}")

        if path == "/gw/v1/ocr/scan":
            raise GatewayError(501, "NOT_IMPLEMENTED", "拍照识别计划在 M4 实现")

        raise GatewayError(404, "NOT_FOUND", f"未知端点：{method} {path}")


class GatewayServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_server(cfg: dict) -> GatewayServer:
    gw = Gateway(cfg)
    handler = type("BoundHandler", (Handler,), {"gateway": gw})
    return GatewayServer((cfg["listen_host"], int(cfg["listen_port"])), handler)


# ─────────────────────────── CLI ───────────────────────────


def cmd_serve(args) -> int:
    cfg = load_config(args.config)
    if args.port:
        cfg["listen_port"] = int(args.port)

    if not cfg.get("mmh_api_key"):
        print("[gw] 警告：mmh_api_key 为空，只有 /gw/v1/ping 可用。", file=sys.stderr)
    if not os.path.exists(cfg["keys_file"]):
        print(f"[gw] keys.json 不存在，将创建空表：{cfg['keys_file']}", file=sys.stderr)

    server = make_server(cfg)
    host, port = server.server_address[:2]
    print(f"[gw] listening on http://{host}:{port}  version={GATEWAY_VERSION}", flush=True)
    print(f"[gw] mmh_base={cfg['mmh_base']}  keys={cfg['keys_file']}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[gw] bye", flush=True)
    finally:
        server.server_close()
    return 0


def _store_from(args) -> tuple[dict, KeyStore]:
    cfg = load_config(args.config)
    return cfg, KeyStore(cfg["keys_file"])


def cmd_key_add(args) -> int:
    _, store = _store_from(args)
    try:
        raw = store.create(args.name, args.scope)
    except ValueError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    print("请立即复制下面这把 Key，之后无法再次查看：")
    print(f"\n  {raw}\n")
    print(f"名称={args.name}  scope={args.scope}")
    return 0


def cmd_key_list(args) -> int:
    _, store = _store_from(args)
    rows = store.list()
    if not rows:
        print("（还没有客户端 Key）")
        return 0
    print(f"{'名称':<16}{'权限':<8}{'指纹':<12}{'最后使用':<22}{'状态'}")
    for r in rows:
        last = time.strftime("%Y-%m-%d %H:%M", time.localtime(r["lastUsedAt"])) if r.get("lastUsedAt") else "-"
        print(f"{r['name']:<16}{r['scope']:<8}{r['fingerprint']:<12}{last:<22}{'启用' if r['enabled'] else '已吊销'}")
    return 0


def cmd_key_revoke(args) -> int:
    _, store = _store_from(args)
    ok = store.delete(args.name) if args.purge else store.revoke(args.name)
    print(("已删除 " if args.purge else "已吊销 ") + args.name if ok else f"找不到：{args.name}")
    return 0 if ok else 1


def cmd_check(args) -> int:
    cfg = load_config(args.config)
    print(f"config      : {os.path.abspath(args.config)}")
    print(f"listen      : {cfg['listen_host']}:{cfg['listen_port']}")
    print(f"mmh_base    : {cfg['mmh_base']}")
    print(f"mmh_api_key : {'已配置（' + str(len(cfg['mmh_api_key'])) + ' 字符）' if cfg.get('mmh_api_key') else '未配置'}")
    print(f"keys_file   : {cfg['keys_file']}  ({'存在' if os.path.exists(cfg['keys_file']) else '不存在'})")
    for path in (args.config, cfg["keys_file"]):
        if os.path.exists(path):
            mode = oct(os.stat(path).st_mode & 0o777)
            flag = "" if mode == "0o600" else "  ← 建议 chmod 600"
            print(f"perm        : {path} = {mode}{flag}")
    up = Upstream(cfg)
    print(f"mmh health  : {json.dumps(up.health(), ensure_ascii=False)}")
    return 0


def cmd_init(args) -> int:
    if os.path.exists(args.config) and not args.force:
        print(f"已存在，未覆盖：{args.config}（加 --force 强制）", file=sys.stderr)
        return 1
    save_config(args.config, _default_config())
    print(f"已生成 {args.config}（600）。请填写 mmh_api_key 后运行 check。")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="gw.py", description="MMH Memo Gateway (port 7776)")
    parser.add_argument("-c", "--config", default=DEFAULT_CONFIG, help="配置文件路径（默认 config.json）")
    sub = parser.add_subparsers(dest="cmd")

    p_serve = sub.add_parser("serve", help="启动网关")
    p_serve.add_argument("--port", type=int, help="临时覆盖监听端口")
    p_serve.set_defaults(func=cmd_serve)

    p_init = sub.add_parser("init", help="生成默认配置")
    p_init.add_argument("--force", action="store_true")
    p_init.set_defaults(func=cmd_init)

    p_check = sub.add_parser("check", help="自检配置与连通性")
    p_check.set_defaults(func=cmd_check)

    p_key = sub.add_parser("key", help="客户端 Key 管理")
    key_sub = p_key.add_subparsers(dest="key_cmd", required=True)
    p_add = key_sub.add_parser("add", help="签发一把新 Key")
    p_add.add_argument("--name", required=True)
    p_add.add_argument("--scope", choices=("read", "write"), default="write")
    p_add.set_defaults(func=cmd_key_add)
    p_list = key_sub.add_parser("list", help="列出 Key（不含明文）")
    p_list.set_defaults(func=cmd_key_list)
    p_revoke = key_sub.add_parser("revoke", help="吊销 Key")
    p_revoke.add_argument("--name", required=True)
    p_revoke.add_argument("--purge", action="store_true", help="直接删除记录而不是标记吊销")
    p_revoke.set_defaults(func=cmd_key_revoke)

    args = parser.parse_args(argv)
    if not getattr(args, "func", None):
        args = parser.parse_args((argv or []) + ["serve"])
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
