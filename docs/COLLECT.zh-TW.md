# 收這頁的職缺：從按鈕到 AWS 的每一步

這份文件寫「收這頁的職缺」和「分輪開啟並送評分」怎麼運作：按下按鈕之後，資料經過哪些檔案、哪個函式、哪個 AWS 服務。為什麼這樣設計，見 `docs/adr/README.md` 第 21、22 條。

## 為什麼需要它

104 的配對信，每組條件最多只列 15 個職缺。2026-11-10～12-10，台中後端、台中資料 AI 兩組天天剛好 15 個，但點信裡的「更多」看完整清單，分別有 259、367 個。雷達只讀信，所以其他的都沒看到。

這個功能讓使用者在自己的 Chrome 打開完整清單，按一下，把雷達還沒處理過的職缺找出來，再分輪開啟、送 AI 評分。

## 一、按下「收這頁的職缺」

```mermaid
sequenceDiagram
  actor U as 使用者
  participant P as popup.js（小視窗）
  participant W as background.js（背景）
  participant G as 104 清單頁
  participant L as Lambda job-radar-clip
  participant D as DynamoDB job-radar-jobs

  U->>G: 打開「更多」的完整清單，捲到最底
  U->>P: 按「收這頁的職缺」
  P->>W: 訊息 collect（哪一個分頁）
  W->>G: 在頁面裡執行 readCards()，讀已載入的卡片
  W->>L: POST /collect（卡片、共享密鑰）
  L->>L: serve() 檢查密鑰，交給 collect()
  L->>D: source-index 讀出處理過的職缺；逐筆查評分
  L->>D: 沒處理過的存成 104-list#代碼（待開）
  L-->>W: 處理過幾個、待開的清單（已分組）
  W-->>P: 同上
  P->>U: 列出各組，預設只勾「遠端、台中，符合規則」
```

| 步驟 | 在哪裡 | 做什麼 |
|---|---|---|
| 1 | `extension/popup.js` 的 `collectButton` | 找出目前的分頁，送訊息 `collect` 給背景 |
| 2 | `extension/background.js` 的 `collectTab()` | 確認是 104 的網址，而且不是職缺頁本身（`/job/…`） |
| 3 | 同檔的 `readCards()`，在 104 頁面裡執行 | 每個 `/job/代碼` 連結，往外找「不含別的職缺連結」最大的那一塊，當成卡片。取出代碼、職稱、公司、卡片文字（500 字內）。**不再向 104 發任何請求**，只讀畫面上已經有的 |
| 4 | `call()` | 用 `fetch` 打 Lambda 的 Function URL（公開網址），標頭帶 `x-radar-secret`（共享密鑰）和擴充功能版本 |
| 5 | AWS：Lambda `job-radar-clip`，`cmd/lambda/main.go` 的 `serve()` | 先比對密鑰，不對就回 401，什麼都不讀；再依路徑 `/collect` 交給 `collect()`。路徑不存在回 **404**：伺服器還是舊版、還沒部署，就會看到這個 |
| 6 | `internal/app/collect.go` 的 `CollectList()` | 去重複（同一頁同一代碼只算一次），然後逐一判斷（見下表） |
| 7 | 同檔的 `cardJob()` | 用正規表示式，從卡片文字讀出縣市區和薪資；卡片寫「遠端」就當遠端。接著用跟配對信一樣的規則（`alertJob()`：地點、職稱排除詞、薪資門檻）分組 |
| 8 | DynamoDB `job-radar-jobs` | 沒處理過的存成 `104-list#代碼`，狀態 `seen`（待開）。`seen` 不在 `pending-index` 裡，所以**每天的 Telegram 日報不會列出來** |
| 9 | 回到 popup | 顯示「處理過 X，待開 Y（新出現、之前收了還沒開）」，下面列出各組 |

**哪些算「處理過」**（`handledJobs()` 加上評分查詢）：

| 紀錄 | 來源 | 算處理過？ |
|---|---|---|
| `104#代碼` | 配對信裡出現過 | 是 |
| `104-applied#代碼` | 投過（應徵成功頁自動記下） | 是 |
| `assess#104#代碼` | 評過分（單頁或批次） | 是 |
| `104-list#代碼`，狀態 `notified` | 收過，而且開過送評分，或按開啟時沒勾（略過） | 是 |
| `104-list#代碼`，狀態 `seen` | 收過，但還沒開 | **否**：下次收同一頁會再列出來 |

所以只按「收這頁的職缺」不會消耗任何東西；要按下面的開啟按鈕才算處理。（1.9.0 版只要收過就當看過，小視窗關掉就找不回來，1.10.0 修正。）

## 二、按下「分 N 輪開啟並送評分」

