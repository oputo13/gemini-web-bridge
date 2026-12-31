// Gemini Web Bridge — Popup 控制逻辑

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'GET_STATUS' });
  if (!res?.ok) return;

  const { state, bridgeUrl, geminiTabs, hasToken, version } = res;
  const badge = document.getElementById('badge');
  badge.className = 'pill';
  if (!hasToken) {
    badge.textContent = '待配对';
    badge.classList.add('need_token');
  } else if (state.busy) {
    badge.textContent = '执行中';
    badge.classList.add('running');
  } else if (state.serverOnline) {
    badge.textContent = '在线';
    badge.classList.add('online');
  } else {
    badge.textContent = '离线';
  }

  document.getElementById('ver').textContent = version ? `v${version}` : '';
  document.getElementById('url').textContent = bridgeUrl;
  document.getElementById('tokenState').textContent = hasToken ? '已配对' : '未配对';
  document.getElementById('tabs').textContent = String(geminiTabs);
  document.getElementById('status').textContent = state.lastError
    ? `错误: ${state.lastError}`
    : state.lastStatus;
  document.getElementById('poll').textContent = state.lastPollAt || '-';

  const lastJobEl = document.getElementById('lastJob');
  if (state.lastJobSummary) {
    const j = state.lastJobSummary;
    lastJobEl.textContent = j.ok
      ? `成功 (${j.chars}字 · ${j.finished_at})`
      : `失败 (${j.error || 'error'})`;
  } else {
    lastJobEl.textContent = '无';
  }
}

document.getElementById('btnSaveToken').addEventListener('click', async () => {
  const input = document.getElementById('tokenInput');
  const hint = document.getElementById('tokenHint');
  const token = (input.value || '').trim();
  if (!token) {
    hint.textContent = '请先粘贴有效 Token。';
    return;
  }
  hint.textContent = '正在配对校验...';
  await chrome.runtime.sendMessage({ type: 'SAVE_TOKEN', token });
  input.value = '';
  hint.textContent = '已保存并触发连接检测。';
  await refresh();
});

document.getElementById('btnPoll').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'FORCE_POLL' });
  await refresh();
});

document.getElementById('btnDiag').addEventListener('click', async () => {
  const box = document.getElementById('diagBox');
  box.style.display = 'block';
  box.textContent = '正在诊断...';
  const res = await chrome.runtime.sendMessage({ type: 'DIAGNOSE_ACTIVE_TAB' });
  box.textContent = JSON.stringify(res, null, 2);
});

void refresh();
