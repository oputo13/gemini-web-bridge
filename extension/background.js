// Gemini Web Bridge — MV3 Service Worker (v1.3.0 安全双槽并发版)
// 职责：与本地 bridge_server.py 通信，按独立槽位池调度多个并排平铺的 gemini.google.com 窗口并发执行任务。
// 并发安全设计：
// 1. 每槽使用独立 storage.session key（slot:0 / slot:1），避免并发读改写整个数组造成互相覆盖；
// 2. 每次占槽绑定唯一 runId，释放前校验归属，防止迟到回调误清后续新任务；
// 3. pollOnce 单飞锁仅保护领单过程，不阻塞并发任务执行；
// 4. 窗口创建/置前走轻量 focusQueue 错开，1920 屏左右并排各 930px 桌面宽度，互不遮挡绕开 macOS 挂起。

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:18765';
const ALARM_NAME = 'gemini-bridge-poll';
const EXT_VERSION = chrome.runtime.getManifest().version;
const MAX_SLOTS = 2;

// 1920x1080 屏幕并排不遮挡桌面布局（每窗 930px，避免触发 Gemini 窄屏移动端布局）
const SLOT_LAYOUTS = [
  { left: 20, top: 40, width: 930, height: 760 },
  { left: 970, top: 40, width: 930, height: 760 },
];

// 运行期内存协调锁（单飞领单 + 轻量窗口准备串行队列）
let pollInFlight = false;
let focusQueue = Promise.resolve();

function withFocusLock(fn) {
  const next = focusQueue.then(fn, fn);
  focusQueue = next.catch(() => {});
  return next;
}

function slotKey(slotId) {
  return `slot:${slotId}`;
}

function defaultSlot(slotId) {
  return {
    slotId,
    busy: false,
    busyUntil: 0,
    tabId: null,
    windowId: null,
    jobId: '',
    runId: '',
  };
}

async function getSlot(slotId) {
  const key = slotKey(slotId);
  const data = await chrome.storage.session.get([key]);
  const raw = data[key];
  if (!raw || typeof raw !== 'object') return defaultSlot(slotId);
  return {
    slotId,
    busy: Boolean(raw.busy),
    busyUntil: Number(raw.busyUntil || 0),
    tabId: typeof raw.tabId === 'number' ? raw.tabId : null,
    windowId: typeof raw.windowId === 'number' ? raw.windowId : null,
    jobId: String(raw.jobId || ''),
    runId: String(raw.runId || ''),
  };
}

async function setSlot(slotId, patch) {
  const cur = await getSlot(slotId);
  const merged = { ...cur, ...patch, slotId };
  await chrome.storage.session.set({ [slotKey(slotId)]: merged });
  return merged;
}

async function getAllSlots(limit = MAX_SLOTS) {
  const count = Math.max(1, Math.min(MAX_SLOTS, Number(limit) || MAX_SLOTS));
  const out = [];
  for (let i = 0; i < count; i++) {
    let s = await getSlot(i);
    // 自愈：若 SW 异常中断导致 busy 锁过期残留，自动解锁恢复接单
    if (s.busy && s.busyUntil > 0 && Date.now() > s.busyUntil) {
      s = await setSlot(i, {
        busy: false,
        busyUntil: 0,
        jobId: '',
        runId: '',
      });
    }
    out.push(s);
  }
  return out;
}

async function getBridgeConfig() {
  const {
    bridgeUrl = DEFAULT_BRIDGE_URL,
    bridgeToken = '',
  } = await chrome.storage.local.get(['bridgeUrl', 'bridgeToken']);
  return {
    bridgeUrl: String(bridgeUrl || DEFAULT_BRIDGE_URL).replace(/\/+$/, ''),
    bridgeToken: String(bridgeToken || '').trim(),
  };
}

async function getMetaState() {
  const data = await chrome.storage.session.get([
    'lastStatus',
    'lastError',
    'serverOnline',
    'lastPollAt',
    'lastJobSummary',
    'serverMaxConcurrency',
  ]);
  return {
    lastStatus: data.lastStatus || 'idle',
    lastError: data.lastError || '',
    serverOnline: Boolean(data.serverOnline),
    lastPollAt: data.lastPollAt || '',
    lastJobSummary: data.lastJobSummary || null,
    serverMaxConcurrency: Math.max(1, Math.min(MAX_SLOTS, Number(data.serverMaxConcurrency || MAX_SLOTS))),
  };
}

