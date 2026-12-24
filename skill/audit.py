#!/usr/bin/env python3
"""追蹤紀錄自動稽核（定案）。

檢查六檔追蹤正典紀錄（goals/*/hidden_files/）：
  1. 心跳新鮮度（批次心跳優先：逐檔結果齊全、slot 對統一排程節奏、
     且逐檔 state.md 心跳不落後批次 slot；無批次心跳時 fallback
     舊逐檔 state.md 心跳並 warn，見下「批次心跳格式」）
  2. complete/partial 標示條件（標 complete 但有已知限制未登記/複審逾期、
     或擷取衝突未解且未依 skill v16 分級標示者標異常）
  3. check-log 檔案上限 35KB（超過提示封存，skill v16）
  4. 送達台帳對帳（待送達逾一個錨點週期未確認者警示）
  5. 覆蓋標示一致性（同擷取路徑衝突多檔標示不一致，skill v16 系統性衝突）

批次心跳格式（市場任務結束時寫入，覆寫上一窗；每市場一檔）：
  路徑：~/workspace/goals/market-dispatch/hidden_files/batch-heartbeat-tw.json
        ~/workspace/goals/market-dispatch/hidden_files/batch-heartbeat-us.json
  內容（JSON object，時間皆 Asia/Taipei）：
    {
      "schema_version": 1,
      "market": "TW",                          // "TW" | "US"，須與檔名一致
      "slot": "2026-12-24 07:35",              // 本窗排定時刻（非完成時刻）
      "started_at": "2026-12-24T07:35:10+08:00",
      "finished_at": "2026-12-24T07:52:03+08:00",
      "skill_version": "v16",                  // 選填，本窗使用版本
      "results": [                             // 該市場追蹤檔逐檔一筆，不得漏檔
        {"code": "2317", "status": "complete",
         "heartbeat_path": "~/workspace/goals/goal/hidden_files/state.md",
         "heartbeat_at": "2026-12-24 07:35",   // 選填，該檔心跳排定時刻
         "detail": "一句結果摘要"}              // 選填
      ]
    }
  status 列舉：complete | partial | failed | skipped
    （failed/skipped 視為該檔本窗未完成查核，稽核標 anomaly；
      partial 依既有覆蓋標示檢查判讀；status 須與該檔 state.md
      心跳覆蓋標示一致，不一致 warn。）
  寫入方式：市場任務結束時以本檔 --write-batch 原子寫入（tmp+rename），
    或自行依上格式寫 JSON；部分檔失敗也必須寫檔並以 failed/skipped
    登記，不得因單檔失敗整批不寫（漏檔與漏批皆 anomaly）。
  向後相容：批次檔不存在/不可解析/market 或 slot 不合格式時，
    fallback 舊逐檔 state.md 心跳判新鮮度並 warn（不因遷移期無批次檔
    誤報 anomaly）；遷移完成後可用 --strict-batch 把缺批改標 anomaly。

用法：
  python3 audit.py              # 人讀摘要；有異常 exit 2，正常 exit 0
  python3 audit.py --json       # 結構化 JSON 報告
  python3 audit.py --now "2026-12-24 08:00"   # 指定稽核時刻（測試用，Asia/Taipei）
  python3 audit.py --grace-min 25             # 排定時刻後寬限分鐘（預設 25）
  python3 audit.py --batch-dir DIR            # 批次心跳目錄（預設見上；測試用）
  python3 audit.py --strict-batch             # 缺/壞批次心跳改標 anomaly（預設 warn+fallback）
  python3 audit.py --write-batch TW --slot "2026-12-24 07:35" \\
      --started-at "2026-12-24 07:35:10" --skill-version v16 \\
      --result "2317=partial:~/workspace/goals/goal/hidden_files/state.md" \\
      --result "6209=complete" --result "3481=failed"
      # 市場任務結束寫批次心跳；--result 路徑省略時用該檔正典 state.md

排程節奏假設（統一模式；使用者自訂 config rows 時須同步改 SLOTS）：
  台股型：每日 07:35 錨點 + 週一至五 14:00/17:00/21:00
  美股型：每日 07:35 錨點 + 週一至五 22:00、週二至六 01:00/05:30
假日以週一至五近似（與追蹤排程同口徑）。

判讀原則：只讀檔案、不改任何紀錄；啟發式解析自由文字 state.md，
異常為「待人工確認」訊號，不自動更正標示。
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

TZ = ZoneInfo("Asia/Taipei")
HOME = os.path.expanduser("~")

# code, 名稱, 市場, 正典紀錄目錄（相對 ~）
STOCKS = [
    # 依自己的追蹤清單填入：(代號, 名稱, 市場 TW/US, 紀錄目錄相對路徑)
    # 例：("2330", "台積電", "TW", "workspace/goals/2330/hidden_files"),
]

# (時, 分, 適用星期 Mon=0..Sun=6)；錨點每日
SLOTS = {
    "TW": [(7, 35, range(7)), (14, 0, range(5)), (17, 0, range(5)), (21, 0, range(5))],
    "US": [(7, 35, range(7)), (22, 0, range(5)), (1, 0, range(1, 6)), (5, 30, range(1, 6))],
}
ANCHOR = (7, 35)
# 批次心跳：市場任務結束寫入（格式見檔首 docstring）
BATCH_DIR_DEFAULT = "workspace/goals/market-dispatch/hidden_files"
BATCH_STATUSES = ("complete", "partial", "failed", "skipped")
CHECK_LOG_LIMIT = 35 * 1024
CHECK_LOG_WARN_RATIO = 0.8

DT_RE = re.compile(r"(20\d{2})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})")
DATE_RE = re.compile(r"(20\d{2})-(\d{2})-(\d{2})")


def parse_dt(m):
    return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)),
                    int(m.group(4)), int(m.group(5)), tzinfo=TZ)


def read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None


def parse_time_value(value):
    """解析批次心跳時間欄位；接受 'YYYY-MM-DD HH:MM[:SS]'、ISO8601（含 +08:00/Z）。
    無時區者視為 Asia/Taipei。無法解析回 None。"""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return dt.astimezone(TZ) if dt.tzinfo else dt.replace(tzinfo=TZ)
    except ValueError:
        pass
    m = re.search(r"(20\d{2})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?", text)
    if not m:
        return None
    try:
        return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)),
                        int(m.group(4)), int(m.group(5)), int(m.group(6) or 0), tzinfo=TZ)
    except ValueError:
        return None


def display_path(path):
    """絕對路徑轉 ~/… 顯示（HOME 外原樣）。"""
    ap = os.path.abspath(os.path.expanduser(path))
    return "~/" + os.path.relpath(ap, HOME) if ap.startswith(HOME + os.sep) else ap


def load_batch(market, batch_dir, now, grace_min, strict=False):
    """讀一市場批次心跳。回傳 dict：present/valid/path/slot/started_at/finished_at/
    results（code→entry）/findings。缺檔或格式不合 → valid=False，呼叫端 fallback
    舊逐檔心跳；findings 為 warn（strict 時 anomaly）。"""
    path = os.path.join(batch_dir, f"batch-heartbeat-{market.lower()}.json")
    batch = {"market": market, "path": display_path(path), "present": os.path.exists(path),
             "valid": False, "slot": None, "started_at": None, "finished_at": None,
             "skill_version": None, "results": {}, "findings": []}
    findings = batch["findings"]
    fallback_level = "anomaly" if strict else "warn"

    def add(level, detail):
        findings.append({"check": "batch_heartbeat", "level": level, "detail": detail})

    raw = read(path)
    if raw is None:
        add(fallback_level,
            f"無批次心跳 {batch['path']}，fallback 舊逐檔 state.md 心跳判新鮮度"
            "（市場任務結束應寫批次心跳，格式見 audit.py 檔首）")
        return batch
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as e:
        add(fallback_level, f"批次心跳 {batch['path']} JSON 不可解析（{e}），fallback 舊逐檔心跳")
        return batch
    if not isinstance(data, dict):
        add(fallback_level, f"批次心跳 {batch['path']} 頂層非 JSON object，fallback 舊逐檔心跳")
        return batch
    if str(data.get("market", "")).upper() != market:
        add(fallback_level,
            f"批次心跳 {batch['path']} market={data.get('market')!r} 與檔名市場 {market} 不一致，"
            "fallback 舊逐檔心跳")
        return batch
    slot = parse_time_value(data.get("slot") or data.get("scheduled_at"))
    if slot is None:
        add(fallback_level,
            f"批次心跳 {batch['path']} slot 缺失或不可解析（{data.get('slot')!r}），fallback 舊逐檔心跳")
        return batch
    results_raw = data.get("results")
    if isinstance(results_raw, dict):  # 相容 {code: entry} 寫法
        results_raw = [dict(v, code=k) if isinstance(v, dict) else {"code": k, "status": v}
                       for k, v in results_raw.items()]
    if not isinstance(results_raw, list):
        add(fallback_level, f"批次心跳 {batch['path']} results 缺失或非陣列，fallback 舊逐檔心跳")
        return batch

    batch["valid"] = True
    batch["slot"] = slot
    batch["skill_version"] = data.get("skill_version")
    for field, aliases in (("started_at", ("started_at", "start_at", "started", "start")),
                           ("finished_at", ("finished_at", "end_at", "finished", "end"))):
        value = next((data[a] for a in aliases if data.get(a)), None)
        batch[field] = parse_time_value(value)
        if value is None:
            add("warn", f"批次心跳 {market} 缺 {field}（格式要求含開始/結束時間）")
        elif batch[field] is None:
            add("warn", f"批次心跳 {market} {field} 不可解析（{value!r}）")
    if batch["started_at"] and batch["finished_at"] and batch["finished_at"] < batch["started_at"]:
        add("warn", f"批次心跳 {market} finished_at 早於 started_at，時間欄位疑似誤填")
    if slot > now + timedelta(minutes=5):
        add("warn", f"批次心跳 {market} slot {slot:%Y-%m-%d %H:%M} 在稽核時刻之後，疑似時鐘或 slot 誤填")

    expected = {c for c, _n, m, _d in STOCKS if m == market}
    for entry in results_raw:
        if not isinstance(entry, dict) or not entry.get("code"):
            add("warn", f"批次心跳 {market} results 有一筆缺 code，已忽略：{str(entry)[:120]}")
            continue
        code = str(entry["code"])
        if code in batch["results"]:
            add("warn", f"批次心跳 {market} results 中 {code} 重複出現，以最後一筆為準")
        batch["results"][code] = entry
    extra = sorted(set(batch["results"]) - expected)
    if extra:
        add("warn", f"批次心跳 {market} 含非追蹤清單代號 {', '.join(extra)}"
                    "（已移除追蹤未同步，或 STOCKS 清單待更新）")

    # 批次 slot 新鮮度（市場層級一筆，不逐檔重複計）
    slots = due_slots(market, now, grace_min)
    latest_due = slots[-1] if slots else None
    batch["latest_due_slot"] = latest_due
    if latest_due and slot < latest_due - timedelta(minutes=5):
        add("anomaly",
            f"批次心跳 {market} slot {slot:%Y-%m-%d %H:%M} 落後最近應完成查核 "
            f"{latest_due:%Y-%m-%d %H:%M}（寬限 {grace_min} 分），"
            "疑似市場任務漏跑或結束未寫批次心跳")
    return batch


def due_slots(market, now, grace_min, days_back=4):
    """已到期（排定時刻 + 寬限 <= now）的排定查核時刻，舊到新。"""
    out = []
    for d in range(days_back, -1, -1):
        day = (now - timedelta(days=d)).date()
        for h, mi, dows in SLOTS[market]:
            if day.weekday() in dows:
                slot = datetime(day.year, day.month, day.day, h, mi, tzinfo=TZ)
                if slot + timedelta(minutes=grace_min) <= now:
                    out.append(slot)
    return sorted(out)


def last_anchor(now, grace_min):
    """最近一個已到期（含寬限）的每日 07:35 錨點。"""
    for d in range(3):
        day = (now - timedelta(days=d)).date()
        slot = datetime(day.year, day.month, day.day, *ANCHOR, tzinfo=TZ)
        if slot + timedelta(minutes=grace_min) <= now:
            return slot
    return None


def heartbeat_info(state):
    """回傳 (心跳排定時刻, 心跳行文字, 覆蓋標示 complete/partial/failed/None)。"""
    line = None
    for raw in state.splitlines():
        if "心跳" in raw and DT_RE.search(raw) and "滾動" not in raw and "歷史" not in raw:
            line = raw.strip()
            break
    hb_time = None
    if line:
        hb_time = parse_dt(DT_RE.search(line))
    # 滾動表最新列作交叉核對：取全檔最大排定時刻（排除未來驗證點行）
    table_times = []
    for raw in state.splitlines():
        if raw.strip().startswith("|") and DT_RE.search(raw):
            table_times.append(parse_dt(DT_RE.search(raw)))
    coverage = None
    if line:
        m = re.search(r"\b(complete|partial|failed)\b", line)
        if m:
            coverage = m.group(1)
    return hb_time, line, coverage, (max(table_times) if table_times else None)


def last_checklog_chunk(checklog):
    """check-log 最後一條紀錄（以 ## 標題或日期開頭列切分，取最後一段）。"""
    if not checklog:
        return ""
    parts = re.split(r"\n(?=#{1,3} |[-*] 20\d{2}-\d{2}-\d{2} )", checklog)
    return parts[-1] if parts else checklog


