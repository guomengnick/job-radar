// 送到雷達: the popup's two buttons end up here, because the popup closes as
// soon as it loses focus while this worker keeps running.
//
// - clip: read the text of the page the user has open and send it to the
//   job-radar endpoint (POST /). The result arrives on Telegram; the badge
//   shows the score, "…" while waiting, or "✗" on failure.
// - list / open: ask the endpoint for the alert jobs (GET /jobs: 104's, and
//   the LinkedIn ones the digest lists) and open the ones the user ticked,
//   one tab at a time, in a new window.
// - batch: read every open 104 or LinkedIn job tab and send them all (POST
//   /batch); the model judges them as one batch and the summary arrives on
//   Telegram.
//
// - collect: read the job cards of the 104 list page the user has open (a
//   配對信's 更多 list or a search result) and post them (POST /collect);
//   the reply holds the ones the radar has not handled, for the popup to
//   open.
// - rounds: open the collected jobs ROUND_SIZE at a time; when a round's
//   tabs have loaded, send them as one batch (POST /batch), report them
//   done (POST /collect/done) and close them; the next round starts
//   ROUND_GAP_MINUTES later on a Chrome alarm, so one click works through
//   a list of hundreds. It stops at 104's block page.
// - applied: done.js saw 104's 應徵成功 page; the application is recorded
//   (POST /applied) for the weekly report.
// - morning: at the time set on the options page (09:00 by default) a
//   notification says how many new jobs the digest listed; clicking it
//   opens them as the popup's button does.
//
// Pages are read only when the user presses a button: the current tab
// (activeTab), or the open 104 and LinkedIn job tabs (the www.104.com.tw and
// www.linkedin.com permissions).
// Tabs are opened only from a click on the popup's button or the morning
// notification, never in the background.

// `make extension-config` writes config.local.js with the endpoint and
// secret, so a fresh install works without visiting the options page.
try {
  importScripts("config.local.js");
} catch (e) {
  // No local config: the options page is the only source.
}

// The pause between two new tabs: 3 to 5 seconds, a different one each time
// (the user's choice, 2026-11-04). 20 pages take about a minute and a half.
const OPEN_GAP_MIN_MS = 3000;
const OPEN_GAP_SPREAD_MS = 2000;
const openGap = () => OPEN_GAP_MIN_MS + Math.random() * OPEN_GAP_SPREAD_MS;
const JOB_URL = /^https:\/\/(?:www\.104\.com\.tw\/job\/[0-9a-z]+|www\.linkedin\.com\/jobs\/view\/\d+\/?)$/;
const JOB_TABS = ["https://www.104.com.tw/job/*", "https://www.linkedin.com/jobs/view/*"];
// The model reads at most this much of a page (assess.MaxPageRunes), and one
// request must stay under the endpoint's 5 MB.
const PAGE_CHARS = 20000;
const BATCH_BYTES = 4 << 20;

async function settings() {
  const saved = await chrome.storage.local.get(["endpoint", "secret"]);
  const defaults = self.RADAR_DEFAULTS || {};
  return {
    endpoint: saved.endpoint || defaults.endpoint,
    secret: saved.secret || defaults.secret,
  };
}

