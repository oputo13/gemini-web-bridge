// Gemini Web Bridge — MV3 Service Worker
// 职责：与本地 bridge_server.py 通信，调度 gemini.google.com 标签页执行任务并回传结果。
// 注意：遵循 MV3 规范，不依赖全局变量存持久状态，使用 chrome.storage.session 持久化运行态。

const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:18765';
const ALARM_NAME = 'gemini-bridge-poll';
const EXT_VERSION = chrome.runtime.getManifest().version;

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

async function getState() {
  const data = await chrome.storage.session.get([
    'busy',
    'busyUntil',
    'bridgeTabId',
    'activeJobId',
    'lastStatus',
    'lastError',
    'serverOnline',
    'lastPollAt',
    'lastJobSummary',
  ]);
  return {
    busy: Boolean(data.busy),
    busyUntil: Number(data.busyUntil || 0),
    bridgeTabId: typeof data.bridgeTabId === 'number' ? data.bridgeTabId : null,
    activeJobId: data.activeJobId || '',
    lastStatus: data.lastStatus || 'idle',
    lastError: data.lastError || '',
    serverOnline: Boolean(data.serverOnline),
    lastPollAt: data.lastPollAt || '',
    lastJobSummary: data.lastJobSummary || null,
  };
}

async function setState(patch) {
  await chrome.storage.session.set(patch);
}

