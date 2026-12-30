#!/usr/bin/env python3
"""檢查個股點評 skill 的檔案架構（v17，PR #1 移植，本地正本適配）。

兩種佈局皆可：
- 本地正本（本檔與 SKILL.md 同目錄）：單一副本，檢查連結、必要章節與總量。
- repo 佈局（本檔在 skill/、編輯來源在 skill/stock_article_critique_tracking/）：
  另檢查 skill/ 根目錄安裝用副本與編輯來源完全相同，--sync 可先同步副本。

用法：
  python3 check_skill.py          # 檢查；有問題 exit 1
  python3 skill/check_skill.py --sync   # repo 佈局：先同步安裝用副本，再檢查
"""
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
# repo 佈局時編輯來源在子目錄；本地正本時本目錄即編輯來源、無安裝用副本。
SOURCE = ROOT / "stock_article_critique_tracking"
if not (SOURCE / "SKILL.md").is_file():
    SOURCE = ROOT
SIZE_LIMIT = 72_000  # v17.1 A案上限（新增四reference，錨點必讀不增）；計入 SKILL.md 與規格檔，不計範例檔
# 介面與排程以章節名稱引用，改名會使既有排程失效。
REQUIRED_HEADINGS = (
    "## 產業主流敘事",
    "## 建立可證偽的追蹤框架",
    "## 設定定期追蹤與決定性通知",
)
LINK = re.compile(r"\]\((references/[^)#]+)\)")


def source_files():
    return sorted(
        p.relative_to(SOURCE)
        for p in SOURCE.rglob("*")
        if p.is_file() and "__pycache__" not in p.parts
    )


def sync():
    if SOURCE == ROOT:
        return  # 本地正本無安裝用副本，不同步
    for rel in source_files():
        target = ROOT / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SOURCE / rel, target)


def check():
    problems = []
    files = source_files()
    if SOURCE != ROOT:  # repo 佈局才有安裝用副本需防漂移
        for rel in files:
            copy = ROOT / rel
            if not copy.is_file():
                problems.append(f"安裝用副本缺檔：{rel}")
            elif copy.read_bytes() != (SOURCE / rel).read_bytes():
                problems.append(f"安裝用副本不同步：{rel}")
        for copy in (ROOT / "references").glob("*"):
            if copy.is_file() and copy.relative_to(ROOT) not in files:
                problems.append(f"安裝用副本多出檔案：{copy.relative_to(ROOT)}")

    core = (SOURCE / "SKILL.md").read_text(encoding="utf-8")
    lines = core.splitlines()
    for heading in REQUIRED_HEADINGS:
        if heading not in lines:
            problems.append(f"SKILL.md 缺少章節：{heading}")

    linked = set(LINK.findall(core))
    references = {p.as_posix() for p in files if p.parts[0] == "references"}
    problems += [f"SKILL.md 連到不存在的檔案：{p}" for p in sorted(linked - references)]
    problems += [f"SKILL.md 沒有連到：{p}" for p in sorted(references - linked)]

    specs = ["SKILL.md"] + [p for p in references if not p.endswith("-example.md")]
    size = sum((SOURCE / p).stat().st_size for p in specs)
    if size > SIZE_LIMIT:
        problems.append(f"規則總量 {size:,}B 超過上限 {SIZE_LIMIT:,}B")
    # 重複定義掃描：共用約定定義只應在 shared-conventions.md
    for rel in specs:
        if rel.endswith(("shared-conventions.md","calibration-review.md")):
            continue
        txt = (SOURCE / rel).read_text(encoding="utf-8")
        if "A 一手：SEC" in txt or "Brier score=(" in txt:
            problems.append(f"重複定義應指向共用約定/calibration：{rel}")
    # 必讀量測三情境
    def sz(*names):
        return sum((SOURCE / n).stat().st_size for n in names if (SOURCE / n).is_file())
    print(f"必讀量 錨點={sz('SKILL.md','references/tracking-checks.md'):,}B 點評={sz('SKILL.md','references/shared-conventions.md','references/red-team.md','references/industry-templates.md'):,}B 財報窗={sz('SKILL.md','references/tracking-checks.md','references/earnings-event.md'):,}B")
    return problems, size


def main():
    if "--sync" in sys.argv[1:]:
        sync()
    problems, size = check()
    for problem in problems:
        print(f"問題：{problem}")
    print(f"規則總量 {size:,}B／{SIZE_LIMIT:,}B；{len(problems)} 個問題")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