CONFLICT_RE = re.compile(r"擷取衝突|欄位停用|衝突欄位|主旨.{0,6}不一致|分布.{0,6}不一致")
RESOLVED_RE = re.compile(r"已結案|結案（|解除停用|衝突已解|已複核|結案該次|衝突結案")
# v16 修補：欄位停用/路徑降級一律 (a) 類 partial（欄位不可用＝覆蓋不完整）
SEVERE_CONFLICT_RE = re.compile(r"(分布|類別|金額|筆數).{0,12}(衝突|不一致)|(衝突|不一致).{0,12}(分布|類別|金額|筆數)")


def unresolved_conflict(text):
    """文字中是否有未解擷取衝突；回傳 (有無, 是否嚴重類, 證據行)。"""
    hits, severe = [], False
    for raw in re.split(r"[。\n]", text):
        if CONFLICT_RE.search(raw) and not RESOLVED_RE.search(raw):
            if re.search(r"待.{0,8}複核|停用|未解|不一致|衝突", raw):
                hits.append(raw.strip())
                if SEVERE_CONFLICT_RE.search(raw):
                    severe = True
    return bool(hits), severe, hits[:3]


def pending_delivery(state, hb_line):
    """回傳 (待送達件數 or None, [(判讀時刻, 證據行), ...])。"""
    count = None
    if hb_line:
        m = (re.search(r"(\d+)\s*件待送達", hb_line)
             or re.search(r"待送達[:：]?\s*(\d+)\s*件?", hb_line))
        if m:
            count = int(m.group(1))
    items = []
    for raw in state.splitlines():
        if "待送達" in raw and "心跳" not in raw and not re.search(r"待送達\s*0|0\s*件|無待送達|待送達清單：0|待彙整清單：（空）|待二級彙整：無|二級無待送達|無二級待彙整", raw):
            # 判讀時刻：優先「判讀 YYYY-MM-DD HH:MM」，其次行內日期
            m = (re.search(r"判讀\s*(20\d{2}-\d{2}-\d{2}[ T]\d{2}:\d{2})", raw)
                 or re.search(r"(20\d{2}-\d{2}-\d{2})\s*錨點判讀", raw)
                 or re.search(r"判讀\s*(20\d{2}-\d{2}-\d{2})", raw)
                 or re.search(r"(20\d{2}-\d{2}-\d{2}[ T]\d{2}:\d{2})", raw))
            if m and DT_RE.search(m.group(1)):
                when = parse_dt(DT_RE.search(m.group(1)))
            elif m:
                dm = DATE_RE.search(m.group(1))
                hh, mm = (7, 35) if "錨點" in raw else (12, 0)
                when = datetime(int(dm.group(1)), int(dm.group(2)), int(dm.group(3)), hh, mm, tzinfo=TZ)
            else:
                dm = DATE_RE.search(raw)
                when = None
                if dm:  # 只有日期：錨點判讀以 07:35 計，否則以當日 12:00 近似
                    hh, mm = (7, 35) if "錨點" in raw else (12, 0)
                    when = datetime(int(dm.group(1)), int(dm.group(2)), int(dm.group(3)), hh, mm, tzinfo=TZ)
            items.append((when, raw.strip()[:200]))
    if count is None and items:
        count = len(items)
    return count, items


