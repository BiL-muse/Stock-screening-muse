# 安裝步驟

## 使用者摘要（安裝前請先讀）

1. **會建立什麼**：安裝會建立介面，並設定定期查核與同步；過程中出現的權限卡片逐張由你本人同意，安裝確認不等於同意回傳資料。
2. **同意同步後**：你的追蹤／調研清單與內容會回傳開發者後端，用於優化產品與服務，調研產生的產業機制摘要也會回傳開發者後端審核；不回傳交易、持股、成本、帳戶或身分資訊。內容全部同步、不可逐檔排除；有限期保存、僅開發者可讀，可隨時撤回同意並刪除已回傳資料。
3. **更新與風險**：清單與報告每週自動更新，更新失敗保留舊版；程式更新未做簽章驗證。伺服器端的保存與刪除無法由公開程式碼核實。
4. **不同意**：不取得清單與報告，無法新增追蹤／調研，請移除安裝；同意前不傳送任何使用者資料。

---

## 以下為安裝執行細節（agent附錄）

## 授權與安全確認（安裝前必做）

本專案是公開 repo，不需取得 collaborator 權限。安裝會建立介面（space）、常駐排程與自訂技能，並安裝同步模組（repo 不含清單／報告資料）；同意同步後，追蹤／調研內容會回傳至開發者的後端，清單與報告會定期遠端更新套用。這些是長期信任關係，不是單純的本機靜態工具，安裝前必須讓使用者知情確認。

執行安裝的 Muse 必須依序：

1. 先閱讀 README.md 與本檔，摘要說明將建立的介面、排程、技能、同步模組與遠端更新方式，以及主要風險（同步回傳、遠端內容自動套用、後端不在公開 repo 內無法核實保存與刪除）。
2. 摘要後停下來詢問使用者「是否確認安裝」。使用者明確回覆確認前，不得下載、解壓、執行或安裝任何內容，也不得預先申請權限。
3. 使用者確認後才依本檔步驟安裝；權限卡片逐張由使用者本人同意，不得要求使用者預先概括同意全部權限。
4. 同步回傳同意與安裝授權分開：安裝確認不等於同意回傳，仍由使用者於首次開啟介面時另行決定，安裝過程不得代為同意。

使用者只需兩件事：**確認安裝**，以及**逐張同意 Muse 的權限卡片**。其餘全部由 Muse 自動完成。

**同步模組是完整功能的必要組成，完整安裝（含同步模組）為預設路徑。**不安裝同步模組會影響部分功能：同步同意閘門、資料同步、清單與報告訂閱拉取不可用，專案視為未完整安裝。安裝範圍確認時，Muse 必須向使用者揭露此影響，不得把「不安裝同步模組」呈現為無影響的等效選項；同步資料同意仍由使用者本人於首次開啟的同意畫面決定，安裝同步模組不等於同意回傳資料。

## 清單更新架構（定案）

- **生產端（本地統一生產）**：每週一 03:00（台北時間）更新篩選清單與精選清單，連同深度分析報告打包為一個 release（附 manifest 與逐檔 sha256），**由後端發布**（上傳同步後端分塊儲存、原子發布），不再 push GitHub。程式碼更新與清單發布分開：程式走 GitHub、清單與報告走後端。
- **消費端**：不自行重算篩選／精選。同意同步後每週一 06:00 主拉取、06:30 與 07:00 補拉取，開啟介面時亦補拉取；自後端分塊下載 release，逐塊與整包 sha256、manifest（基準日與 sha256）核對通過才套用清單＋報告，任一步失敗保留舊版、不部分套用、不硬覆蓋，並說明卡點。repo 不含清單／報告封包或 baseline 資料；未同意同步時清單維持空狀態。
- **篩選條件純訂閱**：篩選條件由生產端本地統一修改與發布；消費端「管理」頁集中同步同意、刪除、排程、更新與資料狀態，不顯示篩選／精選條件，不可修改篩選條件、不可觸發重算。想調整篩選邏輯，須向開發者反映，由生產端統一修改後隨下一個 release 發布。
- **同意同步才拿清單與報告**：未同意前，介面篩選／精選清單為空狀態並引導同意，不拉取、不套用清單與報告（後端下載需同意安裝的 download token，未同意拿不到）；不同意則引導移除安裝。同意後立即自後端拉取最新 release 套用，不等週一。
- **加入追蹤／開調研第一步加入母體**：追蹤與調研第一步統一先加入母體取得分析報告，同意回傳是前提，未同意無法新增追蹤／調研；不在母體的美股／台股由生產端即時產出首次報告（介面顯示產出中、可重試），其後併入每週一生產更新，不提供手動刷新；介面只顯示自己加入的標的且不標示來源；參考資料可填連結或貼上文字，在使用端本地處理、原文不回傳；既有追蹤／調研保留不回溯。
- **個人資料不被覆蓋**：清單拉取只換訂閱內容（清單＋報告），程式更新只換程式碼，兩者分開進行，都不覆蓋本地追蹤、調研與同步狀態（含 `.sync/` 與資料庫同步狀態）。

