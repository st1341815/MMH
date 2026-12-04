# MMH Memo Gateway — M1~M3

给自建安卓记账 App 用的接入层。跑在 **7776**，是 MMH compose 里的一个容器。

---

## 日常管理：在 MMH 里点几下

MMH → 设置 → **手机网关**：

- 顶部是手机 App 要填的地址
- 下面列出所有客户端 Key：名称 / 权限 / 指纹 / 最后使用 / 状态
- **生成 Key**：填个设备名、选只读或读写 → 明文只显示一次 → 复制进手机
- **吊销**：立即失效；对已吊销的再点一次是彻底删除

请求链路：浏览器 → `POST /api/v1/settings/gateway/keys`（MMH 校验管理员会话）
→ MMH 服务端带 `X-Gateway-Admin-Token` → `http://gateway:7776/admin/v1/*`。

令牌只存在于 MMH 容器的环境变量 `MMH_GATEWAY_ADMIN_TOKEN` 和网关的
`config.json` 里，浏览器拿不到；`/admin/v1/*` 也不在任何反代规则里。

### 命令行兜底

调试或救急时，直接进容器：

```bash
docker exec mmh-gateway python3 /app/gw.py -c /data/config.json key list
docker exec mmh-gateway python3 /app/gw.py -c /data/config.json key add --name pixel8 --scope write
docker exec mmh-gateway python3 /app/gw.py -c /data/config.json key revoke --name pixel8
docker exec mmh-gateway python3 /app/gw.py -c /data/config.json check
```

吊销**秒级生效**：进程按 mtime 热加载 `keys.json`，不用重启。

### 部署形态

compose 里的一个容器，用官方 `python:3.11-alpine` 挂载代码 —— 不建镜像，
因为 gw.py 零依赖，改完 `docker compose restart gateway` 就生效。

| 路径（宿主） | 容器内 | 内容 |
|---|---|---|
| `./gateway/gw.py` | `/app`（只读） | 代码 |
| `./gateway-data/config.json` | `/data/config.json` | 配置：MMH 地址、MMH Access Key、admin_token |
| `./gateway-data/keys.json` | `/data/keys.json` | 客户端 Key 哈希表（不含明文） |
| `./gateway-data/audit.jsonl` | `/data/audit.jsonl` | 请求审计 |

### 端口

| 端口 | 内容 |
|---|---|
| 7776 | `/gw/v1/*` 手机 App 用；`/admin/v1/*` 需令牌，只给 MMH 服务端 |
| 7777 | MMH 本体（上游，容器内用 `app:7777`） |

审计日志只记 Key 名称、路径与状态码，**不记明文、不记账目内容**。

---

## 进度

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M1 | 客户端 Key 签发/校验/吊销/限流、ping / accounts / categories 转发 + 投影 | ✅ |
| M2 | App 三屏：连接页 / 首页本月收支 / 流水列表 | ✅ |
| M3 | 记账 CRUD：新增 / 改备注分类标签 / 删除；App 表单 + 数字键盘 + 三级分类 | ✅ |
| M4 | 拍照识别（`/gw/v1/ocr/scan`） | ⬜ 占位 501 |

零第三方依赖，Python 3.11 标准库即可运行。

## M3 记账写接口（三条约定，先读再动客户端）

### 1. MMH 的 PUT 是整体替换，所以网关做「读-改-写」

MMH `PUT /api/v1/transactions/detail` 的语义是**整行覆盖**：

- 不传 `date` → 日期变成**今天**
- 不传 `note` → 备注**清空**
- 不传 `tagIds` → 标签**清空**

如果 App 只想改备注就直接 `PUT {id, note}`，这一笔的日期和标签会被静默改掉，而且**不报错**。

所以网关的 `PUT /gw/v1/entries/{id}` 先 `GET` 拿整行现值，把要改的字段叠上去，再发出完整 body。客户端永远不需要知道这件事。

### 2. 金额 / 日期 / 类型 / 账户在 App 里改不了（这是故意的）

App 端的编辑只开放 **备注、分类、标签**。传 `amount` / `date` / `type` / `accountId` 会被网关 **400 拒绝**，不是忽略。

原因：MMH 里改这几个字段会静默断开报销单、业务关联和基金份额。Web 端做这件事时会列出影响让用户确认，App 没这个界面，就不该给这个能力。**改错金额 = 删了重记。**