async function setMetaState(patch) {
  await chrome.storage.session.set(patch);
}

async function getAggregatedState() {
  const meta = await getMetaState();
  const slots = await getAllSlots(meta.serverMaxConcurrency);
  const activeJobs = slots.filter((s) => s.busy && s.jobId).map((s) => s.jobId);
  return {
    ...meta,
    busy: slots.some((s) => s.busy),
    activeJobId: activeJobs[0] || '',
    activeJobIds: activeJobs,
    slots,
  };
}

async function updateBadge(mode, runningCount = 0) {
  const map = {
    online: { text: 'ON', color: '#16a34a' },
    running: { text: runningCount > 1 ? `${runningCount}R` : 'RUN', color: '#2563eb' },
    need_token: { text: 'KEY', color: '#d97706' },
    offline: { text: 'OFF', color: '#6b7280' },
    error: { text: 'ERR', color: '#dc2626' },
  };
  const cfg = map[mode] || map.offline;
  try {
    await chrome.action.setBadgeText({ text: cfg.text });
    await chrome.action.setBadgeBackgroundColor({ color: cfg.color });
  } catch (err) {
    console.warn('[Bridge SW] setBadge failed:', err);
  }
}

async function refreshGlobalBadge(fallbackMode = 'online') {
  const agg = await getAggregatedState();
  const runningCount = agg.slots.filter((s) => s.busy).length;
  if (runningCount > 0) {
    await updateBadge('running', runningCount);
  } else {
    await updateBadge(fallbackMode, 0);
  }
}