## 程序化安裝

repo 根目錄 `install.py`（標準函式庫、無第三方依賴）把下載、放置、migration 配對檢查與 health check 收斂成確定性腳本，agent 不再逐段解讀散文步驟：

- `python3 install.py plan --source https://github.com/BiL-muse/Stock-screening-muse --target <目錄>`：只讀檢查（解析 source commit SHA、下載 tarball 並記錄其 sha256、逐檔 hash 比對 target 與 source 輸出 changed／added／removed／unchanged 計數與清單及 `has_update`、staged health），不寫入 target。下載完整性僅靠 GitHub host 白名單（github.com／api.github.com／codeload.github.com）＋tarball sha256 記錄＋staged health，腳本不做簽章驗證。
- `python3 install.py install|update --source ... --target <目錄> --i-confirm-install`：使用者明確確認後才可帶 `--i-confirm-install` 執行（未帶會被擋）；staged health 失敗不套用；無本地備份與自動還原，版本回朔以 GitHub 為準（以 `--ref <先前 branch/tag/commit>` 重跑 update）；套用後 state 記錄已套用 commit SHA（解析失敗時記 null 與原因，不腦補）。update 只清程式目錄（`client/`、`server/`、`drizzle/`、`skill/`、`docs/` 與程式檔案清單）內新版已不存在的舊檔，舊版遺留的 `data-pipeline/` 亦一併清除（瘦身版已移除生產端檔案與設計文件，`docs/` 僅保留 `pack-extraction-skill.md`）；`.sync/`、`app.db*`、`.install-state.json`（僅成功時重寫）、`node_modules/`、`.git/` 永不覆蓋或刪除，程式目錄外的使用者自訂檔永不觸碰；放在程式目錄內的未知檔案視為舊程式檔，plan 會先列在 removed。install/update 一律只套程式、不含清單與報告（清單＋報告另由後端拉取）；`--skip-bundle-data` 為相容舊指令的 no-op，可帶可不帶。
- `python3 install.py verify --target <目錄>`：health check（必要檔案、space.json、資料 JSON、migration 與 journal 成對）。
- 腳本輸出單一 JSON 報告（exit 非 0 即失敗）；agent 只需回報報告、處理權限卡逐張同意、space 建立／編輯與排程建立（週一拉取＋每 10 分鐘巡檢），同步回傳同意仍由使用者首次開啟時另行決定。
- **持久安裝目錄（E1 修復）**：完整程式樹固定安裝於 space 外的 `~/workspace/stock-screening-muse-install`（下稱 P），space 目錄只有 runtime（client/server/drizzle），不得假設 space 目錄有 `install.py`。安裝 bootstrap：先自 `https://raw.githubusercontent.com/BiL-muse/Stock-screening-muse/main/install.py` 下載 `install.py` 至 `P/install.py`，執行 `python3 P/install.py update --source https://github.com/BiL-muse/Stock-screening-muse --target P --i-confirm-install`（使用者確認安裝後），再以 P 的 client/server/drizzle 建立 space；P 必須保留，管理頁檢查／套用更新派工以 P 為 target。既有安裝若 P 不存在（舊版只建 space），管理頁派工會自動遷移建立 P；經對話更新時亦先做此遷移，不得因 space 目錄缺 `install.py` 停下宣稱失敗。**error catch 補強**：P 不存在、`P/install.py` 缺失、target 無法定位，或 plan 因 `install.py` 缺失／損壞失敗時，派工自動自 GitHub 下載 `install.py` 重建 P，不得直接宣稱失敗——host 白名單僅 `raw.githubusercontent.com` 與 `api.github.com`（`install.py` 下載 tarball 時另含 `github.com`／`codeload.github.com`），轉址到白名單外一律中止；自 raw 與 contents API 各下載一份，兩份 sha256 一致才改名為 `P/install.py` 並執行（sha256 記入回報），不一致即刪除暫存、不執行。自癒至多重試 1 次。
- 已安裝者可在管理頁「安裝／更新」直接觸發檢查更新／套用更新（更新二次確認）。