// Only the extension's own pages (the popup, the options page) may send
// these messages, with one exception: done.js on 104's 應徵成功 page may
// report that application, and only that. Anything else from a web page is
// ignored; there is no externally_connectable.
const DONE_PAGE = "https://www.104.com.tw/job/apply/done/";
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (!(sender.url || "").startsWith(chrome.runtime.getURL(""))) {
    if ((sender.url || "").startsWith(DONE_PAGE) && msg && msg.type === "applied") {
      reportApplied(msg).then(sendResponse, (err) => sendResponse({ error: err.message }));
      return true;
    }
    return false;
  }
  switch (msg && msg.type) {
    case "clip":
      clipTab(msg.tabId);
      sendResponse({ ok: true });
      return false;
    case "list":
      listJobs(msg.since).then(sendResponse, (err) => sendResponse({ error: err.message }));
      return true; // answers later
    case "open":
      openJobs(msg.urls).catch((err) => console.error("開啟職缺失敗", err));
      sendResponse({ ok: true });
      return false;
    case "collect":
      collectTab(msg.tabId).then(sendResponse, (err) => sendResponse({ error: err.message }));
      return true;
    case "rounds":
      startRounds(msg.urls, msg.skipped).then(sendResponse, (err) => sendResponse({ error: err.message }));
      return true;
    case "rounds-stop":
      stopRounds("你按了停止").then(sendResponse, (err) => sendResponse({ error: err.message }));
      return true;
    case "batch":
      sendBatch().then(sendResponse, (err) => sendResponse({ error: err.message }));
      return true;
    case "morning-test":
      morningNotice(true).then(sendResponse, (err) => sendResponse({ error: err.message }));
      return true;
  }
  return false;
});