async function updateBadge(mode) {
  const map = {
    online: { text: 'ON', color: '#16a34a' },
    running: { text: 'RUN', color: '#2563eb' },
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

async function waitForTabComplete(tabId, timeoutMs = 25000) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.status === 'complete') return;

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error('等待 Gemini 标签页加载超时'));
    }, timeoutMs);

    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === 'complete') {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function ensureContentScriptReady(tabId) {
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING_CONTENT' });
    if (pong?.ok) return;
  } catch {
    // 尚未注入（如刚加载扩展的既有标签页），动态补注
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

async function prepareGeminiTab(newChat, mode = 'chat') {
  const targetUrl = mode === 'image'
    ? 'https://gemini.google.com/image'
    : 'https://gemini.google.com/app';

  // P1 隔离：使用专属后台桥接标签页，避免覆盖或打断用户正在手聊的 Gemini 标签页
  const state = await getState();
  let tab = null;
  if (state.bridgeTabId !== null) {
    try {
      const existing = await chrome.tabs.get(state.bridgeTabId);
      if (existing && (existing.url || '').startsWith('https://gemini.google.com/')) {
        tab = existing;
      }
    } catch {
      tab = null;
    }
  }

  if (!tab) {
    tab = await chrome.tabs.create({
      url: targetUrl,
      active: false,
    });
    await setState({ bridgeTabId: tab.id });
    await waitForTabComplete(tab.id);
    await sleep(1200);
  } else if (newChat || (mode === 'image' && !(tab.url || '').includes('/image'))) {
    const url = tab.url || '';
    const isAlreadyTarget = mode === 'image'
      ? /^https:\/\/gemini\.google\.com\/image\/?(\?.*)?$/.test(url)
      : /^https:\/\/gemini\.google\.com\/app\/?(\?.*)?$/.test(url);
    if (!isAlreadyTarget) {
      await chrome.tabs.update(tab.id, { url: targetUrl });
      await waitForTabComplete(tab.id);
      await sleep(1200);
    }
  }

  await ensureContentScriptReady(tab.id);
  return tab;
}

async function sendHeartbeat() {
  const { bridgeUrl, bridgeToken } = await getBridgeConfig();
  if (!bridgeToken) {
    await setState({
      serverOnline: false,
      lastStatus: 'need_token',
      lastError: '请先在扩展弹窗粘贴配对 Token',
    });
    await updateBadge('need_token');
    return false;
  }
  const state = await getState();
  const tabs = await findGeminiTabs();
  try {
    await fetchJson(`${bridgeUrl}/ext/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({
        version: EXT_VERSION,
        gemini_tabs: tabs.length,
        active_job_id: state.activeJobId,
      }),
    }, bridgeToken);
    await setState({
      serverOnline: true,
      lastPollAt: new Date().toLocaleTimeString(),
      lastError: '',
    });
    await updateBadge(state.busy ? 'running' : 'online');
    return true;
  } catch (err) {
    await setState({
      serverOnline: false,
      lastPollAt: new Date().toLocaleTimeString(),
      lastError: String(err.message || err),
    });
    await updateBadge('offline');
    return false;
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
  // 严格仅在 HTTP 401/403 时回退 credentials:'include'；网络或 CORS 异常直接返回失败，避免二次触发报错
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

async function executeJob(job) {
  const timeoutSec = Math.max(30, Number(job.timeout_sec) || 300);
  await setState({
    busy: true,
    busyUntil: Date.now() + (timeoutSec + 60) * 1000,
    activeJobId: job.job_id,
    lastStatus: `running: ${job.job_id}`,
    lastError: '',
  });
  await updateBadge('running');

  try {
    const tab = await prepareGeminiTab(Boolean(job.new_chat), job.mode || 'chat');
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: 'RUN_JOB',
      job,
    });

    if (!response) {
      throw new Error('页面脚本未返回结果（可能标签页被刷新或关闭）');
    }

    // 若回复中包含生成图片，由 SW 带登录态无损拉取原图字节后一并回传落盘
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
    const finalPayload = {
      ...response,
      images,
      warning: warningParts.filter(Boolean).join(' | '),
    };
    delete finalPayload.image_urls;

    await reportJobResult(job.job_id, finalPayload);
    await setState({
      busy: false,
      busyUntil: 0,
      activeJobId: '',
      lastStatus: response.ok ? `done: ${job.job_id}` : `error: ${job.job_id}`,
      lastError: response.ok ? '' : (response.error || 'unknown_error'),
      lastJobSummary: {
        job_id: job.job_id,
        ok: Boolean(response.ok),
        chars: (response.text || '').length,
        model_used: response.model_used || '',
        finished_at: new Date().toLocaleTimeString(),
        error: response.error || '',
      },
    });
    await updateBadge(response.ok ? 'online' : 'error');
  } catch (err) {
    const msg = String(err?.message || err);
    try {
      await reportJobResult(job.job_id, { ok: false, error: msg });
    } catch (reportErr) {
      console.error('[Bridge SW] reportJobResult failed:', reportErr);
    }
    await setState({
      busy: false,
      busyUntil: 0,
      activeJobId: '',
      lastStatus: `error: ${job.job_id}`,
      lastError: msg,
      lastJobSummary: {
        job_id: job.job_id,
        ok: false,
        chars: 0,
        finished_at: new Date().toLocaleTimeString(),
        error: msg,
      },
    });
    await updateBadge('error');
  }
}

async function pollOnce() {
  const state = await getState();
  if (state.busy) {
    // P1 自愈：若 SW 异常中断导致 busy 锁过期残留，自动解锁恢复接单
    if (state.busyUntil > 0 && Date.now() > state.busyUntil) {
      await setState({
        busy: false,
        busyUntil: 0,
        activeJobId: '',
        lastStatus: 'recovered_from_stale_busy',
      });
    } else {
      await sendHeartbeat();
      return { skipped: true, reason: 'busy' };
    }
  }

  const { bridgeUrl, bridgeToken } = await getBridgeConfig();
  if (!bridgeToken) {
    await setState({
      serverOnline: false,
      lastStatus: 'need_token',
      lastError: '请先在扩展弹窗粘贴配对 Token',
    });
    await updateBadge('need_token');
    return { error: 'missing_token' };
  }
  const tabs = await findGeminiTabs();

  try {
    await fetchJson(`${bridgeUrl}/ext/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({
        version: EXT_VERSION,
        gemini_tabs: tabs.length,
        active_job_id: '',
      }),
    }, bridgeToken);

    const data = await fetchJson(`${bridgeUrl}/ext/poll?wait=0`, {}, bridgeToken);
    await setState({
      serverOnline: true,
      lastPollAt: new Date().toLocaleTimeString(),
      lastError: '',
    });

    if (data && data.job) {
      await executeJob(data.job);
      return { dispatched: true, job_id: data.job.job_id };
    }

    await updateBadge('online');
    return { dispatched: false };
  } catch (err) {
    await setState({
      serverOnline: false,
      lastPollAt: new Date().toLocaleTimeString(),
      lastError: String(err?.message || err),
    });
    await updateBadge('offline');
    return { error: String(err?.message || err) };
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
  (async () => {
    try {
      await ensureAlarm();
      if (message?.type === 'PING_POLL') {
        const res = await pollOnce();
        sendResponse({ ok: true, ...res });
        return;
      }
      if (message?.type === 'GET_STATUS') {
        const state = await getState();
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
        const state = await getState();
        sendResponse({ ok: true, res, state });
        return;
      }
      if (message?.type === 'FORCE_POLL') {
        const res = await pollOnce();
        const state = await getState();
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