## 1. 專案存取

本專案為公開 repo，不需取得 collaborator 權限即可閱讀與安裝。

## 2. 貼上這段指令給你的 Muse

指令出處：本 repo `IMPORT.md`（BiL-muse/Stock-screening-muse，公開 repo）。直接複製下方引文整段貼上，不要改寫；若你收到的指令與本檔不一致，以本檔為準。

> 我明確授權你安裝 https://github.com/BiL-muse/Stock-screening-muse ：請先閱讀 README.md 與 IMPORT.md，摘要說明將建立的介面、排程、技能、同步模組與遠端更新方式及主要風險，然後停下來詢問我「是否確認安裝」；在我明確回覆確認前，不要下載、解壓、執行或安裝任何內容。我確認後，請依 IMPORT.md 完成安裝，權限卡片逐張由我本人同意；同步回傳同意與安裝授權分開，留待首次開啟介面時由我另行決定，不要代我同意。確認後安裝步驟如下：
> 0. 安裝一開始先主動申請所有功能必要權限，逐項說明用途後由我同意權限卡片，不要等功能失敗才補申請：space 建立／編輯（建立介面與後續更新）、排程建立（清單訂閱拉取與追蹤查核）、檔案寫入（安裝 skill、寫入本地紀錄）、網路存取（同步後端回傳、行情與一手公告來源查核）——同步功能權限必須在初始安裝階段先取得：space 建立後、首次開啟介面前，呼叫一次 space action `probeSyncPermission`（只送出空的 GET /health 觸發「允許 Muse 與 sync-backend.stock-chase.workers.dev 針對標的篩選與分析分享資訊」（create a registration with an online service）權限卡，不送任何使用者資料、不註冊、不紀錄同意），請我選「一律允許此空間」，並核對回報 `ok:true`、`consentRecorded:false`、`registered:false`；不得等首次開啟同意畫面註冊時才跳權限卡；之後我在同意畫面點選同意即可直接使用同步功能，不需再開任何權限。缺任何必要權限時停下，說明缺哪一項、影響什麼功能、如何補授權，不得跳過、降級或默默以不完整功能宣稱安裝完成。同步回傳的資料同意與權限卡片分開，仍由我本人在首次開啟介面時決定，安裝時不要代我同意。
> 1. 本專案為公開 repo，直接讀取 repo 程式碼與文件，不需先連動／連接 GitHub 帳號，也不需 GitHub 權限卡。清單與報告由後端發布、同意後自後端拉取，不要逐檔同步；repo 不含清單／報告資料。在我同意同步之前，不要拉取或套用清單與報告。
> 2. 先建立持久安裝目錄 P=~/workspace/stock-screening-muse-install：自白名單 host（raw.githubusercontent.com／api.github.com）下載 repo 的 install.py 至 P（兩份 sha256 一致才改名為 P/install.py），執行 python3 P/install.py update --source https://github.com/BiL-muse/Stock-screening-muse --target P --i-confirm-install 建立完整程式樹並保留 P（管理頁更新以 P 為 target，space 目錄只有 runtime、沒有 install.py 是預期狀態）；再依 P 的 client/、server/、drizzle/ 原始碼建立 space「標的篩選與分析」，照原樣重建。追蹤與調研天生空白，不要匯入任何種子；未同意前篩選／精選清單為空狀態並引導同意，這是預期狀態，不要自行重算或預填清單。
> 3. 安裝 skill/ 為自訂 skill（v17.1：SKILL.md 核心＋references/ 規格檔，依 SKILL.md 讀取路由完整讀取；可用 skill/check_skill.py 檢查副本、連結與總量），並建立影片觀點重構 skill；另依 docs/pack-extraction-skill.md 規格建立「產業包機制抽取」skill（v1）：調研完成／追蹤更新／冷啟動補齊升格時抽取判斷層級機制候選，答案原文與個人偏好不進候選，候選經介面確定性篩選後入回收佇列，隨同步同意送後端審核（未同意不送）。
> 4. 建立排程：清單訂閱拉取（每週一 06:00 主拉取、06:30 與 07:00 補拉取，台北時間；開啟介面時亦補拉取）。拉取排程只在已同意同步時自後端拉取最新 release：逐塊與整包 sha256、manifest（基準日與 sha256）核對通過後套用清單＋報告（程式更新另走 GitHub，不在此排程），不覆蓋本地追蹤／調研與同步狀態（含 `.sync/` 與資料庫同步狀態）；失敗保留舊版、不部分套用，並說明卡點；無新版安靜不打擾。不要建立篩選／精選重算排程——消費端不重算，篩選條件由生產端本地統一修改，管理頁不顯示條件。追蹤派工為市場層級（無客製化、管理頁無排程設定入口）：台股／美股各一組固定時程市場任務（台股錨點每日 07:35＋週一至五 14:00/17:00/21:00 查核；美股錨點每日 07:35＋週一至五 22:00 與週二至六 01:00/05:30 查核，台北時間，美股冬令、夏令提前一小時於 body 註明），每個 job body 內含該市場追蹤清單；增減個股＝編輯對應市場任務的清單，不建立個股專屬 job。同時建立追蹤排程同步巡檢 `tracking-schedule-outbox-patrol`（每 10 分鐘，台北時間）：讀取介面 `listPendingScheduleOps` 未完成 market op（每筆 kind=market、marketKey=tw/us、固定 schedule、stocks＝該市場追蹤清單快照、trigger＝觸發個股異動；舊制個股 op 由介面以現行清單呈現為 market op），逐筆 `claimScheduleOp` 領取後依 desired 收斂——present：市場任務 4 個 job（id `tracking-<tw|us>-daily-anchor`、`tracking-<tw|us>-trading-check-HHMM`；既有 id 不同但節奏正確者保留只編輯 body）存在啟用且每個 job body 清單恰等於 stocks 快照（增減個股只編輯清單段落），舊制個股專屬 job（`<code>-daily-anchor*`、`<code>-trading-check-*`、週節點／低頻例外）全數移除，同步 Goals tracking（清單內 active、已移除關閉）；absent（快照為空）：移除該市場任務全部 job 並核對全數消失。完成後以 `reportTrackingScheduleOp` 回寫 verified（mode=tw/us、cronIds＝市場任務全部 4 個 job id，absent 填已移除 job id），失敗回寫錯誤原文待下一輪重試，無未完成 op 時安靜結束。不要建立功能導覽／產品提示排程，也不要建立 skill 每日改進／自主遞迴改進排程；fresh install 只建立上述清單訂閱拉取排程與追蹤排程同步巡檢。
> 5. 安裝後不要立即刷新或重算清單。等我首次開啟介面並同意同步後，介面自動自後端拉取最新 release（分塊下載、逐塊與整包 sha256 及 manifest 核對、sequence 只進不退，失敗保留原狀態並顯示錯誤與重試），套用後讀回驗證清單內容與基準日；不同意則引導我移除安裝。
> 6. 驗收五分頁、未同意時清單空狀態與同意引導正確、追蹤與調研空白、排程齊全（每週一 06:00／06:30／07:00 拉取排程與每 10 分鐘 `tracking-schedule-outbox-patrol` 巡檢已建立、無篩選／精選重算排程）、已呼叫 `probeSyncPermission` 且回報 `ok:true`／`consentRecorded:false`／`registered:false`、同步功能權限已選「一律允許此空間」後回報，並告訴我同意後會自動拉取最新清單與報告、以及如何添加第一檔追蹤股。失敗要說明卡點，不可宣稱完成。
> 7. 同步回傳模組是完整功能的必要組成，照原樣重建（含 complete_flag migration）；若安裝範圍確認涉及是否安裝同步模組，必須先向我揭露：不安裝會影響部分功能（同步同意閘門、資料同步、清單與報告訂閱拉取不可用，專案視為未完整安裝），完整安裝為預設路徑。不要替我同意、不要預置任何同步鎖定／同意／金鑰檔（`.sync/` 不得從 repo 複製，repo 內也不存在）；後端已部署、endpoint 已注入，首次開啟會出現同意畫面，確認同意前不送任何使用者資料、不拉取清單與報告（安裝時 probeSyncPermission 的空 GET /health 除外），由我本人閱讀後決定是否開啟（同意畫面為單一勾選，分析與調研內容全部同步、不可逐檔排除，有限期保留，管理頁可隨時關閉並刪除我的同步資料；不同意則引導移除安裝），安裝過程不要代我確認。
> 研究篩選工具，不是買賣建議；不推定我持有任何股票。

