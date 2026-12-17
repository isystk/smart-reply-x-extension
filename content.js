// 新UI（2026-12-16〜）は data-testid が廃止され textarea + aria-label。旧UIの contenteditable も併記。
const TEXTAREA_SELECTORS = [
  '[data-testid="tweetTextarea_0"][contenteditable="true"]',
  'textarea[aria-label="返信をポスト"]',
  'textarea[aria-label="コメントを追加"]',
  'textarea[aria-label="いまどうしてる?"]',
];
const QUOTE_TEXTAREA_LABEL = 'コメントを追加';
const MEDIA_BUTTON_SELECTOR = 'button[aria-label="メディアを追加"]';
const POST_TEXT_SELECTOR = '[data-testid="tweetText"], [id$="-text"], div[dir="auto"][lang]';

const AI_BTN_CLASS = 'smart-reply-ai-btn';
const QUOTE_AI_BTN_CLASS = 'smart-reply-quote-btn';
let isGenerating = false;

function isVisible(el) {
  const { width, height } = el.getBoundingClientRect();
  return width > 0 && height > 0;
}

function isTextarea(editor) {
  return editor.tagName === 'TEXTAREA';
}

function isQuoteEditor(editor) {
  if (editor.getAttribute('aria-label') === QUOTE_TEXTAREA_LABEL) return true;
  return !!getLegacyQuoteComposerRoot(editor);
}

function topLevelArticles() {
  return [...document.querySelectorAll('article')].filter(a => !a.parentElement?.closest('article'));
}

// root 配下の投稿本文要素（入力フォーム内を除く）
function postTextElements(root, excludeForm = null) {
  return [...root.querySelectorAll(POST_TEXT_SELECTOR)].filter(el => !(excludeForm && excludeForm.contains(el)));
}

function firstPostText(root, excludeForm = null) {
  const el = postTextElements(root, excludeForm)[0];
  return el ? el.innerText.trim() : null;
}

function getTweetText(editor) {
  const form = editor.closest('form');
  const root = editor.closest('article') ?? editor.closest('[role="dialog"]');
  if (root) {
    const text = firstPostText(root, form);
    if (text) return text;
  }

  const cellInnerDiv = editor.closest('[data-testid="cellInnerDiv"]');
  const inline = cellInnerDiv && firstPostText(cellInnerDiv, form);
  if (inline) return inline;

  for (const article of topLevelArticles()) {
    const el = postTextElements(article)[0];
    if (el && isVisible(el)) return el.innerText.trim();
  }
  return null;
}

function getThreadContext(editor) {
  if (!/\/status\/\d+/.test(location.pathname)) return null;

  const articles = topLevelArticles();
  const targetArticle = editor.closest('article');
  const rootArticle = articles[0];
  if (!rootArticle || rootArticle === targetArticle) return null;

  const rootText = firstPostText(rootArticle);
  if (!rootText) return null;

  const parts = [rootText];

  // 元投稿と返信先の間にあるツイート（親コメント）を順に収集
  if (targetArticle) {
    const start = articles.indexOf(rootArticle);
    const end = articles.indexOf(targetArticle);
    if (start >= 0 && end > start + 1) {
      const parentText = firstPostText(articles[end - 1]);
      if (parentText && parentText !== rootText) parts.push(parentText);
    }
  }
  return parts;
}

function getQuotedTweetText(editor) {
  const container = editor.closest('[role="dialog"]') ?? editor.closest('form')?.parentElement ?? document.body;
  const legacy = container.querySelector('[data-testid="attachments"] [data-testid="tweetText"]');
  if (legacy) return legacy.innerText.trim();
  const attachments = container.querySelector('[id$="-attachments"]');
  return (attachments && firstPostText(attachments)) || firstPostText(container);
}

function findEditorNearToolBar(toolBar) {
  let el = toolBar.parentElement;
  while (el && el !== document.body) {
    for (const sel of TEXTAREA_SELECTORS) {
      const editor = el.querySelector(sel);
      if (editor && isVisible(editor)) return editor;
    }
    el = el.parentElement;
  }
  return null;
}

function getEditorText(editor) {
  if (isTextarea(editor)) return editor.value.trim() ? editor.value.replace(/\n+$/, '') : '';
  const text = editor.innerText.replace(/\u200b/g, '').replace(/\n+$/, '');
  return text.trim() ? text : '';
}