def audit_stock(code, name, market, rel_dir, now, grace_min, batch=None):
    base = os.path.join(HOME, rel_dir)
    findings = []  # {check, level: anomaly|warn|info, detail}

    def add(check, level, detail):
        findings.append({"check": check, "level": level, "detail": detail})

    state = read(os.path.join(base, "state.md"))
    checklog_path = os.path.join(base, "check-log.md")
    checklog = read(checklog_path)
    info = {"code": code, "name": name, "market": market, "dir": "~/" + rel_dir,
            "heartbeat_source": "batch" if (batch and batch["valid"]) else "state_fallback",
            "batch_slot": batch["slot"].strftime("%Y-%m-%d %H:%M") if (batch and batch["valid"]) else None,
            "batch_status": None}

    if state is None:
        add("files", "anomaly", "state.md 缺失（正典目錄不存在或無檔）")
        info["findings"] = findings
        return info
    for fn in ("narrative.md", "check-log.md", "model.md", "events.md"):
        if not os.path.exists(os.path.join(base, fn)):
            add("files", "anomaly", f"五檔缺 {fn}")

    hb_time, hb_line, coverage, table_max = heartbeat_info(state)
    info["heartbeat"] = hb_time.strftime("%Y-%m-%d %H:%M") if hb_time else None
    info["coverage"] = coverage
    info["heartbeat_line"] = (hb_line or "")[:300]

    # 1. 心跳新鮮度：批次心跳優先；無有效批次心跳 fallback 舊逐檔心跳
    #    （fallback 的 warn 在批次層級 findings，不逐檔重複）
    slots = due_slots(market, now, grace_min)
    latest_due = slots[-1] if slots else None
    info["latest_due_slot"] = latest_due.strftime("%Y-%m-%d %H:%M") if latest_due else None
    if batch and batch["valid"]:
        slot = batch["slot"]
        info["heartbeat_source"] = "batch"
        info["batch_slot"] = slot.strftime("%Y-%m-%d %H:%M")
        entry = batch["results"].get(code)
        if entry is None:
            info["batch_status"] = None
            add("batch_heartbeat", "anomaly",
                f"漏檔：批次心跳 {market} slot {info['batch_slot']} 的 results 未含 {code}，"
                "該檔本窗是否查核無批次證據")
        else:
            status = str(entry.get("status") or entry.get("coverage") or "").lower()
            info["batch_status"] = status or None
            if status not in BATCH_STATUSES:
                add("batch_heartbeat", "anomaly",
                    f"批次心跳 {market} 中 {code} status={entry.get('status')!r} 不合列舉"
                    f"（{'/'.join(BATCH_STATUSES)}）")
            elif status in ("failed", "skipped"):
                detail = str(entry.get("detail") or "")[:120]
                add("batch_heartbeat", "anomaly",
                    f"批次心跳 {market} slot {info['batch_slot']} 中 {code} 為 {status}，"
                    f"本窗未完成查核{('：' + detail) if detail else ''}")
            hb_path = entry.get("heartbeat_path") or entry.get("heartbeat") or entry.get("state_path")
            info["batch_heartbeat_path"] = hb_path
            if not hb_path:
                add("batch_heartbeat", "warn",
                    f"批次心跳 {market} 中 {code} 缺 heartbeat_path，無法交叉核對逐檔心跳檔")
            else:
                resolved = os.path.abspath(os.path.expanduser(str(hb_path)))
                if not os.path.exists(resolved):
                    add("batch_heartbeat", "anomaly",
                        f"批次心跳 {market} 中 {code} heartbeat_path 不存在：{hb_path}")
                elif resolved != os.path.abspath(os.path.join(base, "state.md")):
                    add("batch_heartbeat", "warn",
                        f"批次心跳 {market} 中 {code} heartbeat_path {hb_path} "
                        f"與正典 state.md（~/{rel_dir}/state.md）不一致")
            entry_hb = parse_time_value(entry.get("heartbeat_at")) if entry.get("heartbeat_at") else None
            if entry.get("heartbeat_at") and entry_hb is None:
                add("batch_heartbeat", "warn",
                    f"批次心跳 {market} 中 {code} heartbeat_at 不可解析（{entry.get('heartbeat_at')!r}）")
            elif entry_hb and entry_hb < slot - timedelta(minutes=5):
                add("batch_heartbeat", "anomaly",
                    f"批次心跳 {market} 中 {code} heartbeat_at {entry_hb:%Y-%m-%d %H:%M} "
                    f"落後批次 slot {info['batch_slot']}")
            if coverage and status in ("complete", "partial", "failed") and status != coverage:
                add("batch_heartbeat", "warn",
                    f"批次心跳 {market} 中 {code} status={status} 與 state.md 心跳覆蓋 "
                    f"{coverage} 不一致，以 state.md 為準待人工確認")
        # 逐檔心跳仍須跟上批次 slot（批次宣稱完成但 state 未更新＝漏寫）
        if hb_time is None:
            add("heartbeat", "anomaly", "state.md 無可解析心跳時間（批次心跳存在但逐檔心跳缺失）")
        elif hb_time < slot - timedelta(minutes=5):
            add("heartbeat", "anomaly",
                f"逐檔心跳 {info['heartbeat']} 落後批次 slot {info['batch_slot']}，"
                "疑似該檔本窗未更新 state.md 或批次誤報完成")
    else:
        info["heartbeat_source"] = "state_fallback"
        info["batch_slot"] = None
        info["batch_status"] = None
        if hb_time is None:
            add("heartbeat", "anomaly", "state.md 無可解析心跳時間")
        elif latest_due and hb_time < latest_due - timedelta(minutes=5):
            missed = [s for s in slots if s > hb_time + timedelta(minutes=5)]
            add("heartbeat", "anomaly",
                f"心跳 {info['heartbeat']} 落後排程節奏：最近應完成查核 {info['latest_due_slot']}"
                f"（寬限 {grace_min} 分），疑似漏跑 {len(missed)} 個查核窗")
    if hb_time and table_max and abs((hb_time - table_max).total_seconds()) > 6 * 3600:
        add("heartbeat", "warn",
            f"心跳行時刻 {info['heartbeat']} 與滾動表最新列 {table_max:%Y-%m-%d %H:%M} 差逾 6 小時，疑似一處未更新")

    # 2. complete/partial 標示條件
    chunk = last_checklog_chunk(checklog or "")
    state_conflict_lines = "\n".join(
        l for l in state.splitlines()
        if "衝突" in l and not l.strip().startswith("|") and "心跳滾動" not in l)
    conflict_text = (hb_line or "") + "\n" + state_conflict_lines + "\n" + chunk
    has_conflict, severe, evidence = unresolved_conflict(conflict_text)
    info["unresolved_conflict"] = has_conflict
    info["severe_conflict"] = severe
    if coverage is None:
        add("coverage_label", "anomaly", "心跳行無 complete/partial/failed 覆蓋標示")
    elif coverage == "complete" and has_conflict:
        add("coverage_label", "anomaly",
            "標 complete 但有擷取衝突/欄位停用未解，依 skill v16 修補屬 (a) 類應標 partial；證據：" + evidence[0][:160])
    elif coverage == "partial":
        if not re.search(r"partial\s*[（(：:]", hb_line or "") and "見 check-log" not in (hb_line or ""):
            add("coverage_label", "warn", "標 partial 但心跳未列缺口類別")
        else:
            add("coverage_label", "info", "partial 且已列缺口（待下一個錨點補齊）")

    # 已知限制登記與複審
    limit_lines = [l.strip() for l in state.splitlines()
                   if "已知限制" in l and "心跳" not in l and not l.strip().startswith("|")]
    if limit_lines:
        review_dates = []
        for l in limit_lines:
            for m in re.finditer(r"複審\s*(20\d{2}-\d{2}-\d{2})", l):
                review_dates.append(m.group(1))
        if not review_dates:
            add("known_limit", "warn", "state.md 有已知限制但未登記複審日期")
        else:
            overdue = [d for d in review_dates if d < now.strftime("%Y-%m-%d")]
            if overdue:
                add("known_limit", "anomaly", f"已知限制複審逾期未處理：{', '.join(sorted(set(overdue)))}")
        if coverage == "complete" and hb_line and "已知限制" not in hb_line and "盲區" not in hb_line:
            add("known_limit", "warn", "有已知限制登記但心跳裸寫 complete，未註「已知限制另列」或「盲區：<類型>」")

    # 3. check-log 上限
    size = os.path.getsize(checklog_path) if os.path.exists(checklog_path) else 0
    info["check_log_bytes"] = size
    if size > CHECK_LOG_LIMIT:
        add("check_log_size", "anomaly",
            f"check-log.md {size/1024:.1f}KB 超過 35KB 上限，應封存（check-log-YYYY-MM.md，同月已有封存加日期後綴）並開新檔")
    elif size > CHECK_LOG_LIMIT * CHECK_LOG_WARN_RATIO:
        add("check_log_size", "info", f"check-log.md {size/1024:.1f}KB，已達 35KB 上限 {size/CHECK_LOG_LIMIT:.0%}，接近封存點")

    # 4. 送達台帳對帳
    count, items = pending_delivery(state, hb_line)
    info["pending_delivery"] = count
    anchor = last_anchor(now, grace_min)
    if count:
        dated = [(w, l) for w, l in items if w]
        if not dated:
            add("delivery", "warn", f"待送達 {count} 件但台帳無可解析判讀時間，無法對帳逾時")
        for when, line in dated:
            # 逾一個錨點週期：判讀早於最近已到期錨點、且該錨點心跳已完成仍待送達；
            # 或判讀逾 24 小時（skill 待送達逾 24 小時須明列）
            anchor_ran = hb_time and anchor and hb_time >= anchor - timedelta(minutes=5)
            if now - when > timedelta(hours=24):
                add("delivery", "anomaly",
                    f"待送達逾 24 小時未確認（判讀 {when:%Y-%m-%d %H:%M}）：{line[:140]}")
            elif anchor and when < anchor and anchor_ran:
                add("delivery", "anomaly",
                    f"待送達逾一個錨點週期：判讀 {when:%Y-%m-%d %H:%M}，錨點 {anchor:%Y-%m-%d %H:%M} 已完成仍未確認送達：{line[:140]}")
            else:
                add("delivery", "info",
                    f"待送達 {count} 件（判讀 {when:%Y-%m-%d %H:%M}），未逾一個錨點週期")
                break
    info["findings"] = findings
    info["_hb_line"] = hb_line or ""
    return info


