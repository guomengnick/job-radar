// The popup only asks; background.js does the work, since the popup closes
// when the new window opens.

// listLabel names a group when the jobs come from a collected list page,
// which the digest never lists.
const GROUPS = [
  { id: "digest", label: "日報有列的（遠端、台中）", listLabel: "遠端、台中，符合規則" },
  { id: "linkedin", label: "LinkedIn 日報有列的" },
  { id: "elsewhere", label: "台中以外、非遠端" },
  { id: "excluded", label: "被規則排除的（職稱、薪資）" },
];
const GAP_SECONDS = 4; // openGap() in background.js: 3 to 5 seconds
const ROUND_SIZE = 25; // as in background.js
const ROUND_GAP_MINUTES = 5;
const MAX_DAYS_BACK = 13; // the endpoint allows 14 days

const day = document.getElementById("day");
const groups = document.getElementById("groups");
const openButton = document.getElementById("open");
const status = document.getElementById("status");
let jobs = [];
let fromList = false; // the jobs came from 收這頁的職缺, not the 配對信

function isoDay(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function say(text, error = false) {
  status.textContent = text;
  status.className = error ? "error" : "";
}

function selectedURLs() {
  const ticked = new Set(GROUPS.filter((g) => document.getElementById("g-" + g.id)?.checked).map((g) => g.id));
  return jobs.filter((j) => ticked.has(j.group)).map((j) => j.url);
}

function updateButton() {
  const n = selectedURLs().length;
  openButton.disabled = n === 0;
  if (n === 0) {
    openButton.textContent = "開啟";
  } else if (fromList) {
    // Each round: opening the tabs, about half a minute to load and send,
    // then the gap before the next one.
    const rounds = Math.ceil(n / ROUND_SIZE);
    const minutes = Math.ceil((n * GAP_SECONDS + rounds * 30) / 60 + (rounds - 1) * ROUND_GAP_MINUTES);
    openButton.textContent = `分 ${rounds} 輪開啟並送評分（${n} 個，約 ${minutes} 分鐘）`;
  } else {
    openButton.textContent = `開啟 ${n} 個分頁（約 ${Math.ceil(n * GAP_SECONDS)} 秒）`;
  }
}

function render() {
  groups.replaceChildren();
  for (const g of GROUPS) {
    const count = jobs.filter((j) => j.group === g.id).length;
    const row = document.createElement("label");
    row.className = "group";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = "g-" + g.id;
    // From a list page only the jobs that passed are ticked: a first
    // collection can leave hundreds outside Taichung or excluded.
    box.checked = count > 0 && (!fromList || g.id === "digest");
    box.disabled = count === 0;
    box.addEventListener("change", updateButton);
    const name = document.createElement("div");
    name.textContent = (fromList && g.listLabel) || g.label;
    const n = document.createElement("span");
    n.textContent = String(count);
    row.append(box, name, n);
    groups.append(row);
  }
  updateButton();
}

async function load() {
  jobs = [];
  fromList = false;
  document.getElementById("open-title").textContent = "開啟 104 配對信的職缺";
  render();
  say("讀取中…");
  // Midnight on the chosen day in this computer's time zone.
  const since = new Date(day.value + "T00:00:00").toISOString();
  const res = await chrome.runtime.sendMessage({ type: "list", since });
  if (!res || res.error) {
    say("讀取失敗：" + (res ? res.error : "沒有回應"), true);
    return;
  }
  jobs = res.jobs || [];
  render();
  say(jobs.length === 0 ? "這段時間沒有新的職缺。" : "");
}

const batchButton = document.getElementById("batch");
const batchStatus = document.getElementById("batch-status");

async function countJobTabs() {
  const tabs = await chrome.tabs.query({ url: ["https://www.104.com.tw/job/*", "https://www.linkedin.com/jobs/view/*"] });
  batchButton.disabled = tabs.length === 0;
  batchButton.textContent = tabs.length === 0 ? "沒有開著的職缺頁" : `送出開著的職缺頁（${tabs.length} 頁）`;
}

batchButton.addEventListener("click", async () => {
  batchButton.disabled = true;
  batchStatus.className = "hint";
  batchStatus.textContent = "讀取分頁並送出中…";
  const r = await chrome.runtime.sendMessage({ type: "batch" });
  if (!r || r.error) {
    batchStatus.className = "hint error";
    batchStatus.textContent = "送出失敗：" + (r ? r.error : "沒有回應");
    batchButton.disabled = false;
    return;
  }
  batchStatus.textContent = `收到 ${r.received} 頁：送 AI 評分 ${r.submitted}｜規則排除 ${r.excluded}｜略過 ${r.skipped}。分頁可以關了，總表會傳到 Telegram。`;
});

const collectButton = document.getElementById("collect");
const collectStatus = document.getElementById("collect-status");

collectButton.addEventListener("click", async () => {
  collectButton.disabled = true;
  collectStatus.className = "hint";
  collectStatus.textContent = "讀取這一頁並比對中…";
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const r = await chrome.runtime.sendMessage({ type: "collect", tabId: tab.id });
  collectButton.disabled = false;
  if (!r || r.error) {
    collectStatus.className = "hint error";
    collectStatus.textContent = "失敗：" + (r ? r.error : "沒有回應");
    return;
  }
  const todo = r.jobs || [];
  collectStatus.textContent = `這頁 ${r.received} 個：處理過 ${r.known}，待開 ${todo.length}` +
    (todo.length ? `（新出現 ${r.new}、之前收了還沒開 ${r.waiting}）。按下面的按鈕才算處理，沒勾的那幾組也會算處理過。` : "。");
  // The list below now shows this page's jobs to open instead of the 配對信's.
  jobs = todo;
  fromList = true;
  document.getElementById("open-title").textContent = "開啟這頁新的職缺";
  render();
  say("");
});

document.getElementById("clip").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await chrome.runtime.sendMessage({ type: "clip", tabId: tab.id });
  window.close();
});

