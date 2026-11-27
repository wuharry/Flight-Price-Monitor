# Flight Price Monitor

雲端查價可改用 Google Flights 的廉航含稅參考價，部署到 Apify Free：[Apify 操作說明](docs/APIFY.md)。支援手動查價、查價後寄測試信、單次門檻監控，以及由 Apify 原生排程觸發的網站監控。`pnpm build:apify` 只產生部署目錄，不會自行建立或啟用雲端排程，也不打包 `.env` 或本機資料。

網站以 Supabase 儲存行程，Apify Free 每天執行 Google Flights 查價，符合條件時使用 Gmail SMTP 通知；使用者電腦可關機。設定與免費額度限制見 [雲端網站部署](docs/CLOUD-WEBSITE.md)。舊版寄信設定保留於 [Gmail 文件](docs/GMAIL.md)。

資料庫另有不依賴 Apify 額度的 [heartbeat 健康檢查](docs/DEPLOYMENT.md#免費方案的暫停)：每六小時確認一次資料庫時間，先執行 `src/db/keepalive.sql` 再部署 workflow。它降低低活動暫停風險，無法保證免費方案不暫停，也不代表查價或寄信正常。

多人網站：GitHub Pages 提供註冊、登入、個人監控與歷史票價；Supabase RLS 隔離資料。部署步驟見 [雲端網站部署](docs/CLOUD-WEBSITE.md)。本機管理工具見 [管理介面](docs/ADMIN.md)。

TypeScript 機票價格監控器。`google-flights` 來源透過公開介面選取指定航空公司的直飛行程，讀取該航空公司售票的含稅參考總價，Google 資料可能延遲最多 24 小時。原有 `tigerair` 來源仍以 Playwright 開啟台灣虎航的正常訂票頁，讀取官方頁面自己的 GraphQL 票價回應。每條規則選一家航空公司。網站和本機管理頁可選台灣虎航（IT）、樂桃（MM）、酷航（TR）、香港快運（UO）或濟州航空（7C）。JSON 規則可設定 `"provider": "google-flights", "airline": "MM"`。省略 `airline` 的既有規則仍查虎航。各家航空公司與來源的歷史價格分開比較。查不到、售完、驗證失敗或資料格式改變時回報失敗，不寫入假價格。

- 監控直飛 tigerLight：全部成人、去回程未稅價與稅費分開保存。未含付款手續費、加購行李、餐點、選位。
- 價格達標、近 30 日新低、約 24 小時跌幅金額／比例。首次觀測不當成新低。
- 通知去重、持久化待寄紀錄、寄送失敗重試與 Resend idempotency key。
- 本機 JSON 儲存，或 Supabase PostgreSQL；價格與待寄紀錄在同一交易寫入。
- 獨立 Provider 介面；新增航空公司時自行實作該公司的票價格式與驗證。
- 單次執行、常駐排程、GitHub Actions、Cloud Run Job 部署檔。

## 開始使用

需要 Node.js 22+、pnpm 10.23.0。在 PowerShell：

~~~powershell
pnpm install --frozen-lockfile
Copy-Item .env.example .env
Copy-Item watch-rules.example.json watch-rules.json
pnpm exec playwright install chromium
pnpm test
pnpm monitor
~~~

修改 watch-rules.json 的日期、航線、人數與門檻。預設本地儲存與 Email 預覽；資料在 .data/，不會寄信。Windows 已安裝 Edge 時可設定 BROWSER_CHANNEL=msedge。

| 指令 | 用途 |
|---|---|
| pnpm build | 編譯 TypeScript |
| pnpm check-types | 型別檢查 |
| pnpm test | 編譯並執行離線測試（含 PGlite PostgreSQL） |
| pnpm monitor | 執行一次；任何規則或寄信失敗會 exit 1 |
| pnpm start | 每 180 分鐘執行，避免重疊 |
| pnpm dev | 原始碼開發模式 |
| pnpm test:browser --headed --interact | Edge 實際操作、票價核對與截圖 |
| pnpm test:browser --headed --adults 2 | 一般 Edge，兩位成人 |
| pnpm test:browser --headed --one-way | 一般 Edge，單程 |
| pnpm inspect:tigerair --headed --channel msedge | 擷取經遮蔽的官方 XHR/JSON 與截圖 |

一般 monitor 使用 .env 的瀏覽器設定；test:browser 預設使用本機 Edge，可傳 --channel chromium。有視窗模式需傳 --headed；省略時為無頭模式。此次無頭 Edge 被虎航回覆 Access Denied，有視窗模式通過；雲端部署使用 Xvfb，一定先手動驗證該環境。瀏覽器測試直接訪問航空公司；單元／資料庫測試不會查價或寄信。測試產物放在 artifacts/，不提交至 Git。

## 家用 Docker 與雲端備援

網站、家用電腦和 Apify 共用 Supabase 的行程、查價工作與通知。家用電腦透過對外 HTTPS 領取工作，無須開放家中路由器連接埠。筆電可以關機。

- 家用 Docker 約每 10 秒檢查佇列。自動查價每條行程至少間隔一小時，家機開始兩次自動查價至少間隔五分鐘。啟用狀態與允許名單沿用網站排程設定。
- 家機在線時，既有 Apify 排程每日最多建立一筆雲端抽查。其餘排程仍會啟動 Actor 檢查佇列，隨即退出。家機超過兩分鐘沒有回報，雲端在下一個既有排程時段接手，沿用每日與月度額度。
- 「立即查價」優先派給可接單的家機。家機離線或忙碌時直接派給雲端。已派給家機但 18 秒後仍未領取的工作會轉給雲端，已領取且結果不明的工作保留到逾時。家機暫時故障後冷卻 30 分鐘，再嘗試接單。雲端持續按既有時段備援，直到家機成功查價或確認沒有相符航班，才恢復每日抽查。
- 兩端收到來源限流（HTTP 429）會共同冷卻一天。來源拒絕或要求真人驗證時，兩端會暫停，管理員確認來源重新允許查詢後，可在 `home_worker_state` 清除 `source_paused_until`。

首次部署時先依序套用 `src/db/schema.sql`、`multi-user.sql`、`cloud-check.sql`、`daily-check.sql`，建置新版 Apify Actor，將 cloud-check 與 Apify 排程指向新版 Actor build，再部署新版 cloud-check Edge Function 與網站。確認雲端查價可用後，在**家用電腦**從 `.env.example` 複製一份 `.env.home`，填入 Supabase 與寄信設定。要讓家機實際寄信，設定 `EMAIL_MODE=send` 及與雲端相同的寄信服務。在家用電腦的專案目錄執行 `docker compose up -d --build`。可用 `docker compose logs home-worker` 查看領取與完成紀錄。

## 票價來源與限制

2026-09-25 的實測找到 https://api-book.tigerairtw.com/graphql 的 appFlightSearchResult，
內含 ADT 的 discountedTotalAmount、taxAmount、可售座位與票種。建立搜尋需要等待室及驗證 token，
目前使用隔離瀏覽器自動走官方流程；不硬編 token，也不宣稱支援未驗證的純 HTTP API。
不使用 HTML 正則抓價格，不重播其他使用者的 session。

監控只處理 TWD、1–9 位成人與直飛 tigerLight。比較口徑及航線／日期／人數有指紋，
設定改變後不會沿用不同條件的歷史。回程必須晚於去程抵達。官網未來更改 API 時需更新 parser，
雲端 IP 的驗證行為也需在部署後測試。查價與真實結帳價格可能不同。

[完整部署步驟](docs/DEPLOYMENT.md) · [測試結果與修正紀錄](docs/TEST-RESULTS.md)

## 主要檔案

~~~text
src/providers/tigerair.ts         正常瀏覽器查詢與 GraphQL 攔截
src/providers/tigerair-parser.ts  嚴格票價驗證與最低可售組合
src/services/price.service.ts     查價、持久化、通知與執行鎖
src/services/alert.service.ts     價格規則（純函式）
src/services/email.service.ts     Resend API 與通知預覽
src/db/local.repository.ts        本地原子寫入與檔案鎖
src/db/price.repository.ts        Supabase 倉儲
src/db/schema.sql                 可重跑的 schema／migration／RPC
src/db/seed.sql                   可修改的監控範例
src/db/keepalive.sql              heartbeat()：公開的資料庫健康檢查，不開放業務資料
tests/                           票價、告警、儲存、寄信、資料庫測試
Dockerfile                       Cloud Run Job 映像
.github/workflows/               CI 與可選排程
~~~