### 3. 输入校验放在网关，因为 MMH 的容错是「静默降级」

| MMH 的行为 | 网关的处理 |
|---|---|
| 非法日期 → 静默当今天 | `400 INVALID_DATE` |
| 分类 id 不存在 / 类型不匹配 → 静默记为「未分类」 | `400 CATEGORY_NOT_FOUND` / `CATEGORY_TYPE_MISMATCH` |
| 金额为 0 → `INVALID_AMOUNT` | 同码，但 `"32"` 这类字符串也在这里挡掉 |

**静默降级比报错可怕**：用户以为记了「咖啡 -32」，实际存成「未分类 -32 今天」，等发现时已经记了几十笔。

## 文件

```
gw.py                主程序（serve + key 子命令）
config.json          运行配置（600，含 MMH Key）
keys.json            客户端 Key 哈希表（600，不含明文）
mock_mmh.py          假上游，仅自测用；刻意复刻上面的「整体替换」语义
selftest.sh          91 项断言（鉴权 / 权限 / 限流 / 投影 / 写路由 / 边界）
mmh-gateway.service  systemd unit
set-mmh-key.sh       写入 MMH Key 并重启服务
```

## 一、本地先跑起来（不填 MMH Key 也能测一半）

```bash
cd /vol1/@appshare/octop-native/data/.octop/agents/ZJRYZS/generated/mmh-memo/gateway
python3 gw.py -c config.json check          # 自检：配置 + MMH 探活
bash selftest.sh                            # 91 项断言，全绿才算通过
```

`check` 会打印 `mmh_api_key` 是否已配置、两个文件的权限、MMH 的 health 与版本。

## 二、填 MMH Access Key（必须做，否则所有读数都是 502）

网关自己没法凭空造一把 —— MMH 的 `AccessKey` 表现在是空的（已核实）。

1. 打开 MMH → **设置 → MCP 接入说明** → 顶部 Access Key 列表 → **新建**
   - 名称：`memo-gateway`
   - 权限：**读写（查询 + 记账）** —— App 要记账，只读不够
2. 弹窗里复制完整 Key（关掉就看不到了），二选一填进去：

```bash
./set-mmh-key.sh 'mmh_xxxxxxxxxxxxxxxx'   # 推荐：写配置 + chmod 600 + 重启服务
```

或者手动改 `config.json` 的 `"mmh_api_key"` 后 `sudo systemctl restart mmh-gateway`。

3. 验一下真的通了：

```bash
curl -s -H "Authorization: Bearer <你签发的 mmhg_ Key>" http://127.0.0.1:7776/gw/v1/ping
# 期望 "mmhKeyConfigured": true 且 mmh.reachable = true
```

> 这把 MMH Key 只存在服务端 `config.json`（600），**永远不下发给手机**。
> 手机拿的是网关签发的 `mmhg_` Key。

## 三、部署到 7776（宿主 systemd）

```bash
sudo cp mmh-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now mmh-gateway
sudo systemctl status mmh-gateway --no-pager
curl -s http://127.0.0.1:7776/gw/v1/ping   # 无 Key 应返回 401，说明服务活着
```

运行身份与 `mmh-ocr.service` 一致（`octop-native:AppUsers`），所以：
- 访问 `127.0.0.1:7777`（MMH）和 `127.0.0.1:8009`（OCR）都通，不用 host-gateway
- 不需要动 `/vol1/1000/Docker/` 的权限

**如果以后改成 Docker 部署**，必须加 `extra_hosts: ["host.docker.internal:host-gateway"]`，并把 `mmh_base` 改成 `http://host.docker.internal:7777` —— 容器直连宿主网卡 IP 是不通的，这个坑 MMH 那边已经踩过一次。

## 四、给 App 签发 Key

```bash
python3 gw.py -c config.json key add --name pixel8 --scope write
# 打印一次：mmhg_xxxxxxxxxxxx  ← 只此一次，存进手机的 EncryptedSharedPreferences
python3 gw.py -c config.json key list       # 只看得到指纹，看不到明文
python3 gw.py -c config.json key revoke --name pixel8
```