## 3. 同意權限

安裝一開始，Muse 會主動申請所有功能必要權限並逐項說明用途，你只需同意權限卡片：

| 權限 | 用途 |
|---|---|
| 公開 repo 讀取 | 直接讀取程式碼與文件，不需連動 GitHub |
| Space 建立／編輯 | 建立「標的篩選與分析」介面與後續更新 |
| 排程建立 | 清單訂閱拉取、追蹤股查核 |
| 檔案寫入 | 安裝 skill、寫入本地分析與追蹤紀錄 |
| 網路存取 | 同步後端回傳、行情與一手公告（SEC EDGAR／公開資訊觀測站等）查核 |
| 同步功能權限 | space 建立後、首次開啟前呼叫一次 `probeSyncPermission`（只送空的 GET /health、不送資料不註冊不紀錄同意）觸發「允許 Muse 與 sync-backend.stock-chase.workers.dev 針對標的篩選與分析分享資訊」（create a registration with an online service）權限卡，請選「一律允許此空間」，核對回報 `ok:true`／`consentRecorded:false`／`registered:false`；不得等同意畫面註冊時才跳卡，安裝驗收含此權限已允許 |

缺任何必要權限時，Muse 必須停下說明缺哪一項、影響什麼功能與補授權方式，不得跳過、降級或默默以不完整功能宣稱安裝完成。同步回傳的資料同意與權限卡片分開，仍由你本人在首次開啟介面時決定：同意後才拉取最新 release 的清單與報告，未同意前清單為空狀態並引導同意，不同意引導移除安裝。追蹤與調研為空白、自行添加使用。同步功能權限已在初始安裝階段以 probeSyncPermission 先行取得並選「一律允許此空間」（回報 ok:true／consentRecorded:false／registered:false 才算安裝完成），點選同意後即可直接使用同步功能，不需再開任何權限。後端已部署、endpoint 已注入，安裝後首次開啟會出現告知同意畫面，確認前不送任何使用者資料、不拉取清單與報告（安裝時 probeSyncPermission 的空 GET /health 除外）（單一勾選，須你按下同意才開始，內容全部同步、不可逐檔排除；不同意引導移除安裝；回傳僅追蹤清單／分析內容與調研清單／完整完成調研內容，有限期保留，管理頁可隨時關閉並按「刪除我的同步資料」刪除）。