PATH_KEYWORDS = {
    "MOPS清單頁": r"MOPS|公開資訊觀測站",
    "EDGAR": r"EDGAR",
    "新聞稿/部落格頁": r"新聞稿頁|部落格|blog",
    "PSIRT/安全公告": r"PSIRT|安全公告",
}


def consistency(stocks):
    """5. 同擷取路徑衝突多檔標示一致性（v16 系統性衝突）。"""
    findings = []
    for path_name, pat in PATH_KEYWORDS.items():
        affected = [s for s in stocks
                    if s.get("unresolved_conflict") and (
                        re.search(pat, s.get("_hb_line", ""))
                        or (path_name == "MOPS清單頁" and s.get("market") == "TW"))]
        if len(affected) < 2:
            continue
        labels = {s["code"]: s.get("coverage") for s in affected}
        field_disabled = {s["code"]: ("欄位停用" in s.get("_hb_line", "") or "停用" in s.get("_hb_line", ""))
                          for s in affected}
        codes = "、".join(s["code"] for s in affected)
        if len(set(labels.values())) > 1 or not all(field_disabled.values()):
            findings.append({
                "check": "consistency", "level": "anomaly",
                "detail": (f"路徑「{path_name}」同日多檔擷取衝突（{codes}）標示不一致："
                           f"覆蓋 {labels}、心跳明寫欄位停用 {field_disabled}；"
                           "依 skill v16 視為路徑級降級，衝突欄位應對所有使用該路徑追蹤一律停用並一致標示"),
            })
        else:
            findings.append({
                "check": "consistency", "level": "info",
                "detail": f"路徑「{path_name}」多檔衝突（{codes}）標示一致（皆停用衝突欄位）",
            })
    return findings