```mermaid
sequenceDiagram
  actor U as 使用者
  participant W as background.js
  participant S as chrome.storage／alarms
  participant G as 104 職缺頁
  participant L as Lambda job-radar-clip
  participant T as Telegram

  U->>W: 按開啟（勾的組、沒勾的組）
  W->>L: POST /collect/done（沒勾的代碼：略過）
  W->>S: 存佇列（全部要開的網址）
  loop 每輪 25 個
    W->>G: 開一個不搶焦點的新視窗，每 3～5 秒一個分頁
    W->>G: 等載入（最多 60 秒），讀每一頁
    alt 有 104「這次的瀏覽先暫停」頁面
      W->>S: 清掉佇列，停止（分頁留著）
    else 正常
      W->>L: POST /batch（這一輪的頁面）
      L->>T: 收到幾頁；約一小時內傳總表
      W->>L: POST /collect/done（這一輪的代碼）
      W->>G: 關掉這一輪的視窗
      W->>S: 更新佇列，設 5 分鐘後的鬧鐘
    end
  end
  W->>U: 通知「都送評分了」
```

| 重點 | 說明 |
|---|---|
| 為什麼用 `chrome.alarms` 等 5 分鐘 | Chrome 擴充功能（MV3）的背景程式閒置約 30 秒就會被停掉，`setTimeout` 等不了 5 分鐘。鬧鐘會把它叫醒；佇列存在 `chrome.storage.local`，被停掉也不會不見 |
| 為什麼每輪自動送評分、關分頁 | 不這樣的話，200 個分頁會一直開著，Chrome 會把背景分頁卸載，卸載的分頁送出去沒有內容 |
| 什麼時候才算處理 | 這一輪的頁面送出 `/batch` 成功之後，才打 `/collect/done`。中途出錯、被擋、按停止，沒送出的還是「待開」，下次收同一頁會再列出來 |
| 遇到 104 擋人頁面 | 讀到「這次的瀏覽先暫停」或 Cloudflare 的檢查頁，就整個停下，分頁留著，跳通知。**不重試、不繞過** |
| Chrome 中途關掉 | 下次 Chrome 啟動時，如果還有佇列，一分鐘後繼續；被打斷的那一輪整輪重來 |
| Telegram | 每一輪是一個批次，各自傳「收到」和總表 |

`POST /collect/done`（`DoneCollected()`）只標記狀態為 `seen` 的 `104-list#` 紀錄，改成 `notified`（DynamoDB `UpdateItem`）。沒收過的代碼不會被寫進資料表。

## 三、AWS 權限

Lambda `job-radar-clip` 的 IAM 角色（`infra/iam.tf` 的 `clip`），這個功能用到：

| 權限 | 用在 |
|---|---|
| `dynamodb:Query`（`source-index`） | 一次讀出配對信、投遞、收過的職缺 |
| `dynamodb:GetItem` | 逐筆查評分 |
| `dynamodb:PutItem` | 存 `104-list#代碼`（條件寫入：已經有就不寫） |
| `dynamodb:UpdateItem` | `/collect/done` 改狀態（1.10.0 新增） |

## 四、改了之後怎麼上線

順序很重要：**先上伺服器，再更新擴充功能**。反過來的話，新的擴充功能會打到舊伺服器沒有的路徑，得到 HTTP 404（2026-12-11 發生過一次）。

1. PR 合併到 main（CI 跑完測試、`terraform plan` 列出 IAM 的變更）。
2. GitHub → Actions → deploy → Run workflow → Review pending deployments → 勾 production → Approve and deploy。最後一步印出每個函式跑的 commit，要對得上 main 最新的。
3. `git pull`，再到 `chrome://extensions` 重新載入「送到雷達」，小視窗最下面的版本要對得上。

## 五、出問題時看哪裡

| 現象 | 原因 | 怎麼查 |
|---|---|---|
| HTTP 404 | 伺服器還是舊版 | GitHub Actions 的 deploy 最後一次部署的 commit |
| HTTP 401 | 密鑰對不上 | 擴充功能設定頁的密鑰，與 SSM 參數 |
| HTTP 500 | 伺服器內部錯誤 | CloudWatch Logs `/aws/lambda/job-radar-clip`，搜尋 `collect` |
| 處理過的數字不對 | 某種紀錄沒算進來 | 用 AWS CLI 查 `104-list#代碼` 的 `state` |
| 分組怪怪的 | 卡片文字讀錯（104 改版） | 改 `cardJob()` 的正規表示式，加測試；開啟後的完整評分不受影響 |
| 分輪停住了 | 被擋、出錯或按了停止 | Chrome 通知的內容；小視窗的進度列 |