openButton.addEventListener("click", async () => {
  const urls = selectedURLs();
  openButton.disabled = true;
  if (fromList) {
    // The unticked ones are passed over: reported done so they do not
    // come back with the next collection.
    const chosen = new Set(urls);
    const skipped = jobs.filter((j) => !chosen.has(j.url)).map((j) => (j.url.match(/\/job\/([0-9a-z]+)/) || [])[1]).filter(Boolean);
    const r = await chrome.runtime.sendMessage({ type: "rounds", urls, skipped });
    if (!r || r.error) {
      say("開始失敗：" + (r ? r.error : "沒有回應"), true);
      openButton.disabled = false;
      return;
    }
    say(`開始了：${r.total} 個分 ${r.rounds} 輪。這個小視窗可以關掉，做完或停止時會跳通知。`);
    return;
  }
  say(`開始開啟 ${urls.length} 個分頁，圖示上的數字是還剩幾個。`);
  await chrome.runtime.sendMessage({ type: "open", urls });
});

// The rounds in progress, from the state background.js keeps in storage.
async function showRounds() {
  const { rounds: state } = await chrome.storage.local.get("rounds");
  document.getElementById("rounds").hidden = !state;
  if (!state) return;
  const round = Math.floor(state.done / ROUND_SIZE) + 1;
  const when = state.next ? `下一輪 ${new Date(state.next).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" })} 開始` : "這一輪進行中";
  document.getElementById("rounds-status").textContent =
    `分輪開啟：第 ${round}/${state.rounds} 輪，${when}；已送 ${state.done}、剩 ${state.queue.length} 個。`;
}

document.getElementById("rounds-stop").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "rounds-stop" });
  showRounds();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.rounds) showRounds();
});
showRounds();

document.getElementById("settings").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

// The two versions: this extension's, and the server commit the last reply
// named (refreshed by the job list this popup loads on opening).
async function showVersions() {
  const { server } = await chrome.storage.local.get("server");
  const seen = server ? `伺服器 ${server.commit}` : "伺服器版本還不知道";
  document.getElementById("versions").textContent = `擴充功能 ${chrome.runtime.getManifest().version}｜${seen}`;
}

const today = new Date();
day.value = day.max = isoDay(today);
day.min = isoDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() - MAX_DAYS_BACK));
day.addEventListener("change", () => day.value && load());
load().finally(showVersions);
countJobTabs();