def write_batch(args, batch_dir):
    """市場任務結束寫批次心跳（原子寫入）。格式錯誤 exit 2 不寫；
    漏檔仍照寫並警告（稽核時標 anomaly），不得因單檔失敗整批不寫。"""
    market = args.write_batch
    slot = parse_time_value(args.slot)
    if slot is None:
        print(f"錯誤：--slot 缺失或不可解析（{args.slot!r}），未寫入", file=sys.stderr)
        return 2
    finished = parse_time_value(args.finished_at) if args.finished_at else datetime.now(TZ)
    started = parse_time_value(args.started_at) if args.started_at else slot
    if finished is None or started is None:
        print("錯誤：--started-at/--finished-at 不可解析，未寫入", file=sys.stderr)
        return 2
    canonical = {c: f"~/{d}/state.md" for c, _n, m, d in STOCKS if m == market}
    results, seen = [], set()
    for spec in args.result or []:
        code, sep, rest = spec.partition("=")
        status, _, hb_path = rest.partition(":")
        code, status = code.strip(), status.strip().lower()
        if not sep or not code or status not in BATCH_STATUSES:
            print(f"錯誤：--result 格式應為 CODE=STATUS[:PATH]，STATUS ∈ "
                  f"{'/'.join(BATCH_STATUSES)}，收到 {spec!r}，未寫入", file=sys.stderr)
            return 2
        if code in seen:
            print(f"錯誤：--result 代號 {code} 重複，未寫入", file=sys.stderr)
            return 2
        seen.add(code)
        results.append({"code": code, "status": status,
                        "heartbeat_path": hb_path.strip() or canonical.get(code, ""),
                        "heartbeat_at": slot.strftime("%Y-%m-%d %H:%M")})
    payload = {"schema_version": 1, "market": market,
               "slot": slot.strftime("%Y-%m-%d %H:%M"),
               "started_at": started.isoformat(timespec="seconds"),
               "finished_at": finished.isoformat(timespec="seconds")}
    if args.skill_version:
        payload["skill_version"] = args.skill_version
    payload["results"] = results
    os.makedirs(batch_dir, exist_ok=True)
    path = os.path.join(batch_dir, f"batch-heartbeat-{market.lower()}.json")
    tmp = os.path.join(batch_dir, f".batch-heartbeat-{market.lower()}.json.tmp.{os.getpid()}")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    missing = sorted(set(canonical) - seen)
    print(f"批次心跳已寫入 {display_path(path)}：{market} slot {payload['slot']}，"
          f"results {len(results)} 筆（{', '.join(r['code'] + '=' + r['status'] for r in results)}）")
    if missing:
        print(f"警告：漏檔 {', '.join(missing)} 未登記，稽核將標 anomaly", file=sys.stderr)
    return 0