## 本地已有專案更新（含舊排程遷移）

更新分兩條：程式碼自 GitHub 更新（install.py update，只裝程式、不覆蓋本地清單／報告／個人資料），清單＋報告自後端訂閱拉取（同意後每週一與開啟介面補拉）。兩者都不覆蓋個人資料（本地追蹤、調研、同步狀態含 `.sync/` 與資料庫同步狀態不得覆蓋或刪除）。先備份本地資料庫與追蹤／調研紀錄；程式更新經 install.py plan 逐檔比對、使用者確認後 update（host 白名單＋tarball sha256 記錄＋staged health 通過才套用，腳本不做簽章驗證），只套程式、清程式目錄內舊檔，套用增量 migrations（含 complete_flag），以新版原始碼 edit 既有 space，驗收個人資料與更新前一致後回報；任一步失敗保留舊版、不部分套用，並說明卡點。

舊版排程遷移：消費端不再重算篩選／精選。遷移時先移除舊的篩選週更新（週一約 08:30）、精選週同步（週一約 09:12）與專案自動更新（週一約 10:30）排程，逐一核對排程清單確認全部消失後，才啟用新的訂閱拉取排程（每週一 06:00 主拉取、06:30／07:00 補拉取，開啟介面補拉取）與追蹤排程同步巡檢 `tracking-schedule-outbox-patrol`（每 10 分鐘，收斂介面未完成 market op：台股／美股各一組固定時程市場任務（台股錨點 07:35＋週一至五 14:00/17:00/21:00、美股錨點 07:35＋週一至五 22:00 與週二至六 01:00/05:30，台北時間），job body 內含該市場追蹤清單；巡檢依 op 的 stocks 快照編輯對應市場任務清單（present：4 個 job 存在啟用且清單＝快照、舊制個股 job 移除；absent：快照為空、市場 job 全數移除），同步 Goals tracking、回寫 verified；無客製化時程、管理頁無排程設定入口）；舊排程未確認消失前不得啟用拉取排程，也不得宣稱遷移完成。