function waitForVisibleElement(selectors, timeout = 5000) {
  return new Promise(resolve => {
    const check = () => {
      for (const sel of selectors) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) return el;
        }
      }
      return null;
    };

    const found = check();
    if (found) return resolve(found);

    const observer = new MutationObserver(() => {
      const el = check();
      if (el) { observer.disconnect(); resolve(el); }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => { observer.disconnect(); resolve(null); }, timeout);
  });
}

function moveCaretToEnd(editor) {
  if (isTextarea(editor)) {
    const len = editor.value.length;
    editor.setSelectionRange(len, len);
    return;
  }
  const selection = window.getSelection();
  if (!selection) return;

  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}

function buildContextBlock(contextParts) {
  if (!contextParts?.length) return '';
  const [root, parent] = contextParts;
  let block = `**【スレッド文脈：元の投稿】**\n${root}\n\n`;
  if (parent) block += `**【スレッド文脈：直前のコメント】**\n${parent}\n\n`;
  block += '**【返信対象のコメント】**\n';
  return block;
}

function buildPrompt(promptTemplate, tweetText, draftText, contextParts = null) {
  const target = buildContextBlock(contextParts) + tweetText;
  if (!draftText) return promptTemplate + target;

  return `${promptTemplate}${target}\n\n**【入力途中の返信】**\n${draftText}\n\n**【依頼】** この入力途中の文を自然に補完してください。出力は続きだけにして、すでに入力済みの文は繰り返さないでください。`;
}

function buildQuotePrompt(promptTemplate, tweetText, draftText) {
  if (!draftText) return promptTemplate + tweetText;

  return `${promptTemplate}${tweetText}\n\n**【入力途中のコメント】**\n${draftText}\n\n**【依頼】** この入力途中の文を自然に補完してください。出力は続きだけにして、すでに入力済みの文は繰り返さないでください。`;
}

function normalizeContinuation(reply, draftText) {
  let text = reply.trim();
  const draft = draftText.trim();

  if (!draft) return text;
  if (text === draft) return '';

  while (text.startsWith(draft)) {
    text = text.slice(draft.length).replace(/^\s+/, '');
  }

  return text;
}

// textarea は React 管理。execCommand で input イベントを発火させ、反映されなければネイティブ setter で補う。
function setTextareaValue(editor, text) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(editor, text);
  editor.dispatchEvent(new Event('input', { bubbles: true }));
}

function setEditorText(editor, text) {
  editor.focus();
  const normalized = text.trim();
  if (isTextarea(editor)) {
    editor.select();
    document.execCommand('insertText', false, normalized);
    if (editor.value !== normalized) setTextareaValue(editor, normalized);
    moveCaretToEnd(editor);
    return;
  }
  document.execCommand('selectAll', false, null);
  const dt = new DataTransfer();
  dt.setData('text/plain', normalized);
  editor.dispatchEvent(new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  }));
  moveCaretToEnd(editor);
}

function appendTextToEditor(editor, text) {
  editor.focus();
  moveCaretToEnd(editor);
  const before = editor.value;
  document.execCommand('insertText', false, text);
  if (isTextarea(editor) && editor.value === before) setTextareaValue(editor, before + text);
}

async function insertTextIntoEditor(text, toolBar, editor = null, append = false) {
  const targetEditor = editor ?? findEditorNearToolBar(toolBar) ?? await waitForVisibleElement(TEXTAREA_SELECTORS);
  if (!targetEditor) return;

  if (append) {
    appendTextToEditor(targetEditor, text);
  } else {
    setEditorText(targetEditor, text);
  }
}

function isExtensionAlive() {
  try { return !!chrome.runtime?.id; } catch { return false; }
}

function createAiButton(className, title) {
  const btn = document.createElement('button');
  btn.className = className;
  btn.title = title;
  btn.type = 'button';
  btn.style.cssText =
    'display:inline-flex;align-items:center;justify-content:center;' +
    'width:34px;height:34px;border:none;background:transparent;' +
    'cursor:pointer;border-radius:50%;padding:0;flex-shrink:0;' +
    'pointer-events:auto;position:relative;z-index:2;' +
    'font-size:18px;line-height:1;transition:background 0.2s;';
  btn.textContent = '✨';
  btn.addEventListener('mouseenter', () => { btn.style.background = 'rgba(29,155,240,0.1)'; });
  btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
  return btn;
}