// call sends one request to the endpoint with the secret and this
// extension's version, and returns the decoded JSON reply. The server names
// its commit in x-radar-server; the popup shows the last one seen. A 426
// means this extension is older than the server accepts.
async function call(path, init = {}) {
  const { endpoint, secret } = await settings();
  if (!endpoint || !secret) {
    chrome.runtime.openOptionsPage();
    throw new Error("請先在設定頁填好接收網址和密鑰");
  }
  const res = await fetch(new URL(path, endpoint), {
    ...init,
    headers: { ...init.headers, "x-radar-secret": secret, "x-radar-client": chrome.runtime.getManifest().version },
  });
  const server = res.headers.get("x-radar-server");
  if (server) await chrome.storage.local.set({ server: { commit: server, seen: new Date().toISOString() } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status} ${body.error || ""}`.trim());
  return body;
}

async function clipTab(tabId) {
  await badge(tabId, "…", "#757575");
  try {
    const [{ result: page }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: readPage,
    });
    const body = await call("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(page),
    });
    await badge(tabId, String(body.score), body.score >= 75 ? "#2e7d32" : body.score >= 55 ? "#f9a825" : "#c62828");
  } catch (err) {
    console.error("送到雷達失敗", err);
    await badge(tabId, "✗", "#c62828");
  }
}

// A 104 page with a list of jobs: any page on a 104 host but a job's own
// page, whose "similar jobs" links are not a list the user chose.
const LIST_PAGE = /^https:\/\/(?:www|pda)\.104\.com\.tw\/(?!job\/)/;

// collectTab reads the job cards of the open list page and sends them. Only
// what the page has loaded is read: the user scrolls to the end first.
async function collectTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!LIST_PAGE.test(tab.url || "")) throw new Error("請在 104 的配對清單（信裡的「更多」）或搜尋結果頁按");
  const [{ result: cards }] = await chrome.scripting.executeScript({ target: { tabId }, func: readCards });
  if (cards.length === 0) throw new Error("這頁沒有找到職缺連結");
  return call("/collect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cards }),
  });
}

// Runs inside the page; self-contained, as readPage. Each job is a link to
// /job/<code>; its card is the largest element around the link that holds
// no other job's link. The layout of the list is not assumed beyond that:
// the server reads the place and pay out of the card's text.
function readCards() {
  const code = (a) => (a.href.match(/^https:\/\/[a-z]+\.104\.com\.tw\/job\/([0-9a-z]+)(?:[?#]|$)/) || [])[1];
  const firstLine = (a) => (a.innerText.trim().split("\n")[0] || "").trim();
  const codesIn = (el) => new Set([...el.querySelectorAll("a[href]")].map(code).filter(Boolean));
  const byCode = new Map();
  for (const a of document.querySelectorAll("a[href]")) {
    const c = code(a);
    if (!c) continue;
    // The first link with text names the job; a logo link has none.
    const seen = byCode.get(c);
    if (seen) {
      if (!seen.title) seen.title = firstLine(a).slice(0, 200);
      continue;
    }
    let card = a;
    while (card.parentElement && card.parentElement !== document.body && codesIn(card.parentElement).size === 1) {
      card = card.parentElement;
    }
    const company = card.querySelector('a[href*="104.com.tw/company/"]');
    byCode.set(c, {
      code: c,
      title: firstLine(a).slice(0, 200),
      company: company ? company.innerText.trim().slice(0, 120) : "",
      text: card.innerText.replace(/\n{2,}/g, "\n").slice(0, 500),
    });
    if (byCode.size >= 1000) break;
  }
  return [...byCode.values()];
}

// Rounds. The user's choice (2026-12-11): 20 to 30 jobs at a time, five
// minutes apart, all from one click. popup.js shows the same numbers.
const ROUND_SIZE = 25;
const ROUND_GAP_MINUTES = 5;
const ROUNDS = "rounds"; // the alarm, and the key of the state in storage
// How long a round's tabs may take to load after the last one opened; a
// tab still loading then is sent with no text, as the batch button does.
const LOAD_WAIT_MS = 60000;
// 104's own block page (「為了保護您的帳號安全，這次的瀏覽先暫停囉…104 不支援以
// 自動化工具使用網站」, seen 2026-12-10) and Cloudflare's challenge pages.
const BLOCKED = /這次的瀏覽先暫停|不支援以自動化工具|Just a moment|Attention Required/;
const jobCodeOf = (url) => (url.match(/^https:\/\/www\.104\.com\.tw\/job\/([0-9a-z]+)/) || [])[1];

let rounding = false;

// The state lives in storage, not in this worker, which Chrome stops when
// idle: { queue: the URLs not yet sent, total, done, rounds, next }.
async function roundsState() {
  const { [ROUNDS]: state } = await chrome.storage.local.get(ROUNDS);
  return state;
}

// startRounds reports the jobs the user left unticked as done (passed
// over), saves the queue and starts the first round without waiting for it.
async function startRounds(urls, skipped) {
  const queue = (urls || []).filter((u) => jobCodeOf(u));
  if (await roundsState()) throw new Error("上一次的分輪開啟還沒結束，要重來請先按停止");
  if (queue.length === 0) throw new Error("沒有要開的職缺");
  const passed = (skipped || []).filter((c) => /^[0-9a-z]{1,20}$/.test(c));
  if (passed.length > 0) {
    await call("/collect/done", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ codes: passed }),
    });
  }
  const state = { queue, total: queue.length, done: 0, rounds: Math.ceil(queue.length / ROUND_SIZE), next: null };
  await chrome.storage.local.set({ [ROUNDS]: state });
  runRound();
  return { rounds: state.rounds, total: state.total };
}

// runRound opens the next ROUND_SIZE jobs in a window of their own, which
// does not take the focus, waits for them to load and reads them. At
// 104's block page it stops and leaves the window open. Otherwise it sends
// the pages as one batch, reports them done, closes the window and sets
// the alarm for the next round. A job is reported done only after its
// page was sent: whatever an error or a stop leaves in the queue is still
// waiting on the server, and the next collection lists it again.
async function runRound() {
  if (rounding) return;
  rounding = true;
  try {
    const state = await roundsState();
    if (!state || state.queue.length === 0) return;
    const urls = state.queue.slice(0, ROUND_SIZE);
    await chrome.storage.local.set({ [ROUNDS]: { ...state, next: null } });
    await chrome.action.setBadgeBackgroundColor({ color: "#1565c0" });
    await chrome.action.setBadgeText({ text: String(state.queue.length) });
    const win = await chrome.windows.create({ url: urls[0], focused: false });
    const tabIds = [win.tabs[0].id];
    for (let i = 1; i < urls.length; i++) {
      await new Promise((r) => setTimeout(r, openGap()));
      if (!(await roundsState())) return; // stopped: leave what is open
      const tab = await chrome.tabs.create({ windowId: win.id, url: urls[i], active: false });
      tabIds.push(tab.id);
      await chrome.action.setBadgeText({ text: String(state.queue.length - i) });
    }
    const pages = await readTabs(await waitLoaded(tabIds));
    if (pages.some((p) => BLOCKED.test(p.title + "\n" + p.text.slice(0, 3000)))) {
      await stopRounds("104 出現「這次的瀏覽先暫停」的頁面，這一輪的分頁留著給你看");
      return;
    }
    if (!(await roundsState())) return;
    const sent = await postPages(pages);
    await call("/collect/done", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ codes: urls.map(jobCodeOf) }),
    });
    await chrome.windows.remove(win.id).catch(() => {});
    const now = await roundsState();
    if (!now) return; // stopped while this round was being sent
    const left = now.queue.slice(urls.length);
    if (left.length === 0) {
      await chrome.storage.local.remove(ROUNDS);
      await chrome.action.setBadgeText({ text: "" });
      await notifyRounds(`📡 ${now.total} 個職缺都送評分了`, `分 ${now.rounds} 輪送出，總表會一輪一則傳到 Telegram。最後一輪：送 AI ${sent.submitted}、規則排除 ${sent.excluded}、略過 ${sent.skipped}。`);
      return;
    }
    const next = new Date(Date.now() + ROUND_GAP_MINUTES * 60000);
    await chrome.storage.local.set({ [ROUNDS]: { ...now, queue: left, done: now.done + urls.length, next: next.toISOString() } });
    await chrome.action.setBadgeText({ text: String(left.length) });
    await chrome.alarms.create(ROUNDS, { when: next.getTime() });
  } catch (err) {
    console.error("分輪開啟失敗", err);
    await stopRounds("出錯了：" + err.message);
  } finally {
    rounding = false;
  }
}

// waitLoaded waits until every tab has loaded or LOAD_WAIT_MS has passed,
// and returns the tabs still open. Each tabs call keeps this worker alive.
async function waitLoaded(tabIds) {
  const until = Date.now() + LOAD_WAIT_MS;
  for (;;) {
    const tabs = (await Promise.all(tabIds.map((id) => chrome.tabs.get(id).catch(() => null)))).filter(Boolean);
    if (tabs.every((t) => t.status === "complete") || Date.now() > until) return tabs;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// stopRounds ends the rounds: the alarm, the saved queue and the badge.
// Open tabs stay open.
async function stopRounds(reason) {
  const state = await roundsState();
  await chrome.alarms.clear(ROUNDS);
  await chrome.storage.local.remove(ROUNDS);
  await chrome.action.setBadgeText({ text: "" });
  if (!state) return { stopped: false };
  await notifyRounds("📡 分輪開啟已停止", `${reason}。還沒送的 ${state.queue.length} 個，下次在同一頁按「收這頁的職缺」會再列出來。`);
  return { stopped: true, left: state.queue.length };
}

async function notifyRounds(title, message) {
  await chrome.notifications.create(ROUNDS + "-" + Date.now(), { type: "basic", iconUrl: "icon128.png", title, message });
}

// After Chrome restarts, Chrome may have dropped the alarm: a saved queue
// gets one a minute later. A round cut off by the restart runs again whole.
async function resumeRounds() {
  if ((await roundsState()) && !(await chrome.alarms.get(ROUNDS))) {
    await chrome.alarms.create(ROUNDS, { delayInMinutes: 1 });
  }
}

// reportApplied tells the radar about an application 104 confirmed.
async function reportApplied({ code, title, company }) {
  if (!/^[0-9a-z]{1,20}$/.test(code || "")) throw new Error("not a 104 job");
  return call("/applied", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, title: String(title || "").slice(0, 200), company: String(company || "").slice(0, 120) }),
  });
}

async function listJobs(since) {
  return call("/jobs?since=" + encodeURIComponent(since));
}

let opening = false;

// openJobs opens the first job in a new window and the rest as background
// tabs there, one every openGap(). The badge counts down what is left.
// Each tabs call also keeps this worker alive while it waits.
async function openJobs(urls) {
  const list = (urls || []).filter((u) => JOB_URL.test(u));
  if (opening || list.length === 0) return;
  opening = true;
  try {
    await chrome.action.setBadgeBackgroundColor({ color: "#1565c0" });
    const win = await chrome.windows.create({ url: list[0], focused: true });
    for (let i = 1; i < list.length; i++) {
      await chrome.action.setBadgeText({ text: String(list.length - i) });
      await new Promise((r) => setTimeout(r, openGap()));
      await chrome.tabs.create({ windowId: win.id, url: list[i], active: false });
    }
  } finally {
    opening = false;
    await chrome.action.setBadgeText({ text: "" });
  }
}

let sending = false;

// sendBatch reads every open 104 job tab and posts the pages. Pages are
// split into requests of at most BATCH_BYTES; each request is its own
// batch.
async function sendBatch() {
  if (sending) throw new Error("上一批還在送");
  sending = true;
  await chrome.action.setBadgeBackgroundColor({ color: "#757575" });
  await chrome.action.setBadgeText({ text: "…" });
  try {
    const tabs = await chrome.tabs.query({ url: JOB_TABS });
    if (tabs.length === 0) throw new Error("沒有開著的 104 或 LinkedIn 職缺頁");
    const total = await postPages(await readTabs(tabs));
    await chrome.action.setBadgeBackgroundColor({ color: "#2e7d32" });
    await chrome.action.setBadgeText({ text: String(total.received) });
    return total;
  } catch (err) {
    await chrome.action.setBadgeBackgroundColor({ color: "#c62828" });
    await chrome.action.setBadgeText({ text: "✗" });
    throw err;
  } finally {
    sending = false;
  }
}

// readTabs reads job tabs. A tab that is still loading or was unloaded by
// Chrome is sent with no text, so the summary lists it instead of dropping
// it.
async function readTabs(tabs) {
  const pages = [];
  for (const tab of tabs) {
    let page = { url: tab.url, title: tab.title || "", text: "" };
    if (!tab.discarded && tab.status === "complete") {
      try {
        const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage });
        page = { ...result, text: result.text.slice(0, PAGE_CHARS) };
      } catch (err) {
        console.warn("讀不到分頁", tab.url, err);
      }
    }
    pages.push(page);
  }
  return pages;
}

// postPages sends pages to POST /batch and adds up the replies.
async function postPages(pages) {
  const total = { received: 0, submitted: 0, excluded: 0, skipped: 0, requests: 0 };
  for (const chunk of chunks(pages)) {
    const r = await call("/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pages: chunk }),
    });
    for (const k of ["received", "submitted", "excluded", "skipped"]) total[k] += r[k] || 0;
    total.requests++;
  }
  return total;
}

function chunks(pages) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const p of pages) {
    const n = new Blob([JSON.stringify(p)]).size;
    if (cur.length > 0 && size + n > BATCH_BYTES) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(p);
    size += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

// Runs inside the page. It must be self-contained: Chrome serializes it.
// main holds the posting on most job sites; the whole body is the fallback
// when there is no main or it holds little text.
function readPage() {
  const main = document.querySelector("main");
  const text = (main && main.innerText.length > 500 ? main : document.body).innerText;
  return {
    url: location.href,
    title: document.title,
    text: text.replace(/\n{3,}/g, "\n\n").slice(0, 60000),
  };
}

async function badge(tabId, text, color) {
  await chrome.action.setBadgeBackgroundColor({ tabId, color });
  await chrome.action.setBadgeText({ tabId, text });
}

// Morning reminder. A Chrome alarm fires at the set time every day; if
// Chrome was closed then, the notice comes when Chrome starts later that
// day. The jobs are those first seen since the previous notice. Nothing
// opens until the notification is clicked.
const MORNING = "morning";
const DAY_MS = 24 * 60 * 60 * 1000;

async function morningSettings() {
  const { morning } = await chrome.storage.local.get("morning");
  return { on: true, time: "09:00", ...morning };
}

// todayAt is today's date at "HH:MM" in this computer's time zone.
function todayAt(time) {
  const [h, m] = time.split(":").map(Number);
  const d = new Date();
  d.setHours(h, m, 0, 0);
  return d;
}

async function scheduleMorning() {
  const m = await morningSettings();
  await chrome.alarms.clear(MORNING);
  if (!m.on) return;
  const next = todayAt(m.time);
  if (next <= new Date()) next.setDate(next.getDate() + 1);
  await chrome.alarms.create(MORNING, { when: next.getTime(), periodInMinutes: 24 * 60 });
}

// catchUp shows today's notice when Chrome starts after the set time and
// it has not been shown today.
async function catchUp() {
  const m = await morningSettings();
  const { morningShown } = await chrome.storage.local.get("morningShown");
  if (m.on && new Date() >= todayAt(m.time) && morningShown !== new Date().toDateString()) {
    await morningNotice(false);
  }
}

// morningNotice lists the new 104 jobs and shows the notification. test
// (from the options page) shows it even if today's was shown, and does not
// move the starting point for tomorrow.
async function morningNotice(test) {
  const today = new Date().toDateString();
  const { morningShown, morningSince } = await chrome.storage.local.get(["morningShown", "morningSince"]);
  if (!test && morningShown === today) return { shown: false };
  // The endpoint lists at most 14 days back.
  const oldest = Date.now() - 13 * DAY_MS;
  const since = new Date(test ? Date.now() - DAY_MS : Math.max(Date.parse(morningSince || "") || Date.now() - DAY_MS, oldest)).toISOString();
  const now = new Date().toISOString();
  let body;
  try {
    body = await listJobs(since);
  } catch (err) {
    await notify("📡 早上的職缺清單讀取失敗", err.message, false);
    throw err;
  }
  if (!test) await chrome.storage.local.set({ morningShown: today, morningSince: now });
  const jobs = body.jobs || [];
  const count = (g) => jobs.filter((j) => j.group === g).length;
  const urls = jobs.filter((j) => j.group === "digest" || j.group === "linkedin").map((j) => j.url);
  await chrome.storage.local.set({ morningURLs: urls });
  if (urls.length === 0) {
    await notify("📡 今天沒有新的職缺", `台中以外 ${count("elsewhere")}、規則排除 ${count("excluded")} 在小視窗裡可以看。`, false);
  } else {
    await notify(
      `📡 ${urls.length} 個新的職缺（104、LinkedIn）`,
      `按一下開啟（每 3～5 秒一個，約 ${Math.ceil(urls.length * 4)} 秒）。台中以外 ${count("elsewhere")}、規則排除 ${count("excluded")} 在小視窗裡。`,
      true,
    );
  }
  return { shown: true, jobs: urls.length };
}

async function notify(title, message, canOpen) {
  await chrome.notifications.clear(MORNING);
  await chrome.notifications.create(MORNING, {
    type: "basic",
    iconUrl: "icon128.png",
    title,
    message,
    buttons: canOpen ? [{ title: "開啟" }] : [],
    requireInteraction: canOpen,
  });
}

async function openMorning() {
  const { morningURLs = [] } = await chrome.storage.local.get("morningURLs");
  await chrome.notifications.clear(MORNING);
  await chrome.storage.local.remove("morningURLs");
  await openJobs(morningURLs);
}

chrome.runtime.onInstalled.addListener(() => scheduleMorning());
chrome.runtime.onStartup.addListener(() => scheduleMorning().then(catchUp));
chrome.runtime.onStartup.addListener(() => resumeRounds());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.morning) scheduleMorning();
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === MORNING) morningNotice(false).catch((err) => console.error("早上提醒失敗", err));
  if (alarm.name === ROUNDS) runRound();
});
chrome.notifications.onClicked.addListener((id) => {
  if (id === MORNING) openMorning();
});
chrome.notifications.onButtonClicked.addListener((id, button) => {
  if (id === MORNING && button === 0) openMorning();
});
