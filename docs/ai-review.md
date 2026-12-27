# 訂單、付款、運費與購物車審查

基準為 `main` 的 `37d15be` 與本機工作樹。由 Codex 子代理依專案的 `security_reviewer`、`code_reviewer` 規則進行唯讀審查，再由 `test_runner` 執行測試。以下五項來自靜態檢查，未新增測試或修改程式。建議優先處理付款驗證、購物車數量與免運計費。

## 修正結果

原先五項與回歸測試發現的第六項均已修正。下方保留初次審查時的行為與測試紀錄。

- 付款成功前強制驗證簽章，補測缺漏、空值及交易編號不符。查款完成後重讀訂單，並驗證兩次查詢逆序完成時仍顯示已付款。
- 購物車更新共用正整數驗證，無效值回傳 400 且數量不變。合併時依最新庫存下修，零庫存移除品項。
- 基本運費門檻改為含 1,500 元，恢復跳過的單元測試，補測兩種配送在門檻前、中、後的附加費與總額。
- **第六項（高優先）** 初次審查漏看[明細路由](../src/routes/orderRoutes.js#L351)只依訂單 ID 查詢。新增跨會員測試時收到 200，已改用 findOrderForUser。現在跨會員讀取明細與查款均回傳 404、NOT_FOUND、data 為 null，且不呼叫金流服務。

修正後使用隔離 SQLite 重跑，兩組退出碼均為 0。回歸案例見[整合測試](../tests/integration/order-checkout.integration.test.js#L421)。

| 指令 | 通過 | 失敗 | 跳過 |
| --- | ---: | ---: | ---: |
| `npm run test:unit` | 55 | 0 | 0 |
| `npm run test:integration` | 21 | 0 | 0 |

## 初次審查發現（修正前）

### 1. 高優先｜付款查詢未強制驗證簽章

依 [付款規格](FEATURES.md#L380)，確認已付款前須驗證簽章、交易編號與金額。[付款服務](../src/services/paymentService.js#L15) 只在 CheckMacValue 有值時驗證。若已付款回應缺少簽章或簽章為空字串，交易編號和金額相符時，[查款路由](../src/routes/orderRoutes.js#L520) 仍會將訂單改為 paid。

建議將缺漏或空值視為驗證失敗。[整合測試](../tests/integration/order-checkout.integration.test.js#L421) 已涵蓋簽章錯誤、金額不符，應再分別測試缺少簽章、空簽章及交易編號不符，確認回傳 500、`ECPAY_QUERY_ERROR`、`data: null`，且資料庫維持 pending。

### 2. 高優先｜更新購物車允許非正整數進入寫入流程

[PATCH](../src/routes/cartRoutes.js#L296) 用 Number 轉型，只排除 NaN 與超庫存值。[資料表](../src/database.js#L48) 的正值限制會拒絕零和負數，導致資料庫錯誤，未依[規格](FEATURES.md#L191) 回傳 400。正小數則能通過限制，進入[訂單快照與庫存扣減](../src/services/orderService.js#L103)。

建議與 POST 共用 parsePositiveInteger。[購物車測試](../tests/cart.test.js#L46) 的 PATCH 只測正常更新，第 100 行的非整數案例針對 POST。補測 PATCH 的小數、零、負數、布林與陣列，確認 400、`VALIDATION_ERROR` 且原數量不變。

### 3. 高優先｜剛滿 NT$1,500 仍被收取基本運費

[規格](FEATURES.md#L232) 與[結帳預覽](../public/js/pages/checkout.js#L28) 包含門檻值，[後端](../src/utils/shipping.js#L40) 卻只在小計大於 1,500 時免運。剛好 1,500 元且無附加費時，前端顯示 1,500 元，宅配訂單會記為 1,620 元，超商訂單會記為 1,560 元。

建議統一使用大於等於，恢復[被跳過的門檻測試](../tests/shipping.test.js#L29)。兩種配送都應測 1,499、1,500、1,501 元，並核對訂單總額及偏遠、急件附加費仍照收。

### 4. 中優先｜登入合併無法下修超過現有庫存的會員品項

[合併邏輯](../src/routes/authRoutes.js#L32) 算出庫存上限後，只在數量增加時更新。例如會員原有 5 件、訪客有同商品 1 件、現貨降至 2 件，合併後仍保留 5 件，結帳會因庫存不足失敗。庫存降至零時也未移除既有會員品項，與[合併規格](FEATURES.md#L66) 不符。

建議合併時同步下修數量，零庫存時移除同商品。擴充[登入合併測試](../tests/cart.test.js#L113)，驗證上述兩種情況與訪客購物車清空結果。

### 5. 中優先｜並行查款可能回傳過期的訂單狀態

[查款路由](../src/routes/orderRoutes.js#L518) 等待綠界回應後，未付款分支沿用等待前的訂單。若兩次查詢重疊，先完成的請求已寫入 paid，較晚回來的未付款結果仍會回傳 pending。此情況影響 API 顯示，資料庫狀態沒有倒退。

建議回應前重讀訂單，讓訊息與最新狀態一致。在[查款整合測試](../tests/integration/order-checkout.integration.test.js#L363) 控制兩次模擬回應的完成順序，確認較晚的回應與資料庫均為 paid。

## 訂單與測試覆蓋

- [訂單服務](../src/services/orderService.js#L86) 在同一交易內建立訂單、寫入品項快照、扣庫存並清空購物車。[整合測試](../tests/integration/order-checkout.integration.test.js#L252) 涵蓋庫存不足與寫入途中失敗的回滾。
- [訂單路由](../src/routes/orderRoutes.js#L22) 要求 JWT，[會員訂單查詢](../src/services/orderService.js#L25) 同時比對訂單與會員 ID。建議補測另一位會員查詢訂單明細與付款狀態均回傳 404，且不發出金流查詢。
- 本機歷史只有初始提交，工作樹沒有測試差異。可確認免運案例標有 it.skip，無法據此判定過去有無刪除測試或放寬斷言。

## 初次測試執行結果（修正前）

使用記憶體 SQLite。初次執行因沙箱阻擋 Supertest 監聽而遇到 `listen EPERM`，取得權限後依序重跑，結果如下。

| 指令 | 通過 | 失敗 | 跳過 | 退出碼 |
| --- | ---: | ---: | ---: | ---: |
| `npm run test:unit` | 54 | 0 | 1 | 0 |
| `npm run test:integration` | 10 | 0 | 0 | 0 |

唯一跳過的是第 3 項的免運門檻案例。其餘列出的邊界情境尚未由本次測試驗證。未執行 E2E 或驗收測試。