def batch_summary(batch):
    expected = [c for c, _n, m, _d in STOCKS if m == batch["market"]]
    fmt = lambda dt: dt.strftime("%Y-%m-%d %H:%M") if dt else None
    return {
        "market": batch["market"], "path": batch["path"],
        "present": batch["present"], "valid": batch["valid"],
        "slot": fmt(batch["slot"]), "started_at": fmt(batch["started_at"]),
        "finished_at": fmt(batch["finished_at"]),
        "skill_version": batch["skill_version"],
        "latest_due_slot": fmt(batch.get("latest_due_slot")),
        "expected_codes": expected,
        "result_codes": sorted(batch["results"]),
        "missing_codes": [c for c in expected if c not in batch["results"]] if batch["valid"] else [],
        "findings": batch["findings"],
    }


def main():
    ap = argparse.ArgumentParser(description="追蹤紀錄自動稽核")
    ap.add_argument("--json", action="store_true", help="輸出 JSON")
    ap.add_argument("--now", help="稽核時刻 YYYY-MM-DD HH:MM（Asia/Taipei），預設現在")
    ap.add_argument("--grace-min", type=int, default=25, help="排定時刻後寬限分鐘（預設 25，配合 08:00 稽核抓 07:35 錨點漏跑）")
    ap.add_argument("--batch-dir", help=f"批次心跳目錄（預設 ~/{BATCH_DIR_DEFAULT}）")
    ap.add_argument("--strict-batch", action="store_true",
                    help="缺/壞批次心跳改標 anomaly（預設 warn 並 fallback 舊逐檔心跳）")
    ap.add_argument("--write-batch", type=str.upper, choices=("TW", "US"),
                    help="寫批次心跳模式：市場任務結束時用，搭配 --slot/--result")
    ap.add_argument("--slot", help="--write-batch 的本窗排定時刻 YYYY-MM-DD HH:MM")
    ap.add_argument("--started-at", help="--write-batch 開始時間（預設同 slot）")
    ap.add_argument("--finished-at", help="--write-batch 結束時間（預設現在）")
    ap.add_argument("--skill-version", help="--write-batch 本窗使用 skill 版本")
    ap.add_argument("--result", action="append",
                    help="--write-batch 逐檔結果 CODE=STATUS[:HEARTBEAT_PATH]，可重複")
    args = ap.parse_args()

    batch_dir = (os.path.abspath(os.path.expanduser(args.batch_dir)) if args.batch_dir
                 else os.path.join(HOME, BATCH_DIR_DEFAULT))
    if args.write_batch:
        sys.exit(write_batch(args, batch_dir))

    now = (datetime.strptime(args.now, "%Y-%m-%d %H:%M").replace(tzinfo=TZ)
           if args.now else datetime.now(TZ))

    batches = {m: load_batch(m, batch_dir, now, args.grace_min, args.strict_batch)
               for m in ("TW", "US")}
    stocks = [audit_stock(c, n, m, d, now, args.grace_min, batches[m]) for c, n, m, d in STOCKS]
    cross = consistency(stocks)
    batch_findings = [dict(f, market=m) for m, b in batches.items() for f in b["findings"]]
    anomalies = [(s["code"], f) for s in stocks for f in s["findings"] if f["level"] == "anomaly"]
    anomalies += [(f"批次{f['market']}", f) for f in batch_findings if f["level"] == "anomaly"]
    anomalies += [("跨檔", f) for f in cross if f["level"] == "anomaly"]
    warns = [(s["code"], f) for s in stocks for f in s["findings"] if f["level"] == "warn"]
    warns += [(f"批次{f['market']}", f) for f in batch_findings if f["level"] == "warn"]
    warns += [("跨檔", f) for f in cross if f["level"] == "warn"]

    report = {
        "audit_time": now.strftime("%Y-%m-%d %H:%M %Z"),
        "grace_min": args.grace_min,
        "status": "anomaly" if anomalies else ("warn" if warns else "ok"),
        "anomaly_count": len(anomalies),
        "warn_count": len(warns),
        "batches": {m: batch_summary(b) for m, b in batches.items()},
        "batch_findings": batch_findings,
        "stocks": [{k: v for k, v in s.items() if not k.startswith("_")} for s in stocks],
        "cross_stock_findings": cross,
    }

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"追蹤稽核 {report['audit_time']}（寬限 {args.grace_min} 分）狀態：{report['status']}"
              f"｜異常 {len(anomalies)}、警告 {len(warns)}")
        for m in ("TW", "US"):
            b = report["batches"][m]
            state = (f"slot {b['slot']} results {len(b['result_codes'])}/{len(b['expected_codes'])}"
                     + (f" 漏檔 {', '.join(b['missing_codes'])}" if b["missing_codes"] else "")
                     if b["valid"] else "無有效批次心跳（fallback 舊逐檔心跳）")
            print(f"\n[批次心跳 {m}] {b['path']}｜{state}")
            for f in b["findings"]:
                print(f"  {'✗' if f['level']=='anomaly' else '!' if f['level']=='warn' else '·'} "
                      f"[{f['check']}] {f['detail']}")
            if not b["findings"]:
                print("  ✓ 無異常")
        for s in stocks:
            src = (f"batch {s.get('batch_slot')} {s.get('batch_status')}"
                   if s.get("heartbeat_source") == "batch" else "state_fallback")
            print(f"\n[{s['code']} {s['name']}] 心跳 {s.get('heartbeat')}（{src}）覆蓋 {s.get('coverage')} "
                  f"check-log {(s.get('check_log_bytes') or 0)/1024:.1f}KB 待送達 {s.get('pending_delivery')}")
            for f in s["findings"]:
                print(f"  {'✗' if f['level']=='anomaly' else '!' if f['level']=='warn' else '·'} "
                      f"[{f['check']}] {f['detail']}")
            if not s["findings"]:
                print("  ✓ 無異常")
        if cross:
            print("\n[跨檔一致性]")
            for f in cross:
                print(f"  {'✗' if f['level']=='anomaly' else '·'} [{f['check']}] {f['detail']}")
    sys.exit(2 if anomalies else 0)


if __name__ == "__main__":
    main()