- `read` Key：只能 GET，给只想看账的场景
- `write` Key：可记账 / 改备注 / 删记录
- 吊销**秒级生效**：服务进程按 mtime 热加载 `keys.json`，不用重启

## 五、接口速查

```bash
K="Authorization: Bearer $GW_KEY"
B=http://127.0.0.1:7776/gw/v1

# ── 读 ──
curl -s -H "$K" "$B/ping"
curl -s -H "$K" "$B/accounts"                 # 11 字段（MMH 原样返回 40+）
curl -s -H "$K" "$B/categories"               # byType 固定 5 个键，三级树
curl -s -H "$K" "$B/stats?year=2026"
curl -s -H "$K" "$B/entries?page=1&pageSize=20"
curl -s -H "$K" "$B/entries/e_xxxx"           # 单笔

# ── 新增（amount 一律传正数，符号由 MMH 按 type 定）──
curl -s -H "$K" -H 'Content-Type: application/json' -d '{
  "type":"expense","amount":32.5,"date":"2026-12-04",
  "accountId":"acc_xxx","categoryId":"cat_xxx","note":"瑞幸"
}' "$B/entries"
# 转账：把 categoryId 换成 toAccountId，且不能与 accountId 相同

# ── 改（只有 note / categoryId / tagIds；空串 = 清空，不传 = 不改）──
curl -s -X PUT -H "$K" -H 'Content-Type: application/json' \
  -d '{"note":"瑞幸（奶咖）"}' "$B/entries/e_xxxx"

# ── 删 ──
curl -s -X DELETE -H "$K" "$B/entries/e_xxxx"
```

## 六、错误码（App 端照这张表出文案）

| HTTP | code | 含义 | 该谁处理 |
|---|---|---|---|
| 401 | `UNAUTHORIZED` | 没带 Key | 用户去设置页填 |
| 401 | `INVALID_API_KEY` | Key 不对（不区分「不存在」与「格式错」，防枚举） | 用户重填 |
| 403 | `API_KEY_SCOPE_DENIED` | read Key 做了写操作 | 换 write Key |
| 429 | `TOO_MANY_FAILURES` | 连续失败过多，冷却中 | 等冷却 |
| 502 | `CONFIG_MISSING_MMH_KEY` | 网关没填 MMH Key | 运维改 config |
| 502 | `UPSTREAM_AUTH_FAILED` | 网关的 MMH Key 失效 | 运维换 Key（**不是用户的问题**） |
| 502 | `UPSTREAM_UNREACHABLE` | 连不上 MMH | 查 MMH 容器 |
| 400 | `UNSUPPORTED_TYPE` | 记了代付/投资，或编辑了转账/投资记录 | 去 Web 端做 |
| 400 | `INVALID_AMOUNT` | 金额 ≤ 0 或不是数字 | 客户端校验 |
| 400 | `INVALID_DATE` | 日期不是合法的 `YYYY-MM-DD` | 客户端校验 |
| 400 | `CATEGORY_NOT_FOUND` | 分类 id 不存在（多半是在 Web 端删了） | 重选分类 |
| 400 | `CATEGORY_TYPE_MISMATCH` | 支出分类记收入 | 重选分类 |
| 400 | `ACCOUNT_NOT_FOUND` | 账户不存在或已被删（MMH 自己会抛 500，网关先拦） | 重选账户 |
| 400 | `ACCOUNT_NOT_WRITABLE` | 选了汇总视图账户 | 换具体账户 |
| 400 | `FIELD_NOT_EDITABLE` | 试图改金额/日期/类型/账户 | 删了重记 |
| 409 | `UNSUPPORTED_TYPE` | 编辑转账/代付/投资记录 | 去 Web 端做 |
| 404 | `ENTRY_NOT_FOUND` | 记录不存在或已删 | 刷新列表 |
| 501 | `NOT_IMPLEMENTED` | OCR 还没做（M4） | 忽略 |

## 七、安全底线

1. `config.json` / `keys.json` 保持 `600`；`check` 会打印当前权限
2. 只在内网 `http`，一旦映射公网必须走 HTTPS（`1.2ii.cn:8443` 现成链路）
3. 审计日志 `audit.jsonl` 只记 Key 名称、路径与状态码，**不记明文、不记账目内容**
4. 限流按来源 IP，默认连续失败 10 次冷却 60 秒