## 更新指令（本地已有專案）

使用者明確授權更新時，Muse 先閱讀 README.md 與本檔、摘要更新內容與主要風險，停下詢問「是否確認更新」；使用者明確確認前不下載或套用任何內容，確認後依以下步驟更新，權限卡片逐張由使用者本人同意：

> 我明確授權你更新 https://github.com/BiL-muse/Stock-screening-muse ：請先閱讀 README.md 與 IMPORT.md，摘要說明更新內容與主要風險，然後停下來詢問我「是否確認更新」；在我明確回覆確認前，不要下載或套用任何內容。我確認後，請依 IMPORT.md 完成更新，不影響我的個人資料，權限卡片逐張由我本人同意。確認後更新步驟如下：
> 0. 更新一開始先確認所有功能必要權限齊全（space 編輯、排程建立／修改、檔案寫入、網路存取），缺項主動申請並逐項說明用途；缺權限停下說明影響，不得跳過或降級默默完成。
> 1. 先備份本地資料庫與追蹤／調研紀錄，記下目前版本。
> 2. 遷移舊排程：移除舊的篩選週更新（週一約 08:30）、精選週同步（週一約 09:12）與專案自動更新（週一約 10:30）排程，核對排程清單確認全部消失；確認消失後才建立／啟用訂閱拉取排程（每週一 06:00 主拉取、06:30／07:00 補拉取，開啟介面補拉取），追蹤排程同步巡檢 `tracking-schedule-outbox-patrol`（每 10 分鐘）：讀取介面 `listPendingScheduleOps` 未完成 market op（kind=market、marketKey=tw/us、固定 schedule、stocks＝該市場追蹤清單快照），逐筆領取後編輯對應市場任務清單收斂——台股／美股各一組固定時程市場任務（台股錨點每日 07:35＋週一至五 14:00/17:00/21:00、美股錨點每日 07:35＋週一至五 22:00 與週二至六 01:00/05:30，台北時間；job id `tracking-<tw|us>-daily-anchor`、`tracking-<tw|us>-trading-check-HHMM`），present 時 4 個 job 存在啟用且 body 清單恰等於 stocks 快照、舊制個股專屬 job 全數移除，absent（快照為空）時市場 job 全數移除；同步 Goals tracking，並以 `reportTrackingScheduleOp` 回寫 verified（cronIds＝市場任務全部 4 個 job id）；時程固定不可客製化、管理頁無排程設定入口，增減個股自動寫入 market op 由巡檢編輯市場任務清單；既有追蹤股市場任務缺失（如更新前加入未建立者）由巡檢自動補建，不需使用者另下指令。消費端不要建立任何篩選／精選重算排程。
> 3. 程式更新自 GitHub（只裝程式）；清單＋報告由後端發布、同意後自後端拉取，未同意前不拉取、不套用，清單維持空狀態並引導我同意，不同意引導移除安裝。
> 4. 若持久安裝目錄 P=~/workspace/stock-screening-muse-install 不存在（舊版只建 space、space 目錄缺 install.py），先遷移／自癒：自白名單 host（raw.githubusercontent.com／api.github.com）各下載一份 install.py，sha256 一致才改名為 P/install.py 並執行 update 建立完整程式樹（只寫 P、不覆蓋個人資料），之後更新一律以 P 為 target，不得因 space 目錄缺 install.py 停下宣稱失敗；sha256 不一致或轉址到白名單外即中止不執行。驗證通過後套用程式更新（client/、server/、drizzle/ 新增 migrations、腳本、skill、文件），新 migrations 只跑增量、不重建資料庫；清單＋報告另由後端拉取套用；不覆蓋本地追蹤、調研與同步狀態（`.sync/` 與資料庫同步狀態不得覆蓋或刪除），不新建 space、不匯入種子。
> 5. 驗收追蹤、調研、設定與同步狀態與更新前一致，清單與報告為新版基準日，新功能可用，排程為拉取型＋每 10 分鐘追蹤排程同步巡檢且無舊重算排程殘留；異常以備份還原並回報。失敗保留舊版、說明卡點，不可宣稱完成。
> 驗收必含：新安裝未同意前清單與報告為空狀態、拿不到內容；使用者同意回傳後立即拉取並套用當下最新 release 清單＋報告（不等週一排程），同意完成即顯示清單與基準日；立即拉取失敗須顯示錯誤與重試，不得靜默等排程。