async function fetchJson(url, options = {}, token = '') {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (token) {
    headers['X-Bridge-Token'] = token;
  }
  const res = await fetch(url, {
    ...options,
    headers,
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${json.error || text}`);
  }
  return json;
}

async function findGeminiTabs() {
  return await chrome.tabs.query({ url: ['https://gemini.google.com/*'] });
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function ensureContentScriptReady(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING_CONTENT' });
    if (pong?.ok) return;
  } catch {
    // 尚未注入，动态补注
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  });
  await sleep(300);

  const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING_CONTENT' });
  if (!pong?.ok) {
    throw new Error('content.js 注入后无响应');
  }
}

async function waitForGeminiReady(tabId, timeoutMs = 45000, expectUrlPrefix = '') {
  const deadline = Date.now() + timeoutMs;
  let lastDiag = null;
  while (Date.now() < deadline) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new Error('桥接标签页已被关闭');
    }
    const url = tab.url || '';
    if (url.includes('accounts.google.com')) {
      throw new Error('login_required: Gemini 标签页跳转到登录页，请先在 Chrome 登录 Google 账号');
    }
    const urlMatched = expectUrlPrefix
      ? (url === expectUrlPrefix || url.startsWith(expectUrlPrefix + '?') || url.startsWith(expectUrlPrefix + '/'))
      : url.startsWith('https://gemini.google.com/');
    if (urlMatched && tab.status !== 'loading') {
      try {
        await ensureContentScriptReady(tabId);
        const diag = await chrome.tabs.sendMessage(tabId, { type: 'DIAGNOSE_DOM' });
        lastDiag = diag;
        if (diag?.hasInputBox) {
          return tab;
        }
      } catch {
        // 页面仍在初始化 DOM，继续轮询
      }
    }
    await sleep(500);
  }
  throw new Error(`等待 Gemini 页面就绪超时（${Math.round(timeoutMs / 1000)}s，lastDiag=${JSON.stringify(lastDiag || {})}）`);
}

async function prepareGeminiTabForSlot(slotId, newChat, mode = 'chat') {
  const targetUrl = mode === 'image'
    ? 'https://gemini.google.com/image'
    : 'https://gemini.google.com/app';
  const layout = SLOT_LAYOUTS[slotId] || SLOT_LAYOUTS[0];

  // 窗口创建/置前走轻量串行队列，避免双槽同毫秒互相抢焦点；等待就绪与生成完全并发
  const { tabId, needsNav, isNew } = await withFocusLock(async () => {
    const slot = await getSlot(slotId);
    let tab = null;
    if (slot.tabId !== null) {
      try {
        const existing = await chrome.tabs.get(slot.tabId);
        if (existing && (existing.url || '').startsWith('https://gemini.google.com/')) {
          tab = existing;
        }
      } catch {
        tab = null;
      }
    }

    if (!tab) {
      const win = await chrome.windows.create({
        url: targetUrl,
        focused: true,
        type: 'popup',
        width: layout.width,
        height: layout.height,
        left: layout.left,
        top: layout.top,
      });
      tab = win?.tabs?.[0] || null;
      if (!tab) {
        throw new Error(`槽位 ${slotId} 创建独立桥接窗口失败`);
      }
      try {
        await chrome.tabs.update(tab.id, { autoDiscardable: false });
      } catch {
        // 忽略
      }
      await setSlot(slotId, { tabId: tab.id, windowId: tab.windowId });
      return { tabId: tab.id, needsNav: false, isNew: true };
    }

    try {
      await chrome.windows.update(tab.windowId, {
        focused: true,
        left: layout.left,
        top: layout.top,
        width: layout.width,
        height: layout.height,
      });
      await chrome.tabs.update(tab.id, { active: true, autoDiscardable: false });
    } catch {
      // 忽略置前异常
    }

    const url = tab.url || '';
    const isAlreadyTarget = mode === 'image'
      ? /^https:\/\/gemini\.google\.com\/image\/?(\?.*)?$/.test(url)
      : /^https:\/\/gemini\.google\.com\/app\/?(\?.*)?$/.test(url);

    if ((newChat || (mode === 'image' && !url.includes('/image'))) && !isAlreadyTarget) {
      await chrome.tabs.update(tab.id, { url: targetUrl, autoDiscardable: false });
      return { tabId: tab.id, needsNav: true, isNew: false };
    }
    return { tabId: tab.id, needsNav: false, isNew: false };
  });

  if (needsNav) {
    await sleep(1000);
    return await waitForGeminiReady(tabId, 45000, targetUrl);
  }
  return await waitForGeminiReady(tabId, isNew ? 45000 : 30000, isNew ? targetUrl : '');
}

async function sendHeartbeat() {
  const { bridgeUrl, bridgeToken } = await getBridgeConfig();
  if (!bridgeToken) {
    await setMetaState({
      serverOnline: false,
      lastStatus: 'need_token',
      lastError: '请先在扩展弹窗粘贴配对 Token',
    });
    await updateBadge('need_token');
    return null;
  }
  const agg = await getAggregatedState();
  const tabs = await findGeminiTabs();
  try {
    const health = await fetchJson(`${bridgeUrl}/ext/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({
        version: EXT_VERSION,
        gemini_tabs: tabs.length,
        active_job_id: agg.activeJobId,
        active_job_ids: agg.activeJobIds,
      }),
    }, bridgeToken);
    const serverCap = Math.max(1, Math.min(MAX_SLOTS, Number(health?.max_concurrency || 1)));
    await setMetaState({
      serverOnline: true,
      serverMaxConcurrency: serverCap,
      lastPollAt: new Date().toLocaleTimeString(),
      lastError: '',
    });
    await refreshGlobalBadge('online');
    return health;
  } catch (err) {
    await setMetaState({
      serverOnline: false,
      lastPollAt: new Date().toLocaleTimeString(),
      lastError: String(err.message || err),
    });
    await updateBadge('offline');
    return null;
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function fetchImageAsBase64(url) {
  if (!url) return { ok: false, error: 'empty_url' };
  if (url.startsWith('data:image/')) {
    const match = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (!match) return { ok: false, error: 'invalid_data_url' };
    return { ok: true, image: { mime: match[1], base64: match[2], src: 'data-url' } };
  }
  async function tryOnce(credentials) {
    const res = await fetch(url, { credentials });
    if (res.status === 401 || res.status === 403) {
      return { retryWithAuth: true, error: `http_${res.status}` };
    }
    if (!res.ok) return { ok: false, error: `http_${res.status}` };
    const mime = (res.headers.get('content-type') || 'image/png').split(';')[0].trim();
    if (!mime.startsWith('image/')) return { ok: false, error: `non_image_mime_${mime}` };
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength < 512) return { ok: false, error: `too_small_${buf ? buf.byteLength : 0}` };
    return { ok: true, image: { mime, base64: arrayBufferToBase64(buf), src: url } };
  }

  try {
    const first = await tryOnce('omit');
    if (first.retryWithAuth) {
      const second = await tryOnce('include');
      return second.ok ? second : { ok: false, error: second.error || first.error };
    }
    return first;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function reportJobResult(jobId, payload) {
  const { bridgeUrl, bridgeToken } = await getBridgeConfig();
  await fetchJson(`${bridgeUrl}/ext/jobs/${encodeURIComponent(jobId)}/result`, {
    method: 'POST',
    body: JSON.stringify(payload),
  }, bridgeToken);
}

async function releaseSlotIfOwner(slotId, runId) {
  const cur = await getSlot(slotId);
  if (cur.runId && cur.runId !== runId) {
    return;
  }
  await setSlot(slotId, {
    busy: false,
    busyUntil: 0,
    jobId: '',
    runId: '',
  });
}

async function executeJobInSlot(slotId, job, runId) {
  const timeoutSec = Math.max(30, Number(job.timeout_sec) || 300);
  await setSlot(slotId, {
    busy: true,
    busyUntil: Date.now() + (timeoutSec + 90) * 1000,
    jobId: job.job_id,
    runId,
  });
  await setMetaState({
    lastStatus: `running[S${slotId}]: ${job.job_id}`,
    lastError: '',
  });
  await refreshGlobalBadge('running');

  let finalPayload = null;
  let execOk = false;
  let execErr = '';
  try {
    const tab = await prepareGeminiTabForSlot(slotId, Boolean(job.new_chat), job.mode || 'chat');
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: 'RUN_JOB',
      job,
    });

    if (!response) {
      throw new Error('页面脚本未返回结果（可能标签页被刷新或关闭）');
    }

    const images = Array.isArray(response.images) ? [...response.images] : [];
    const imageUrls = Array.isArray(response.image_urls) ? response.image_urls : [];
    const imgErrors = [];
    for (const url of imageUrls) {
      const fetched = await fetchImageAsBase64(url);
      if (fetched.ok && fetched.image) {
        images.push(fetched.image);
      } else {
        imgErrors.push(`${url.slice(0, 80)} => ${fetched.error}`);
      }
    }
    const warningParts = [response.warning || ''];
    if (imgErrors.length > 0) {
      warningParts.push(`image_fetch_errors: ${imgErrors.join(' ; ')}`);
    }
    finalPayload = {
      ...response,
      images,
      warning: warningParts.filter(Boolean).join(' | '),
    };
    delete finalPayload.image_urls;
    execOk = Boolean(response.ok);
    execErr = execOk ? '' : (response.error || 'unknown_error');
  } catch (err) {
    execOk = false;
    execErr = String(err?.message || err);
    finalPayload = { ok: false, error: execErr };
  }

  try {
    await reportJobResult(job.job_id, finalPayload);
  } catch (reportErr) {
    console.error(`[Bridge SW S${slotId}] reportJobResult failed:`, reportErr);
  }

  await releaseSlotIfOwner(slotId, runId);
  await setMetaState({
    lastStatus: execOk ? `done[S${slotId}]: ${job.job_id}` : `error[S${slotId}]: ${job.job_id}`,
    lastError: execOk ? '' : execErr,
    lastJobSummary: {
      job_id: job.job_id,
      ok: execOk,
      chars: (finalPayload?.text || '').length,
      model_used: finalPayload?.model_used || '',
      finished_at: new Date().toLocaleTimeString(),
      error: execErr,
    },
  });
  await refreshGlobalBadge(execOk ? 'online' : 'error');

  // 释放槽位后立刻尝试补领队列中的下一单，消除最多 30s 的 alarm 等待空窗
  void pollOnce();
}

