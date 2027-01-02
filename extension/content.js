// Gemini Web Bridge — Content Script (https://gemini.google.com/*)
// 职责：
// 1. 页面打开期间定期唤醒 Service Worker 轮询本地任务（实现秒级响应）。
// 2. 收到 RUN_JOB 后，在当前已登录的 Gemini 网页端注入 Prompt、发送、等待完整生成并转为 Markdown 回传。

(() => {
  if (window.__GEMINI_WEB_BRIDGE_LOADED__) return;
  window.__GEMINI_WEB_BRIDGE_LOADED__ = true;

  let isRunningJob = false;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    let cur = el;
    for (let depth = 0; depth < 7 && cur && cur.nodeType === 1; depth++, cur = cur.parentElement) {
      if (cur.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(cur);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
    }
    return true;
  }

  function normalizeForEcho(s) {
    return String(s || '').replace(/\s+/g, '');
  }

  function isSameAsPrompt(text, prompt) {
    const nt = normalizeForEcho(text);
    const np = normalizeForEcho(prompt);
    if (!nt || !np || np.length < 5) return false;
    if (nt === np) return true;
    // 仅允许长 prompt(>=20字)被少量 UI 提示包裹的单向包含，严禁 np.includes(nt) 误杀短回复
    if (np.length >= 20 && nt.includes(np) && nt.length <= np.length * 1.1) {
      return true;
    }
    return false;
  }

  // 递归遍历文档与所有开放 Shadow DOM，收集匹配选择器的元素
  function queryAllDeep(selector, root = document) {
    const out = [];
    const visited = new Set();
    function walk(scope) {
      if (!scope || visited.has(scope)) return;
      visited.add(scope);
      try {
        out.push(...scope.querySelectorAll(selector));
      } catch {
        // 忽略非法选择器
      }
      const all = scope.querySelectorAll ? scope.querySelectorAll('*') : [];
      for (const el of all) {
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    }
    walk(root);
    return out;
  }

  function findFirstVisible(selectors, root = document) {
    for (const sel of selectors) {
      const nodes = queryAllDeep(sel, root);
      for (const el of nodes) {
        if (isVisible(el)) return el;
      }
    }
    return null;
  }

  function findInputBox() {
    return findFirstVisible([
      'rich-textarea div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div[role="textbox"][contenteditable="true"]',
      '[aria-label*="Gemini"][contenteditable="true"]',
      'div[contenteditable="true"]',
      'textarea',
    ]);
  }

  function findSendButton() {
    const candidates = [
      'button.send-button',
      'button[aria-label*="发送"]',
      'button[aria-label*="Send"]',
      'button[aria-label*="送信"]',
      'button[data-test-id="send-button"]',
    ];
    for (const sel of candidates) {
      const el = findFirstVisible([sel]);
      if (el) return el;
    }
    const icon = findFirstVisible([
      'mat-icon[data-mat-icon-name="send"]',
      'mat-icon[fonticon="send"]',
    ]);
    if (icon) return icon.closest('button');
    return null;
  }

  // 后台标签页防节流延时：通过 MV3 Service Worker 侧计时器唤醒，绕开 Chrome Intensive Timer Throttling
  function bgSleep(ms) {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        resolve();
      };
      const fallbackTimer = setTimeout(done, ms);
      try {
        chrome.runtime.sendMessage({ type: 'SLEEP', ms }, (res) => {
          if (chrome.runtime.lastError) return;
          if (res?.slept) done();
        });
      } catch {
        // SW 异常时回退本地 setTimeout
      }
    });
  }

  // 分级生成态判定：
  // - strong：仅输入区明确的停止生成按钮（绝不误判页面其他控件，避免截断长思考）
  // - weak：仅本轮回复容器内的 aria-busy 或 spinner（允许稳定超 12s 兜底放行）
  function getGeneratingState(targetNode) {
    const inputBox = findInputBox();
    const composer = inputBox
      ? inputBox.closest('input-container, .input-area-container, form, .text-input-field') || inputBox.parentElement?.parentElement
      : null;

    if (composer) {
      const stopBtn = findFirstVisible([
        'button.stop-button',
        'button.send-button.stop',
        'button[aria-label*="Stop generating"]',
        'button[aria-label*="Stop response"]',
        'button[aria-label*="停止生成"]',
        'button[aria-label*="停止回答"]',
        'button[aria-label*="回答を停止"]',
        'button[aria-label*="生成を停止"]',
      ], composer);
      if (stopBtn) {
        return { level: 'strong', reason: `composer:${stopBtn.tagName}.${stopBtn.className || ''}[${stopBtn.getAttribute('aria-label') || ''}]` };
      }

      const btns = queryAllDeep('button', composer).filter(isVisible);
      for (const b of btns) {
        const label = (b.getAttribute('aria-label') || '').toLowerCase();
        if (label.includes('stop') || label.includes('停止') || label.includes('中止')) {
          return { level: 'strong', reason: `composer-btn-label:${label}` };
        }
        const iconEl = b.querySelector('mat-icon');
        const iconName = (
          iconEl?.getAttribute('data-mat-icon-name') ||
          iconEl?.getAttribute('fonticon') ||
          iconEl?.textContent ||
          ''
        ).trim().toLowerCase();
        if (iconName === 'stop' || iconName === 'stop_circle') {
          return { level: 'strong', reason: `composer-icon:${iconName}` };
        }
        const cls = (typeof b.className === 'string' ? b.className : '').toLowerCase();
        if (cls.includes('stop-button') || cls.includes('stop-icon') || (cls.includes('stop') && cls.includes('send'))) {
          return { level: 'strong', reason: `composer-cls:${cls}` };
        }
      }
    }

    // 仅在当前本轮回复容器内检查弱忙碌信号，严禁全局扫页面
    const scope = targetNode
      ? (targetNode.closest('model-response, response-container, .response-container') || targetNode)
      : null;
    if (scope) {
      const busyEl = findFirstVisible(['[aria-busy="true"]', 'mat-progress-spinner'], scope);
      if (busyEl) {
        return { level: 'weak', reason: `response:${busyEl.tagName}.${busyEl.className || ''}` };
      }
    }

    return { level: '', reason: '' };
  }

  function isGenerating(targetNode) {
    return Boolean(getGeneratingState(targetNode).level);
  }

  function getResponseNodes() {
    const selectors = [
      'model-response message-content .markdown',
      'model-response message-content',
      'model-response .markdown-main-panel',
      'model-response .markdown',
      'model-response',
      'response-container .markdown',
      'structured-content-container .markdown',
      'structured-content-container',
      '[data-message-author-role="model"]',
      '.model-response-text',
      '.markdown-main-panel',
    ];
    for (const sel of selectors) {
      const list = queryAllDeep(sel).filter((el) => {
        if (!isVisible(el)) return false;
        // 严格排除用户提问气泡、输入框、侧边栏和导航
        if (el.closest('user-query, .user-query, [data-message-author-role="user"], rich-textarea, nav, aside, header, bard-sidenav')) {
          return false;
        }
        return true;
      });
      if (list.length > 0) return list;
    }

    // 通用结构兜底：优先按「回复底部点赞/踩按钮」反推（用户提问气泡绝不会有此按钮）
    const main = document.querySelector('main') || document.body;
    const likeIcons = queryAllDeep(
      'button[aria-label*="高評価"], button[aria-label*="低評価"], button[aria-label*="良い回答"], button[aria-label*="Good response"], button[aria-label*="Bad response"], button[aria-label*="Thumbs up"], button[aria-label*="好"], button[aria-label*="赞"]',
      main
    ).filter(isVisible);
    const copyIcons = likeIcons.length > 0
      ? []
      : queryAllDeep(
          'button[aria-label*="コピー"], button[aria-label*="Copy"], button[aria-label*="复制"]',
          main
        ).filter((btn) => isVisible(btn) && !btn.closest('pre, code, .code-block-decoration'));
    const anchorIcons = likeIcons.length > 0 ? likeIcons : copyIcons;

    const containers = [];
    const seen = new Set();
    for (const btn of anchorIcons) {
      let cur = btn.parentElement;
      for (let depth = 0; depth < 8 && cur && cur !== main; depth++) {
        if (cur.closest('user-query, .user-query, [data-message-author-role="user"]')) break;
        const text = (cur.innerText || '').trim();
        const hasImg = Boolean(cur.querySelector('img'));
        if ((text.length >= 2 && cur.querySelector('p, table, ul, ol, pre, h1, h2, h3')) || hasImg) {
          if (!seen.has(cur)) {
            seen.add(cur);
            containers.push(cur);
          }
          break;
        }
        cur = cur.parentElement;
      }
    }
    return containers;
  }

  function collectDomHints() {
    const main = document.querySelector('main') || document.body;
    const customTags = new Set();
    for (const el of queryAllDeep('*', main).slice(0, 400)) {
      if (el.tagName && el.tagName.includes('-')) {
        customTags.add(el.tagName.toLowerCase());
      }
    }
    return {
      url: location.href,
      customTags: Array.from(customTags).slice(0, 25),
      mainTextLen: (main.innerText || '').trim().length,
    };
  }

  function findModelSwitcherButton() {
    return findFirstVisible([
      'button[data-test-id="bard-mode-menu-button"]',
      'bard-mode-switcher button',
      'button[aria-haspopup="menu"][aria-label*="模式"]',
      'button[aria-haspopup="menu"][aria-label*="Model"]',
      'button[aria-haspopup="menu"][aria-label*="model"]',
    ]);
  }

  async function trySelectModel(targetModel) {
    if (!targetModel) {
      const btn = findModelSwitcherButton();
      return { matched: true, modelUsed: (btn?.innerText || '').trim(), warning: '' };
    }

    const want = targetModel.trim().toLowerCase();
    const btn = findModelSwitcherButton();
    if (!btn) {
      return { matched: false, modelUsed: '', warning: `未找到模型切换按钮（期望：${targetModel}）` };
    }

    const currentText = (btn.innerText || '').trim();
    if (currentText.toLowerCase().includes(want)) {
      return { matched: true, modelUsed: currentText, warning: '' };
    }

    btn.click();
    await sleep(500);

    const items = Array.from(
      document.querySelectorAll(
        '[role="menuitem"], [role="menuitemradio"], [role="option"], .mat-mdc-menu-item, button.bard-mode-list-button'
      )
    ).filter(isVisible);

    const hit = items.find((el) => (el.innerText || '').toLowerCase().includes(want));
    if (hit) {
      hit.click();
      await sleep(600);
      const afterText = (findModelSwitcherButton()?.innerText || '').trim();
      if (!afterText || !afterText.toLowerCase().includes(want)) {
        return {
          matched: false,
          modelUsed: afterText,
          warning: `已点击「${targetModel}」，但切换后未能核实当前模型（当前：「${afterText || '未知'}」）`,
        };
      }
      return { matched: true, modelUsed: afterText, warning: '' };
    }

    // 没匹配到则关掉菜单
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(200);
    return {
      matched: false,
      modelUsed: currentText,
      warning: `模型菜单中未找到「${targetModel}」，保持当前模型「${currentText}」`,
    };
  }

  async function fillInputBox(box, text) {
    box.focus();
    await sleep(100);

    if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') {
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    // 清空现有内容
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(box);
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand('delete', false);
    await sleep(50);

    // 优先使用 execCommand('insertText')，能最稳定触发 Quill / Angular 双向绑定
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
    await sleep(120);

    const curText = (box.textContent || box.innerText || '').trim();
    if (!inserted && curText.length === 0) {
      box.textContent = text;
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      await sleep(120);
    }
  }

  // 将 Gemini 回复区 DOM 转换为高保真 Markdown（不碰系统剪贴板）
  function domToMarkdown(root) {
    if (!root) return '';

    const SKIP_TAGS = new Set(['BUTTON', 'SVG', 'STYLE', 'SCRIPT', 'MAT-ICON', 'AUDIO', 'VIDEO']);
    const SKIP_CLASSES = [
      'code-block-decoration',
      'header-formatted',
      'buttons',
      'action-buttons',
      'response-footer',
      'thought-toggle',
      'google-symbols',
      'material-symbols',
      'mat-icon',
    ];

    function shouldSkip(el) {
      if (SKIP_TAGS.has(el.tagName)) return true;
      if (el.getAttribute('aria-hidden') === 'true') return true;
      const cls = el.className && typeof el.className === 'string' ? el.className : '';
      return SKIP_CLASSES.some((c) => cls.includes(c));
    }

    function renderTable(tableEl) {
      const rows = Array.from(tableEl.querySelectorAll('tr'));
      if (rows.length === 0) return '';
      const matrix = rows.map((tr) =>
        Array.from(tr.children).map((cell) =>
          (cell.innerText || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()
        )
      );
      const colCount = Math.max(...matrix.map((r) => r.length));
      if (colCount === 0) return '';
      const padRow = (r) => {
        const copy = r.slice();
        while (copy.length < colCount) copy.push('');
        return `| ${copy.join(' | ')} |`;
      };
      const lines = [
        padRow(matrix[0]),
        `| ${Array(colCount).fill('---').join(' | ')} |`,
        ...matrix.slice(1).map(padRow),
      ];
      return `\n\n${lines.join('\n')}\n\n`;
    }

    function walk(node, listDepth = 0) {
      if (node.nodeType === Node.TEXT_NODE) {
        return node.nodeValue || '';
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return '';
      const el = node;
      if (shouldSkip(el)) return '';

      const tag = el.tagName;

      if (tag === 'BR') return '\n';
      if (tag === 'HR') return '\n\n---\n\n';
      if (tag === 'TABLE') return renderTable(el);

      if (tag === 'PRE') {
        const codeEl = el.querySelector('code');
        const cls = (codeEl?.className || el.className || '');
        const langMatch = cls.match(/language-([a-zA-Z0-9_+-]+)/);
        const lang = langMatch ? langMatch[1] : '';
        const raw = (codeEl ? codeEl.textContent : el.textContent) || '';
        return `\n\n\`\`\`${lang}\n${raw.replace(/\n$/, '')}\n\`\`\`\n\n`;
      }

      if (tag === 'CODE') {
        const raw = (el.textContent || '').replace(/`/g, '\\`');
        return `\`${raw}\``;
      }

      const childrenText = () =>
        Array.from(el.childNodes)
          .map((child) => walk(child, listDepth))
          .join('');

      if (/^H[1-6]$/.test(tag)) {
        const level = Number(tag[1]);
        const txt = childrenText().trim();
        return txt ? `\n\n${'#'.repeat(level)} ${txt}\n\n` : '';
      }

      if (tag === 'STRONG' || tag === 'B') {
        const txt = childrenText().trim();
        return txt ? `**${txt}**` : '';
      }

      if (tag === 'EM' || tag === 'I') {
        const txt = childrenText().trim();
        return txt ? `*${txt}*` : '';
      }

      if (tag === 'A') {
        const href = el.getAttribute('href') || '';
        const txt = childrenText().trim();
        if (!txt) return '';
        return href && !href.startsWith('javascript:') ? `[${txt}](${href})` : txt;
      }

      if (tag === 'BLOCKQUOTE') {
        const txt = childrenText().trim();
        if (!txt) return '';
        return `\n\n${txt.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
      }

      if (tag === 'UL' || tag === 'OL') {
        const isOrdered = tag === 'OL';
        let idx = 1;
        const items = [];
        for (const child of Array.from(el.children)) {
          if (child.tagName !== 'LI') continue;
          const indent = '  '.repeat(listDepth);
          const prefix = isOrdered ? `${idx++}. ` : '- ';
          const body = Array.from(child.childNodes)
            .map((c) => walk(c, listDepth + 1))
            .join('')
            .trim()
            .replace(/\n{3,}/g, '\n\n');
          if (body) items.push(`${indent}${prefix}${body}`);
        }
        return items.length ? `\n\n${items.join('\n')}\n\n` : '';
      }

      if (tag === 'P') {
        const txt = childrenText().trim();
        return txt ? `\n\n${txt}\n\n` : '';
      }

      return childrenText();
    }

    const md = walk(root, 0)
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (md) return md;
    return (root.innerText || '').trim();
  }

  function isAllowedImageSrc(src) {
    if (!src) return false;
    if (src.startsWith('data:image/') || src.startsWith('blob:')) return true;
    try {
      const u = new URL(src);
      if (u.protocol !== 'https:') return false;
      const host = u.hostname.toLowerCase();
      if (host.endsWith('gstatic.com') || u.pathname.includes('/media_gen_templates/')) return false;
      return (
        host === 'lh3.google.com' ||
        host.endsWith('.googleusercontent.com') ||
        host.endsWith('.ggpht.com')
      );
    } catch {
      return false;
    }
  }

  function collectLargeVisibleImageUrls(root) {
    const imgs = queryAllDeep('img', root);
    const urls = [];
    const seen = new Set();

    for (const img of imgs) {
      if (!isVisible(img)) continue;
      if (img.closest('nav, aside, header, bard-sidenav, user-query, .user-query, button.avatar, .avatar, bard-avatar')) {
        continue;
      }
      const src = img.currentSrc || img.src || '';
      if (!src || seen.has(src)) continue;
      // P2 白名单：仅抓取可信 Google 图片域名或 data/blob，杜绝无关域名与模板图
      if (!isAllowedImageSrc(src)) continue;

      const rect = img.getBoundingClientRect();
      const w = Math.max(img.naturalWidth || 0, rect.width || 0);
      const h = Math.max(img.naturalHeight || 0, rect.height || 0);
      if (w >= 120 && h >= 120) {
        seen.add(src);
        urls.push(src);
      }
    }
    return urls;
  }

  function extractResponseImageUrls(targetNode, beforeImgSet) {
    if (targetNode) {
      const scope =
        targetNode.closest('model-response, response-container, .response-container') || targetNode;
      const scoped = collectLargeVisibleImageUrls(scope);
      if (scoped.length > 0) return scoped;
    }
    // 兜底：从 <main> 中对比发送前集合，凡是新增的可见大图一律视为本次生成的图片
    const main = document.querySelector('main') || document.body;
    const allMain = collectLargeVisibleImageUrls(main);
    if (beforeImgSet && beforeImgSet.size > 0) {
      return allMain.filter((u) => !beforeImgSet.has(u));
    }
    return allMain;
  }

  async function resolveBlobImages(urls) {
    const inlineImages = [];
    const remoteUrls = [];
    for (const url of urls) {
      if (url.startsWith('blob:')) {
        try {
          const res = await fetch(url);
          const blob = await res.blob();
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ''));
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
          const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          if (m) inlineImages.push({ mime: m[1], base64: m[2], src: 'blob' });
        } catch {
          // 忽略单个 blob 失败
        }
      } else {
        remoteUrls.push(url);
      }
    }
    return { inlineImages, remoteUrls };
  }

  async function waitForInputReady(timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const box = findInputBox();
      if (box) return box;
      await sleep(400);
    }
    return null;
  }

  async function runJob(job) {
    if (isRunningJob) {
      return { ok: false, error: 'content_script_already_running_job' };
    }
    isRunningJob = true;
    const timeoutMs = Math.max(30, Number(job.timeout_sec) || 300) * 1000;
    const startTs = Date.now();

    try {
      // 检查是否被跳到登录页
      if (location.hostname.includes('accounts.google.com')) {
        return { ok: false, error: 'Gemini 尚未登录，请先在 Chrome 中登录 gemini.google.com' };
      }

      const inputBox = await waitForInputReady(20000);
      if (!inputBox) {
        return { ok: false, error: '未找到 Gemini 输入框（请确认已登录且页面已完全加载）' };
      }

      // 可选：切换模型
      const modelRes = await trySelectModel(job.model || '');
      if (job.model && job.strict_model && !modelRes.matched) {
        return { ok: false, error: modelRes.warning || `无法切换到指定模型 ${job.model}` };
      }

      const beforeCount = getResponseNodes().length;
      const beforeImgSet = new Set(collectLargeVisibleImageUrls(document.querySelector('main') || document.body));

      // 注入 Prompt
      await fillInputBox(inputBox, job.prompt);

      // 等待发送按钮可用
      let sendBtn = null;
      for (let i = 0; i < 15; i++) {
        sendBtn = findSendButton();
        if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') {
          break;
        }
        await sleep(200);
      }

      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') {
        sendBtn.click();
      } else {
        inputBox.focus();
        inputBox.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
        );
      }

      const isImageMode = job.mode === 'image';

      // 等待新回复节点或新生成图片出现：复用任务完整超时预算（避免长文/深度思考超过 60s 才渲染底部操作栏而被提前判超时）
      let targetNode = null;
      const appearDeadline = startTs + Math.max(30000, timeoutMs - 5000);
      while (Date.now() < appearDeadline) {
        const nodes = getResponseNodes();
        if (nodes.length > beforeCount) {
          targetNode = nodes[nodes.length - 1];
          break;
        }
        if (isImageMode && extractResponseImageUrls(null, beforeImgSet).length > 0) {
          break;
        }
        await bgSleep(500);
      }

      if (!targetNode && !isImageMode) {
        return {
          ok: false,
          error: `发送后未检测到新的 Gemini 回复节点 | hints=${JSON.stringify(collectDomHints())}`,
          chat_url: location.href,
        };
      }

      // 持续等待生成完成：使用 SW 侧计时器防后台节流，按真实稳定时长判稳 + 弱忙碌兜底
      let lastSig = '';
      let lastText = '';
      let lastImgUrls = [];
      let stableSince = Date.now();
      let samples = 0;
      let rounds = 0;
      let strongRounds = 0;
      let weakRounds = 0;
      let lastBusyReason = '';
      let sigChanges = 0;
      let prevTickTs = Date.now();
      let maxGapMs = 0;

      while (Date.now() - startTs < timeoutMs) {
        await bgSleep(800);
        const now = Date.now();
        maxGapMs = Math.max(maxGapMs, now - prevTickTs);
        prevTickTs = now;
        rounds += 1;

        const nodes = getResponseNodes();
        if (nodes.length > beforeCount) {
          targetNode = nodes[nodes.length - 1];
        }

        const busy = getGeneratingState(targetNode);
        if (busy.level === 'strong') {
          strongRounds += 1;
          lastBusyReason = busy.reason;
        } else if (busy.level === 'weak') {
          weakRounds += 1;
          lastBusyReason = busy.reason;
        }

        const currentText = targetNode ? domToMarkdown(targetNode) : '';
        const currentImgUrls = extractResponseImageUrls(targetNode, beforeImgSet);
        // 严格拦住用户提问回显（空白归一化比对，防止换行/空格折叠绕过）
        const isPromptEcho =
          currentImgUrls.length === 0 &&
          currentText.length > 0 &&
          isSameAsPrompt(currentText, job.prompt || '');
        const currentSig = `${currentText}|||${currentImgUrls.join(',')}`;

        if (currentSig !== lastSig) {
          sigChanges += 1;
          lastSig = currentSig;
          lastText = currentText;
          lastImgUrls = currentImgUrls;
          stableSince = now;
          samples = 1;
        } else {
          samples += 1;
        }

        const stableMs = now - stableSince;
        // 专用生图模式优先等待新图出现；若被安全策略拒绝只返回文本则超过 20 秒后放行
        const hasOutput = isImageMode
          ? (currentImgUrls.length > 0 || (!isPromptEcho && currentText.length > 30 && now - startTs > 20000))
          : (!isPromptEcho && (currentText.length > 0 || currentImgUrls.length > 0));

        const done =
          hasOutput &&
          samples >= 2 &&
          ((!busy.level && stableMs >= 2000) ||
            (!isImageMode && busy.level === 'weak' && stableMs >= 12000));

        if (done) {
          const { inlineImages, remoteUrls } = await resolveBlobImages(currentImgUrls);
          if (isImageMode && inlineImages.length === 0 && remoteUrls.length === 0) {
            return {
              ok: false,
              error: `生图模式未检测到生成图片：${currentText.slice(0, 200)}`,
              text: currentText,
              chat_url: location.href,
              model_used: modelRes.modelUsed || '',
              warning: modelRes.warning || '',
            };
          }
          return {
            ok: true,
            text: currentText,
            images: inlineImages,
            image_urls: remoteUrls,
            chat_url: location.href,
            model_used: modelRes.modelUsed || '',
            warning: modelRes.warning || '',
          };
        }
      }

      // 超时兜底：附带精简结构化诊断信息（不含正文）
      const diagSummary = {
        rounds,
        maxGapMs,
        strongRounds,
        weakRounds,
        lastBusyReason,
        sigChanges,
        stableMs: Date.now() - stableSince,
        visibility: document.visibilityState,
      };
      return {
        ok: false,
        error: `等待 Gemini 生成超时（${Math.round(timeoutMs / 1000)}s，已收集 ${lastText.length} 字 / ${lastImgUrls.length} 图，diag=${JSON.stringify(diagSummary)}）`,
        chat_url: location.href,
        model_used: modelRes.modelUsed || '',
      };
    } catch (err) {
      return {
        ok: false,
        error: String(err?.message || err),
        chat_url: location.href,
      };
    } finally {
      isRunningJob = false;
    }
  }

  function diagnoseDom() {
    const input = findInputBox();
    const send = findSendButton();
    const modelBtn = findModelSwitcherButton();
    const responses = getResponseNodes();
    return {
      url: location.href,
      hasInputBox: Boolean(input),
      inputTag: input ? `${input.tagName}.${input.className || ''}` : null,
      hasSendButton: Boolean(send),
      modelButtonText: modelBtn ? (modelBtn.innerText || '').trim() : null,
      responseCount: responses.length,
      isGenerating: isGenerating(),
      isRunningJob,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'PING_CONTENT') {
      sendResponse({ ok: true, running: isRunningJob });
      return false;
    }
    if (message?.type === 'DIAGNOSE_DOM') {
      sendResponse(diagnoseDom());
      return false;
    }
    if (message?.type === 'RUN_JOB') {
      (async () => {
        const res = await runJob(message.job);
        sendResponse(res);
      })();
      return true;
    }
    return false;
  });

  // 页面存活期间每 2.5 秒向 SW 轻推一次，绕过 MV3 30 秒休眠实现秒级接单
  async function tickPoll() {
    if (isRunningJob) return;
    try {
      await chrome.runtime.sendMessage({ type: 'PING_POLL' });
    } catch {
      // 扩展重载期间可能短暂断开，忽略即可
    }
  }

  setInterval(() => {
    void tickPoll();
  }, 2500);
  void tickPoll();
})();