async function runGeneration(btn, editor, collect, build) {
  if (isGenerating) return;
  if (!isExtensionAlive()) { observer.disconnect(); return; }

  isGenerating = true;
  btn.style.opacity = '0.5';
  btn.style.pointerEvents = 'none';

  try {
    const tweetText = collect();
    if (!tweetText) return;

    const draftText = getEditorText(editor);
    const { apiKey, customPrompt, customQuotePrompt } = await chrome.storage.local.get(['apiKey', 'customPrompt', 'customQuotePrompt']);
    if (!apiKey) return;

    const response = await chrome.runtime.sendMessage({
      type: 'GENERATE_REPLY',
      tweetText,
      prompt: build(tweetText, draftText, customPrompt, customQuotePrompt),
      apiKey,
    });

    if (response?.success) {
      const reply = normalizeContinuation(response.reply, draftText);
      if (!reply && !draftText) return;
      if (!editor.isConnected) editor = document.querySelector(TEXTAREA_SELECTORS.join(',')) ?? editor;
      await insertTextIntoEditor(reply, editor, editor, !!draftText);
    }
  } catch {
    if (!isExtensionAlive()) observer.disconnect();
  } finally {
    isGenerating = false;
    btn.style.opacity = '1';
    btn.style.pointerEvents = 'auto';
  }
}

function handleAiButtonClick(editor, btn) {
  return runGeneration(
    btn,
    editor,
    () => getTweetText(editor),
    (tweetText, draftText, customPrompt) =>
      buildPrompt(customPrompt || X_REPLY_DEFAULT_PROMPT, tweetText, draftText, getThreadContext(editor)),
  );
}

function handleQuoteButtonClick(editor, btn) {
  return runGeneration(
    btn,
    editor,
    () => getQuotedTweetText(editor),
    (tweetText, draftText, customPrompt, customQuotePrompt) =>
      buildQuotePrompt(customQuotePrompt || customPrompt || X_REPLY_DEFAULT_PROMPT, tweetText, draftText),
  );
}

// 旧UI: 引用コンポーザーの判定
function getLegacyQuoteComposerRoot(anchor) {
  let el = anchor;
  while (el && el !== document.body) {
    const attachmentsRoot = el.querySelector('[data-testid="attachments"]');
    const tweetText = attachmentsRoot?.querySelector('[data-testid="tweetText"]');
    if (attachmentsRoot && tweetText && isVisible(tweetText)) return el;
    el = el.parentElement;
  }
  return null;
}

// ボタンの差し込み先。新UI: 「メディアを追加」ボタンの親。旧UI: toolBar。
function findButtonHost(editor) {
  let el = editor.parentElement;
  while (el && el !== document.body) {
    const media = el.querySelector(MEDIA_BUTTON_SELECTOR);
    if (media && isVisible(media)) return media.parentElement;
    const toolBar = el.querySelector('[data-testid="toolBar"]');
    if (toolBar && isVisible(toolBar)) {
      return toolBar.querySelector('[data-testid="ScrollSnap-List"]') ?? toolBar.querySelector('nav') ?? toolBar;
    }
    el = el.parentElement;
  }
  return null;
}

function injectButton(editor) {
  const host = findButtonHost(editor);
  if (!host) return;

  const quote = isQuoteEditor(editor);
  const cls = quote ? QUOTE_AI_BTN_CLASS : AI_BTN_CLASS;
  if (host.querySelector(`.${cls}`)) return;
  host.querySelector(`.${quote ? AI_BTN_CLASS : QUOTE_AI_BTN_CLASS}`)?.remove();

  const btn = createAiButton(cls, quote ? 'AIで引用コメントを生成' : 'AIで返信を生成');
  if (isGenerating) {
    btn.style.opacity = '0.5';
    btn.style.pointerEvents = 'none';
  }
  const run = e => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const current = findEditorNearToolBar(btn) ?? editor;
    (quote ? handleQuoteButtonClick : handleAiButtonClick)(current, btn).catch(() => {});
  };
  const stopOnly = e => {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  };
  btn.addEventListener('pointerdown', run, true);
  btn.addEventListener('mousedown', run, true);
  btn.addEventListener('click', stopOnly, true);
  host.appendChild(btn);
}

function scan() {
  if (!isExtensionAlive()) { observer.disconnect(); return; }
  for (const editor of document.querySelectorAll(TEXTAREA_SELECTORS.join(','))) {
    if (isVisible(editor)) injectButton(editor);
  }
}

let scanQueued = false;
const observer = new MutationObserver(() => {
  if (scanQueued) return;
  scanQueued = true;
  requestAnimationFrame(() => { scanQueued = false; scan(); });
});

observer.observe(document.body, { childList: true, subtree: true });
scan();