async function pollOnce() {
  if (pollInFlight) {
    return { skipped: true, reason: 'poll_in_flight' };
  }
  pollInFlight = true;
  try {
    const health = await sendHeartbeat();
    if (!health) {
      return { error: 'heartbeat_failed' };
    }

    const { bridgeUrl, bridgeToken } = await getBridgeConfig();
    const serverCap = Math.max(1, Math.min(MAX_SLOTS, Number(health.max_concurrency || 1)));
    const dispatched = [];

    for (let attempt = 0; attempt < serverCap; attempt++) {
      const slots = await getAllSlots(serverCap);
      const freeSlot = slots.find((s) => !s.busy);
      if (!freeSlot) break;

      const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // 先同步占槽，避免重入抢占同一槽位；没领到单则立刻释放
      await setSlot(freeSlot.slotId, {
        busy: true,
        busyUntil: Date.now() + 60 * 1000,
        jobId: 'reserving',
        runId,
      });

      let data = null;
      try {
        data = await fetchJson(`${bridgeUrl}/ext/poll`, {
          method: 'POST',
          body: JSON.stringify({ wait: 0 }),
        }, bridgeToken);
      } catch (err) {
        await releaseSlotIfOwner(freeSlot.slotId, runId);
        await setMetaState({
          serverOnline: false,
          lastError: String(err?.message || err),
        });
        await refreshGlobalBadge('offline');
        return { error: String(err?.message || err), dispatched };
      }

      if (!data || !data.job) {
        await releaseSlotIfOwner(freeSlot.slotId, runId);
        break;
      }

      const job = data.job;
      let targetSlotId = freeSlot.slotId;
      // 续聊模式（new_chat === false）尽量绑定槽位 0
      if (job.new_chat === false && freeSlot.slotId !== 0) {
        const slot0 = await getSlot(0);
        if (!slot0.busy) {
          await releaseSlotIfOwner(freeSlot.slotId, runId);
          await setSlot(0, {
            busy: true,
            busyUntil: Date.now() + 60 * 1000,
            jobId: job.job_id,
            runId,
          });
          targetSlotId = 0;
        }
      }

      dispatched.push({ slotId: targetSlotId, job_id: job.job_id });
      // 异步并发启动槽位执行，不阻塞循环继续为其余空闲槽位领单
      void executeJobInSlot(targetSlotId, job, runId);

      // 若还有剩余空闲槽位，小睡 3.2s 错开服务端节流间隔后再拉下一单
      if (attempt + 1 < serverCap && Number(health.queued_count || 0) > dispatched.length) {
        await sleep(3200);
      }
    }

    await refreshGlobalBadge('online');
    return { dispatched: dispatched.length > 0, jobs: dispatched };
  } finally {
    pollInFlight = false;
  }
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(ALARM_NAME);
  if (!existing) {
    chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarm();
  await pollOnce();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  await pollOnce();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_NAME) {
    await pollOnce();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'SLEEP') {
    const ms = Math.max(50, Math.min(5000, Number(message.ms) || 800));
    setTimeout(() => sendResponse({ slept: true }), ms);
    return true;
  }
  (async () => {
    try {
      await ensureAlarm();
      if (message?.type === 'PING_POLL') {
        const res = await pollOnce();
        sendResponse({ ok: true, ...res });
        return;
      }
      if (message?.type === 'GET_STATUS') {
        const state = await getAggregatedState();
        const { bridgeUrl, bridgeToken } = await getBridgeConfig();
        const tabs = await findGeminiTabs();
        sendResponse({
          ok: true,
          state,
          bridgeUrl,
          hasToken: Boolean(bridgeToken),
          version: EXT_VERSION,
          geminiTabs: tabs.length,
        });
        return;
      }
      if (message?.type === 'SAVE_TOKEN') {
        const token = String(message.token || '').trim();
        await chrome.storage.local.set({ bridgeToken: token });
        const res = await pollOnce();
        const state = await getAggregatedState();
        sendResponse({ ok: true, res, state });
        return;
      }
      if (message?.type === 'FORCE_POLL') {
        const res = await pollOnce();
        const state = await getAggregatedState();
        sendResponse({ ok: true, res, state });
        return;
      }
      if (message?.type === 'DIAGNOSE_ACTIVE_TAB') {
        const tabs = await findGeminiTabs();
        const tab = tabs.find((t) => t.active) || tabs[0];
        if (!tab) {
          sendResponse({ ok: false, error: '当前没有打开 gemini.google.com 标签页' });
          return;
        }
        await ensureContentScriptReady(tab.id);
        const diag = await chrome.tabs.sendMessage(tab.id, { type: 'DIAGNOSE_DOM' });
        sendResponse({ ok: true, tabUrl: tab.url, diag });
        return;
      }
      sendResponse({ ok: false, error: 'unknown_message_type' });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();
  return true;
});
