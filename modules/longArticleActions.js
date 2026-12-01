(function() {
  'use strict';

  window.CCSModules = window.CCSModules || {};

  const ChatGptDom = window.CCSModules.ChatGptDom;
  const ASSISTANT_SELECTOR = ChatGptDom.ASSISTANT_SELECTOR;
  const WRITING_BLOCK_SELECTOR = ChatGptDom.WRITING_BLOCK_SELECTOR;
  const EDITOR_SELECTOR = ChatGptDom.WRITING_EDITOR_SELECTOR;
  const HEADER_SELECTOR = ChatGptDom.WRITING_BLOCK_HEADER_SELECTOR;
  const COPY_BUTTON_SELECTORS = ChatGptDom.WRITING_BLOCK_COPY_BUTTON_SELECTORS;
  const ACTION_CLASS = 'ccs-long-article-action';
  const ACTIONS_MARKER = 'data-ccs-long-article-actions';
  const X_MARKER = 'data-ccs-long-article-x-draft';
  const COVER_MARKER = 'data-ccs-long-article-cover';
  const STYLE_ID = 'ccs-long-article-action-styles';
  const LABEL_CLASS = 'ccs-long-article-action-label';
  const SPINNER_CLASS = 'ccs-long-article-action-spinner';
  const FLOATING_MARKER = 'data-ccs-long-article-floating';
  const FLOAT_GAP = 4;
  const FLOAT_END_MARGIN = 24;
  const STABLE_MS = 800;
  const MIN_BODY_LENGTH = 600;
  const MAX_TITLE_LENGTH = 500;
  const GENERATION_SIGNAL_SELECTOR = [
    '[aria-busy="true"]',
    '[data-streaming="true"]',
    '[data-is-streaming="true"]',
    '[data-generating="true"]',
    '[data-loading="true"]',
    '[data-state="streaming"]',
    '[data-state="generating"]',
    '[data-status="streaming"]',
    '[data-status="generating"]',
    '.result-streaming'
  ].join(', ');
  const STOP_PATTERN = /^(?:stop|stop generating|stop streaming|stop response|停止|停止生成|停止回答|停止流式传输)$/iu;
  const ACTION_STATE_TITLES = {
    generating: '内容正在生成中，请耐心等待；完成后即可使用此操作。',
    settling: '内容刚生成完成，正在等待页面稳定，请稍候。',
    unavailable: '暂未读取到完整文章，当前操作不可用。'
  };
  const stability = new WeakMap();
  const verifiedAttachments = new WeakMap();
  // 普通回复的动作栏在 assistant 节点外，按消息持有才能正确去重、迁移和清理。
  const actionGroups = new Map();
  const floatShifts = new WeakMap();
  // 走过改写流程的对话：id → 记下的时间
  const WORKFLOW_CONVERSATION_LIMIT = 300;
  const workflowConversations = new Map();
  let workflowStoreLoaded = false;
  let workflowStoreDirty = false;

  function isSupportedPage() {
    const host = location.hostname.toLowerCase();
    return host === 'chatgpt.com' || host.endsWith('.chatgpt.com') ||
      host === 'chat.openai.com' || host.endsWith('.chat.openai.com');
  }

  function normalizeText(value) {
    return String(value || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200b\u200c\u200d\ufeff]/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isArticleRewritePromptText(value) {
    const text = normalizeText(value);
    if (!text) return false;
    const hasSource = text.includes('原始素材参考本次对话上下文。') ||
      /https:\/\/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/[^\s/]+/u.test(text);
    const hasWorkflowSource = text.includes('选A并且按照提示词改写：') ||
      /https:\/\/docs\.google\.com\/document\//u.test(text);
    return hasSource && hasWorkflowSource &&
      text.includes('# 通用「GPT-4.5 感」原始素材深度改写提示词') &&
      text.includes('# 二十八、输出与排版要求') &&
      text.includes('主标题 + 小标题 + 正文') &&
      text.includes('# 原始素材');
  }

  function messageText(root) {
    const clone = root.cloneNode(true);
    clone.querySelectorAll('button, [role="toolbar"], nav, menu, [role="menu"], style, script')
      .forEach((node) => node.remove());
    // 克隆出来的节点不参与排版，innerText 等同 textContent：ChatGPT 用 <br> 或块级元素分的行会连成一行
    // （2026-11 折叠的长消息就是一个 <p> 里用 <br> 分行，文字节点里没有换行符），所以按标签还原分行。
    return plainTextFrom(clone);
  }

  const REWRITE_PROMPT_HEAD = /^(?:选A并且按照提示词改写：\s*)?# 通用「GPT-4\.5 感」原始素材深度改写提示词(?:\n|$)/u;

  // ChatGPT 把很长的用户消息折叠起来：只渲染开头一万字左右 +「Show more」，二十八节与原始素材
  // 都在没渲染的后半段。折叠时只能凭开头认——选A改写和文档改写的提示词都以模板标题开头。
  function isWorkflowSourceMessage(message) {
    const text = messageText(message);
    if (isArticleRewritePromptText(text)) return true;
    return ChatGptDom.isCollapsedUserMessage(message) && REWRITE_PROMPT_HEAD.test(text);
  }

  function hasVerifiedAttachmentPrompt(message, attachments) {
    if (!attachments.length) return false;
    const signature = `${location.href}\u0000${attachments.map(({ name, index, previewIds }) => `${index}:${name}:${previewIds.join(' ')}`).join('\u0000')}`;
    let record = verifiedAttachments.get(message);
    if (!record || record.signature !== signature) {
      record = { signature, files: new Set() };
      verifiedAttachments.set(message, record);
    }
    for (const attachment of attachments) {
      const key = `${attachment.index}:${attachment.name}`;
      const preview = ChatGptDom.attachmentPreviews(attachment).find(isVisible);
      if (preview) {
        if (isArticleRewritePromptText(messageText(preview))) record.files.add(key);
        else record.files.delete(key);
      }
    }
    return record.files.size > 0;
  }

  function hasWorkflowSource(assistant) {
    const previous = ChatGptDom.previousUserMessage(assistant);
    if (!previous) return false;
    const messages = ChatGptDom.messages();
    let index = messages.indexOf(previous);
    while (index >= 0 && ChatGptDom.messageRole(messages[index]) === 'user') {
      const message = messages[index];
      if (isWorkflowSourceMessage(message)) return true;
      const attachments = ChatGptDom.textAttachments(message);
      if (hasVerifiedAttachmentPrompt(message, attachments)) return true;
      if (!attachments.length) return false;
      // 只有纯附件消息可以延续紧邻的模板请求，普通追问或另一条回复都切断来源链。
      if (normalizeText(ChatGptDom.userTextWithoutAttachments(message))) return false;
      index -= 1;
    }
    return false;
  }

  // 追加的文章画布（普通追问「再给一篇」产出的）前面不是改写提示词，只能凭「这个对话走过改写流程」来认。
  // ChatGPT 只保留屏幕附近的轮次，前面那轮改写提示词不一定还在页面里，所以见过一次就把对话 id 记下来：
  // chrome.storage.local，只有 id 和时间，不存内容，只留最近 WORKFLOW_CONVERSATION_LIMIT 个。
  function workflowConversationsKey() {
    return globalThis.CCSStorageKeys?.REWRITE_WORKFLOW_CONVERSATIONS || '';
  }

  function mergeWorkflowConversations(stored) {
    let added = false;
    if (!stored || typeof stored !== 'object') return added;
    for (const [id, at] of Object.entries(stored)) {
      if (!id || !Number.isFinite(at) || workflowConversations.has(id)) continue;
      workflowConversations.set(id, at);
      added = true;
    }
    return added;
  }

  function saveWorkflowConversations() {
    const key = workflowConversationsKey();
    if (!key) return;
    // 还没读到已有记录就写，会把别的对话的记录冲掉：先记着，读完再写
    if (!workflowStoreLoaded) {
      workflowStoreDirty = true;
      return;
    }
    const recent = Array.from(workflowConversations)
      .sort((a, b) => b[1] - a[1])
      .slice(0, WORKFLOW_CONVERSATION_LIMIT);
    try {
      chrome.storage.local.set({ [key]: Object.fromEntries(recent) }, () => void chrome.runtime.lastError);
    } catch (_) { /* 扩展重载后的旧页面写不了；内存里的记录够这一页用 */ }
  }

  function rememberWorkflowConversation() {
    const id = ChatGptDom.conversationId();
    if (!id || workflowConversations.has(id)) return;
    workflowConversations.set(id, Date.now());
    saveWorkflowConversations();
  }

  function isWorkflowConversation() {
    return workflowConversations.has(ChatGptDom.conversationId());
  }

  // 读出已有记录，并跟上别的标签页新记下的对话；有新记录时重新检查一遍页面
  function watchWorkflowConversations(schedule) {
    const key = workflowConversationsKey();
    if (!key) return () => {};
    const onChanged = (changes, area) => {
      if (area === 'local' && changes[key] && mergeWorkflowConversations(changes[key].newValue)) schedule();
    };
    try {
      chrome.storage.local.get([key], (data) => {
        if (chrome.runtime.lastError) return;
        const added = mergeWorkflowConversations(data?.[key]);
        workflowStoreLoaded = true;
        if (workflowStoreDirty) {
          workflowStoreDirty = false;
          saveWorkflowConversations();
        }
        if (added) schedule();
      });
      chrome.storage.onChanged.addListener(onChanged);
    } catch (_) {
      return () => {};
    }
    return () => {
      try {
        chrome.storage.onChanged.removeListener(onChanged);
      } catch (_) { /* 同上 */ }
    };
  }

  function isVisible(element) {
    if (!(element instanceof HTMLElement) || !element.isConnected) return false;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function controlName(element) {
    return normalizeText(
      element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent
    );
  }

  function hasExternalGenerationSignal(root) {
    if (root.matches(GENERATION_SIGNAL_SELECTOR) && !root.closest(`[${ACTIONS_MARKER}]`)) return true;
    return Array.from(root.querySelectorAll(GENERATION_SIGNAL_SELECTOR)).some(
      (element) => !element.closest(`[${ACTIONS_MARKER}]`)
    );
  }

  function isStreaming(assistant, block, copyButton) {
    if (copyButton?.disabled || copyButton?.getAttribute('aria-disabled') === 'true') return true;
    if (hasExternalGenerationSignal(assistant) || hasExternalGenerationSignal(block)) return true;
    if (assistant.querySelector(ChatGptDom.STOP_BUTTON_SELECTOR)) return true;
    // The composer stop control belongs only to the latest response. Historical
    // completed articles must stay available while another turn is streaming.
    const latest = ChatGptDom.assistantMessages().at(-1);
    if (!latest || (latest !== assistant && !assistant.contains(latest))) return false;
    return Array.from(document.querySelectorAll('button, [role="button"]')).some((control) =>
      !control.closest(`[${ACTIONS_MARKER}]`) && isVisible(control) && STOP_PATTERN.test(controlName(control))
    );
  }

  function findCopyButton(block) {
    for (const selector of COPY_BUTTON_SELECTORS) {
      const button = block.querySelector(selector);
      if (button) return button;
    }
    return Array.from(block.querySelectorAll('button')).find((button) =>
      /^(?:copy|复制)$/iu.test(normalizeText(
        button.getAttribute('aria-label') || button.getAttribute('title') || button.textContent
      ))
    ) || null;
  }

  function plainTextFrom(root) {
    const blockTags = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'UL', 'OL', 'BLOCKQUOTE']);
    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
      if (!(node instanceof Element)) return '';
      if (node.tagName === 'BR') return '\n';
      let text = Array.from(node.childNodes).map(visit).join('');
      if (blockTags.has(node.tagName) && text.trim() && !text.endsWith('\n')) text += '\n';
      return text;
    }
    return normalizeText(visit(root));
  }

  function sanitizeBody(editor, titleElement) {
    const allowed = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'STRONG', 'B', 'EM', 'I', 'UL', 'OL', 'LI', 'A', 'BR', 'BLOCKQUOTE']);
    const mediaSelector = 'img, picture, video, audio, iframe, canvas, svg';
    const omittedMedia = Boolean(editor.querySelector(mediaSelector));
    const output = document.createElement('div');

    function appendSanitized(source, target, isRoot = false) {
      for (const child of Array.from(source.childNodes)) {
        if (child === titleElement) continue;
        if (child.nodeType === Node.TEXT_NODE) {
          if (isRoot && !(child.textContent || '').trim()) continue;
          target.appendChild(document.createTextNode(child.textContent || ''));
          continue;
        }
        if (!(child instanceof Element)) continue;
        if (child.matches(`button, [role="toolbar"], [${ACTIONS_MARKER}], style, script, img, picture, video, audio, iframe, canvas, svg`)) continue;
        if (!allowed.has(child.tagName)) {
          appendSanitized(child, target);
          continue;
        }
        let tag = child.tagName.toLowerCase();
        if (/^h[1-6]$/u.test(tag)) tag = 'h2';
        if (tag === 'b') tag = 'strong';
        if (tag === 'i') tag = 'em';
        const next = document.createElement(tag);
        if (tag === 'a') {
          try {
            const href = new URL(child.getAttribute('href') || '', location.href);
            if (href.protocol === 'http:' || href.protocol === 'https:') {
              next.setAttribute('href', href.href);
            }
          } catch (_) { /* keep a safe unlinked anchor */ }
        }
        appendSanitized(child, next);
        if (next.textContent?.trim() || tag === 'br') target.appendChild(next);
      }
    }

    appendSanitized(editor, output, true);
    return { bodyHtml: output.innerHTML.trim(), bodyText: plainTextFrom(output), omittedMedia };
  }

  function headerTitleFrom(block) {
    // 真实 ChatGPT writing block 会把标题提到 header surface，编辑器正文直接从 H2 开始
    // （分享页已实测），只有旧结构才把 <h1> 放在编辑器里。剔除按钮与我们自己的动作条后取首行。
    const header = block.querySelector(HEADER_SELECTOR);
    if (!header) return '';
    // The redesigned header puts the visible document title inside its library
    // action; read that title before removing action controls from the fallback.
    const titleButton = header.querySelector('button[aria-label="Add to library"], button[aria-label="添加到库"], button[aria-label="添加到资料库"]')
      || header.querySelector('button .min-w-0.truncate')?.closest('button');
    if (titleButton) {
      const titleNode = titleButton.querySelector('.truncate') || titleButton;
      const titleClone = titleNode.cloneNode(true);
      titleClone.querySelectorAll('svg, [aria-hidden="true"]').forEach((node) => node.remove());
      const title = normalizeText(titleClone.textContent || '');
      if (title && title.length <= MAX_TITLE_LENGTH) return title;
    }
    const clone = header.cloneNode(true);
    clone.querySelectorAll(`button, [role="toolbar"], [${ACTIONS_MARKER}], svg, style, script`)
      .forEach((node) => node.remove());
    const firstLine = normalizeText(clone.textContent || '')
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) || '';
    return firstLine.length > MAX_TITLE_LENGTH ? '' : firstLine;
  }

  function extractArticleSnapshot(block) {
    const isWritingBlock = block.matches(WRITING_BLOCK_SELECTOR);
    const editor = isWritingBlock ? block.querySelector(EDITOR_SELECTOR) : block;
    if (!editor) return null;
    // 普通回复没有 writing block 的标题栏，只接收包含唯一主标题的文章正文。
    if (!isWritingBlock && (!editor.matches(ChatGptDom.MARKDOWN_SELECTOR) || editor.querySelectorAll('h1').length !== 1)) return null;
    const titleElement = editor.querySelector('h1');
    const title = titleElement ? normalizeText(titleElement.textContent || '') : headerTitleFrom(block);
    const body = sanitizeBody(editor, titleElement);
    return {
      title,
      ...body,
      signature: `${title}\u0000${body.bodyText}\u0000${body.bodyHtml}`
    };
  }

  // 站点无关：标题 + 正文够格才算一篇可投递的文章
  function validArticle(snapshot) {
    if (!snapshot) return null;
    if (snapshot.title.length < 2 || snapshot.title.length > MAX_TITLE_LENGTH) return null;
    if (snapshot.bodyText.length < MIN_BODY_LENGTH || !snapshot.bodyHtml) return null;
    return {
      title: snapshot.title,
      bodyHtml: snapshot.bodyHtml,
      bodyText: snapshot.bodyText,
      omittedMedia: snapshot.omittedMedia
    };
  }

  function extractArticle(block) {
    return validArticle(extractArticleSnapshot(block));
  }

  // 已渲染的文章，站点无关：默认正文里恰好一个 <h1> 作主标题；站点知道主标题是哪个元素时直接传进来
  // （Claude 把 # 主标题显示成 h2、## 小标题显示成 h3）。主标题之外的各级标题统一成 h2。
  function articleFromRenderedRoot(root, titleElement = null) {
    let title = titleElement;
    if (!title) {
      const headings = root.querySelectorAll('h1');
      if (headings.length !== 1) return null;
      title = headings[0];
    }
    return { title: normalizeText(title.textContent || ''), ...sanitizeBody(root, title) };
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function markdownInlineToHtml(value) {
    return escapeHtml(value)
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2">$1</a>')
      .replace(/\*\*([^*]+?)\*\*|__([^_]+?)__/g, (_, a, b) => `<strong>${a || b}</strong>`)
      .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>');
  }

  function markdownInlineToText(value) {
    return String(value)
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\*\*([^*]+?)\*\*|__([^_]+?)__/g, (_, a, b) => a || b)
      .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1$2')
      .trim();
  }

  // Markdown 原文写成的文章（Gemini 会把整篇放进「Markdown」代码块）：首个非空行必须是「# 主标题」。
  // 只拼字符串、不碰 DOM——页面开了 Trusted Types 也能用。各级小标题统一成 h2（与渲染版一致）。
  function articleFromMarkdown(text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    let index = 0;
    while (index < lines.length && !lines[index].trim()) index += 1;
    const titleMatch = (lines[index] || '').trim().match(/^#\s+(.+?)\s*#*$/u);
    if (!titleMatch) return null;
    const html = [];
    const plain = [];
    let list = null;
    const closeList = () => {
      if (!list) return;
      html.push(`<${list.tag}>${list.items.map((item) => `<li>${item}</li>`).join('')}</${list.tag}>`);
      list = null;
    };
    for (const rawLine of lines.slice(index + 1)) {
      const line = rawLine.trim();
      if (!line || /^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) {
        closeList();
        continue;
      }
      const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/u);
      const item = line.match(/^(?:([-*+])|\d+[.)])\s+(.+)$/u);
      const quote = line.match(/^>\s?(.*)$/u);
      if (item) {
        const tag = item[1] ? 'ul' : 'ol';
        if (list?.tag !== tag) {
          closeList();
          list = { tag, items: [] };
        }
        list.items.push(markdownInlineToHtml(item[2]));
        plain.push(markdownInlineToText(item[2]));
        continue;
      }
      closeList();
      if (heading) {
        html.push(`<h2>${markdownInlineToHtml(heading[1])}</h2>`);
        plain.push(markdownInlineToText(heading[1]));
      } else if (quote) {
        if (!quote[1].trim()) continue;
        html.push(`<blockquote><p>${markdownInlineToHtml(quote[1])}</p></blockquote>`);
        plain.push(markdownInlineToText(quote[1]));
      } else {
        html.push(`<p>${markdownInlineToHtml(line)}</p>`);
        plain.push(markdownInlineToText(line));
      }
    }
    closeList();
    return {
      title: markdownInlineToText(titleMatch[1]),
      bodyHtml: html.join(''),
      bodyText: normalizeText(plain.join('\n')),
      omittedMedia: false
    };
  }

  function replaceAllTa(value) {
    return String(value || '').replace(/他/g, 'TA');
  }

  function replaceHtmlTextNodes(root) {
    for (const child of Array.from(root.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        child.textContent = replaceAllTa(child.textContent || '');
      } else {
        replaceHtmlTextNodes(child);
      }
    }
  }

  function replaceArticlePayloadTa(article) {
    const template = document.createElement('template');
    template.innerHTML = article.bodyHtml;
    // 只处理可见文本节点，href 等 HTML 属性保持原值，避免破坏链接。
    replaceHtmlTextNodes(template.content);
    return {
      ...article,
      title: replaceAllTa(article.title),
      bodyText: replaceAllTa(article.bodyText),
      bodyHtml: template.innerHTML
    };
  }

  function singleArticleBlock(assistant) {
    const blocks = ChatGptDom.writingBlocks(assistant);
    if (blocks.length > 1) return null;
    if (blocks.length === 1) return blocks[0];
    const articles = ChatGptDom.markdownRoots(assistant).filter((node) => node.querySelector('h1'));
    return articles.length === 1 && articles[0].querySelectorAll('h1').length === 1 ? articles[0] : null;
  }

  function articleEnding(block) {
    const snapshot = extractArticleSnapshot(block);
    if (!snapshot?.bodyHtml || !snapshot.title) return null;
    const template = document.createElement('template');
    template.innerHTML = snapshot.bodyHtml;
    const last = template.content.lastElementChild;
    // 仅用于区分同轮先前的稿件，不据此限制当前文章能否使用。
    if (!last?.matches('p') || !last.textContent.trim()) return null;
    return /[。！？.!?…][”’"'）)\]】]*$/u.test(last.textContent.trim()) ? 'sentence' : 'fragment';
  }

  function workflowCandidateFor(assistant) {
    if (!(assistant instanceof HTMLElement) || !assistant.matches(ASSISTANT_SELECTOR)) return null;
    const block = singleArticleBlock(assistant);
    if (!block) return null;
    const turn = ChatGptDom.turnFor(assistant);
    if (turn) {
      const articleMessages = ChatGptDom.assistantMessages(turn)
        .filter((message) => ChatGptDom.writingBlocks(message).length || ChatGptDom.markdownRoots(message).some((node) => node.querySelector('h1')));
      if (articleMessages.at(-1) !== assistant) return null;
      if (articleMessages.length > 1) {
        // Work 同轮可能保留中途截断的稿件再重新起稿。只给末篇保留入口，
        // 前稿必须有正文断句线索；当前文章不要求句号结尾，两篇成稿仍不自动代选或拼接。
        if (!articleMessages.slice(0, -1).every((message) => {
          const earlier = singleArticleBlock(message);
          return earlier && articleEnding(earlier) === 'fragment';
        })) return null;
      }
    }
    let copyButton;
    let toolbar;
    if (block.matches(WRITING_BLOCK_SELECTOR)) {
      copyButton = findCopyButton(block);
      toolbar = copyButton?.closest('[role="toolbar"]') || block.querySelector('[role="toolbar"]');
    } else {
      if (!turn) return null;
      copyButton = ChatGptDom.responseCopyButton(turn);
      if (!copyButton || block.contains(copyButton)) return null;
      toolbar = copyButton.closest('[role="toolbar"], [role="group"]');
    }
    if (!copyButton && !toolbar) return null;
    // 前面就是改写提示词：照旧，并记下这个对话。否则只认「走过改写流程的对话里后来追加的文章画布」：
    // 得是 writing block，里面得是一篇够格的文章（短篇 / 中篇那种小画布不算）。
    const fromPrompt = hasWorkflowSource(assistant);
    if (fromPrompt) rememberWorkflowConversation();
    else if (!block.matches(WRITING_BLOCK_SELECTOR) || !isWorkflowConversation()) return null;
    const snapshot = extractArticleSnapshot(block);
    if (!fromPrompt && !validArticle(snapshot)) return null;
    return {
      block,
      copyButton,
      toolbar,
      streaming: isStreaming(turn || assistant, block, copyButton),
      snapshot
    };
  }

  function candidateFor(assistant) {
    const candidate = workflowCandidateFor(assistant);
    if (!candidate || candidate.streaming || !candidate.copyButton) return null;
    const article = extractArticle(candidate.block);
    return article ? { ...candidate, article } : null;
  }

  // 页面隐藏时 requestAnimationFrame 不触发，改用定时器
  function nextFrame(callback) {
    if (document.hidden) window.setTimeout(callback, 32);
    else requestAnimationFrame(callback);
  }

  // 滚动区里内容真正开始的那条线：滚动区顶部的内边距是留给页面顶栏的，上面盖着一层渐隐遮罩。
  function scrollContentTop(node) {
    let scroller = node.parentElement;
    while (scroller && scroller !== document.documentElement) {
      const overflowY = getComputedStyle(scroller).overflowY;
      if (overflowY !== 'visible' && overflowY !== 'clip') break;
      scroller = scroller.parentElement;
    }
    if (!scroller || scroller === document.documentElement) return 0;
    return scroller.getBoundingClientRect().top + (parseFloat(getComputedStyle(scroller).paddingTop) || 0);
  }

  function stickyBarFor(actions, block) {
    for (let node = actions.parentElement; node && node !== block; node = node.parentElement) {
      if (getComputedStyle(node).position === 'sticky') return node;
    }
    return null;
  }

  // ChatGPT 的 writing block 标题栏会吸顶，吸在滚动区顶部那段内边距附近，内边距上盖着页面的渐隐遮罩
  // （越往下越淡，到内边距下沿淡完）。吸在哪儿 ChatGPT 改过：2026-11-24 实测 top:-85px，标题栏整条在遮罩
  // 最浓的地方，按钮点得到却几乎看不见；2026-12-01 实测 top:-33px，标题栏下半露在遮罩外，按钮那一行看得清。
  // 所以只在按钮组整个落在内边距里时才算被盖住：返回按钮组要往下挪多少才正好露在内边距外面。
  // 按钮组够得着内边距下沿（看得见）、标题栏在原位、或文章快滚完时返回 0，按钮留在标题栏里，和原生的复制按钮同一行。
  function floatingShiftFor(actions) {
    const block = actions.closest(WRITING_BLOCK_SELECTOR);
    const bar = block && stickyBarFor(actions, block);
    if (!bar?.parentElement) return 0;
    if (bar.getBoundingClientRect().top - bar.parentElement.getBoundingClientRect().top <= 1) return 0;
    const contentTop = scrollContentTop(block);
    const shifted = floatShifts.get(actions) || 0;
    const rect = actions.getBoundingClientRect();
    if (rect.bottom - shifted > contentTop) return 0;
    const top = contentTop + FLOAT_GAP;
    if (block.getBoundingClientRect().bottom - top - rect.height <= FLOAT_END_MARGIN) return 0;
    return Math.max(0, Math.round(top - (rect.top - shifted)));
  }

  function updateFloating(actions) {
    const shift = actions.isConnected ? floatingShiftFor(actions) : 0;
    if (shift === (floatShifts.get(actions) || 0)) return;
    floatShifts.set(actions, shift);
    actions.style.transform = shift ? `translateY(${shift}px)` : '';
    actions.toggleAttribute(FLOATING_MARKER, shift > 0);
  }

  // 站点接口：responses() 列出回复；inspect(response) 返回 null（不是改写工作流产出的长文），或
  // { streaming, signature, article(), place(actions) }——按钮、状态机与投递对所有站点共用。
  // ChatGPT 的实现在这里，Gemini 的在 modules/geminiLongArticle.js。
  const chatGptSite = {
    isSupportedPage,
    responses: () => ChatGptDom.assistantMessages(),
    inspect(assistant) {
      const candidate = workflowCandidateFor(assistant);
      if (!candidate) return null;
      return {
        streaming: candidate.streaming,
        signature: candidate.snapshot?.signature || '',
        article: () => extractArticle(candidate.block),
        place(actions) {
          if (candidate.copyButton) {
            ChatGptDom.insertAfterAction(candidate.copyButton, actions);
          } else if (!actions.isConnected && candidate.toolbar) {
            candidate.toolbar.appendChild(actions);
          }
          updateFloating(actions);
        }
      };
    },
    // 可选：启动时要盯的外部状态，返回停止函数（ChatGPT：走过改写流程的对话记录）
    watch: watchWorkflowConversations,
    // 可选：页面滚动或窗口变化后重新摆放按钮（只有 ChatGPT 需要）
    reposition() {
      actionGroups.forEach((actions) => updateFloating(actions));
    }
  };

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ success: false, error: chrome.runtime.lastError.message || 'runtime-error' });
          } else {
            resolve(response || { success: false, error: 'empty-response' });
          }
        });
      } catch (error) {
        resolve({ success: false, error: error?.message || String(error) });
      }
    });
  }

  function toast(type, message) {
    const api = window.CCSModules.Toast;
    if (typeof api?.[type] === 'function') api[type](message);
  }

  function setButtonLabel(button, label) {
    const target = button.querySelector(`.${LABEL_CLASS}`);
    if (target) target.textContent = label;
    else button.textContent = label;
  }

  function setActionsState(actions, state) {
    if (!actions) return;
    if (actions.dataset.ccsLongArticleState !== state) {
      actions.dataset.ccsLongArticleState = state;
    }
    actions.querySelectorAll(`.${ACTION_CLASS}`).forEach((button) => {
      const busy = button.dataset.ccsLongArticleBusy === 'true';
      const disabled = busy || state !== 'ready';
      if (button.disabled !== disabled) button.disabled = disabled;
      if (button.getAttribute('aria-disabled') !== String(disabled)) {
        button.setAttribute('aria-disabled', String(disabled));
      }
      const waiting = busy || state === 'generating' || state === 'settling';
      if (waiting) button.setAttribute('aria-busy', 'true');
      else button.removeAttribute('aria-busy');
      const enabledTitle = button.dataset.ccsLongArticleEnabledTitle || '';
      const nextTitle = busy
        ? (button.dataset.ccsLongArticleBusyTitle || '操作正在处理中，请勿重复点击。')
        : (ACTION_STATE_TITLES[state] || enabledTitle);
      if (button.title !== nextTitle) button.title = nextTitle;
      const defaultLabel = button.dataset.ccsLongArticleDefaultLabel || '';
      const ariaLabel = state === 'generating'
        ? `${defaultLabel}（内容生成中）`
        : state === 'settling'
          ? `${defaultLabel}（正在等待内容稳定）`
          : state === 'unavailable'
            ? `${defaultLabel}（内容尚未就绪）`
            : defaultLabel;
      if (!busy && defaultLabel && button.getAttribute('aria-label') !== ariaLabel) {
        button.setAttribute('aria-label', ariaLabel);
      }
    });
  }

  async function runAction(button, action, assistant, schedule, site) {
    const isX = action === 'ccsCreateXArticleDraft';
    const original = button.dataset.ccsLongArticleDefaultLabel || (isX ? '注入X草稿' : '生成封面');
    const current = site.inspect(assistant);
    const article = current && !current.streaming ? current.article() : null;
    if (!article) {
      toast('warning', current?.streaming
        ? ACTION_STATE_TITLES.generating
        : ACTION_STATE_TITLES.unavailable);
      schedule();
      return;
    }
    button.dataset.ccsLongArticleBusy = 'true';
    button.dataset.ccsLongArticleBusyTitle = isX ? '正在注入 X 草稿…' : '正在准备封面…';
    setButtonLabel(button, isX ? '正在注入…' : '正在生成…');
    setActionsState(button.closest(`[${ACTIONS_MARKER}]`), 'ready');
    try {
      // 与 DraftBridge 的 X 草稿规则一致：只在实际注入 X 时把所有“他”替换为“TA”。
      // 页面原文以及“生成封面”使用的文章保持不变。
      const outboundArticle = isX ? replaceArticlePayloadTa(article) : article;
      const response = await sendMessage({ action, sourceUrl: location.href, input: outboundArticle });
      if (!response?.success) throw new Error(response?.error || '操作失败');
      const styleLabel = !isX && typeof response.styleLabel === 'string' ? response.styleLabel.trim() : '';
      setButtonLabel(button, styleLabel ? `✓ 已完成 · ${styleLabel}` : '✓ 已完成');
      if (isX) {
        toast(response.warning ? 'warning' : 'success', response.warning || '文章已注入 X 草稿并确认自动保存；不会自动发布');
      } else {
        toast('success', styleLabel
          ? `已打开封面生成页（${styleLabel}）并填入完整文章；请检查后手动发送`
          : '已打开封面生成页并填入完整文章；请检查后手动发送');
      }
    } catch (error) {
      setButtonLabel(button, '⚠ 失败');
      toast('error', error?.message || String(error));
    } finally {
      window.setTimeout(() => {
        delete button.dataset.ccsLongArticleBusy;
        delete button.dataset.ccsLongArticleBusyTitle;
        setButtonLabel(button, original);
        schedule();
      }, 3000);
    }
  }

  function createActionButton(marker, label, title, action, assistant, schedule, site) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = ACTION_CLASS;
    button.setAttribute(marker, 'true');
    button.setAttribute('data-turn-action-width', 'content');
    button.setAttribute('aria-label', label);
    button.title = title;
    button.dataset.ccsLongArticleDefaultLabel = label;
    button.dataset.ccsLongArticleEnabledTitle = title;
    const spinner = document.createElement('span');
    spinner.className = SPINNER_CLASS;
    spinner.setAttribute('aria-hidden', 'true');
    const labelNode = document.createElement('span');
    labelNode.className = LABEL_CLASS;
    labelNode.textContent = label;
    button.append(spinner, labelNode);
    button.addEventListener('click', () => void runAction(button, action, assistant, schedule, site));
    return button;
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      [${ACTIONS_MARKER}] { flex-wrap: wrap; min-width: 0; max-width: 100%; }
      .${ACTION_CLASS} {
        display: inline-flex; align-items: center; gap: 5px; min-height: 28px; padding: 3px 8px;
        box-sizing: border-box; flex: 0 0 auto; width: max-content; min-width: 0; max-width: 100%; height: auto;
        border: 0; border-radius: 7px; background: transparent; color: inherit;
        cursor: pointer; font: 500 12px/1.2 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
        opacity: .82; white-space: normal; overflow-wrap: anywhere;
      }
      .${LABEL_CLASS} { min-width: 0; }
      .${ACTION_CLASS}:hover:not(:disabled) { background: color-mix(in srgb, currentColor 8%, transparent); opacity: 1; }
      .${ACTION_CLASS}:focus-visible { outline: 2px solid color-mix(in srgb, currentColor 42%, transparent); outline-offset: 2px; }
      .${ACTION_CLASS}:disabled { cursor: wait; opacity: .55; }
      .${SPINNER_CLASS} {
        display: none; width: 11px; height: 11px; box-sizing: border-box; flex: 0 0 auto;
        border: 2px solid color-mix(in srgb, currentColor 28%, transparent);
        border-top-color: currentColor; border-radius: 50%;
        animation: ccs-long-article-spin 720ms linear infinite;
      }
      [${ACTIONS_MARKER}][${FLOATING_MARKER}] { gap: 8px; flex-wrap: nowrap; }
      [${FLOATING_MARKER}] .${ACTION_CLASS} {
        padding: 3px 12px; border-radius: 14px; background: #a8c7fa; color: #062e6f; opacity: 1;
        box-shadow: 0 1px 4px rgb(0 0 0 / 30%);
      }
      [${FLOATING_MARKER}] .${ACTION_CLASS}:hover:not(:disabled) { background: #c2d9fc; }
      [${FLOATING_MARKER}] .${ACTION_CLASS}:focus-visible { outline-color: #a8c7fa; }
      [${FLOATING_MARKER}] .${ACTION_CLASS}:disabled { opacity: .7; }
      [${ACTIONS_MARKER}][data-ccs-long-article-state="generating"] .${SPINNER_CLASS},
      [${ACTIONS_MARKER}][data-ccs-long-article-state="settling"] .${SPINNER_CLASS},
      .${ACTION_CLASS}[data-ccs-long-article-busy="true"] .${SPINNER_CLASS} { display: inline-block; }
      @keyframes ccs-long-article-spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) { .${SPINNER_CLASS} { animation-duration: 1.8s; } }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function removeActions(assistant) {
    const prior = stability.get(assistant);
    if (prior?.timer) window.clearTimeout(prior.timer);
    stability.delete(assistant);
    actionGroups.get(assistant)?.remove();
    actionGroups.delete(assistant);
  }

  function ensureActions(assistant, candidate, schedule, site) {
    let actions = actionGroups.get(assistant);
    if (!actions) {
      actions = document.createElement('span');
      actions.setAttribute(ACTIONS_MARKER, 'true');
      actions.style.display = 'inline-flex';
      actions.style.alignItems = 'center';
      actions.style.verticalAlign = 'middle';
      actions.append(
        createActionButton(
          X_MARKER,
          '注入X草稿',
          '打开专用 X Articles 标签页并写入草稿；遇到已有内容会停止，不会自动发布',
          'ccsCreateXArticleDraft',
          assistant,
          schedule,
          site
        ),
        createActionButton(
          COVER_MARKER,
          '生成封面',
          '用完整文章生成封面，风格跟随侧边栏置顶的封面风格（未置顶时用默认的墨清风格）；打开 ChatGPT 并填入提示词，不会自动发送',
          'ccsCreateLongArticleCover',
          assistant,
          schedule,
          site
        )
      );
      actionGroups.set(assistant, actions);
    }
    candidate.place(actions);
    return actions;
  }

  function consider(site, assistant, schedule) {
    const candidate = site.inspect(assistant);
    if (!candidate) {
      removeActions(assistant);
      return;
    }
    const actions = ensureActions(assistant, candidate, schedule, site);
    const signature = candidate.signature || '';
    let record = stability.get(assistant);
    if (!record) {
      record = { signature, since: 0, timer: 0, wasStreaming: false };
      stability.set(assistant, record);
    }
    if (candidate.streaming) {
      if (record.timer) window.clearTimeout(record.timer);
      record.signature = signature;
      record.since = 0;
      record.timer = 0;
      record.wasStreaming = true;
      setActionsState(actions, 'generating');
      return;
    }
    if (record.wasStreaming || record.signature !== signature || !record.since) {
      if (record.timer) window.clearTimeout(record.timer);
      record.signature = signature;
      record.since = Date.now();
      record.wasStreaming = false;
      record.timer = window.setTimeout(schedule, STABLE_MS + 30);
      setActionsState(actions, 'settling');
      return;
    }
    if (Date.now() - record.since < STABLE_MS) {
      setActionsState(actions, 'settling');
      return;
    }
    record.timer = 0;
    const article = candidate.article();
    if (article && record.conceptsSignature !== signature) {
      // 成品就绪即记录加粗概念（近期概念记忆），与按钮状态无关；同一篇只记一次
      record.conceptsSignature = signature;
      rememberConcepts(article.bodyHtml);
    }
    setActionsState(actions, article ? 'ready' : 'unavailable');
  }

  function rememberConcepts(bodyHtml) {
    try {
      const memory = globalThis.CCSRewriteConceptMemory;
      if (!memory?.extractConceptsFromHtml || !memory.recordConcepts) return;
      const concepts = memory.extractConceptsFromHtml(bodyHtml);
      if (concepts.length) void memory.recordConcepts(concepts);
    } catch (_) { /* 记忆失败不影响主流程 */ }
  }

  function start(site = chatGptSite) {
    try {
      if (window.top !== window || !site.isSupportedPage()) return () => {};
    } catch (_) {
      return () => {};
    }
    ensureStyles();
    let scheduled = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      // 后台标签页里 requestAnimationFrame 不触发：页面隐藏时改用定时器，保证切回前按钮已重建
      nextFrame(() => {
        scheduled = false;
        for (const assistant of actionGroups.keys()) {
          if (!assistant.isConnected) removeActions(assistant);
        }
        site.responses().forEach((assistant) => consider(site, assistant, schedule));
      });
    };
    const stopWatching = site.watch ? site.watch(schedule) : () => {};
    let repositioning = false;
    const reposition = () => {
      if (repositioning) return;
      repositioning = true;
      nextFrame(() => {
        repositioning = false;
        site.reposition();
      });
    };
    if (site.reposition) {
      // scroll 不冒泡，在 document 上用捕获阶段才收得到内层滚动区的滚动；后台标签页不派发 scroll，切回前台时补一次
      document.addEventListener('scroll', reposition, { capture: true, passive: true });
      document.addEventListener('visibilitychange', reposition);
      window.addEventListener('resize', reposition);
    }
    const observer = new MutationObserver((mutations) => {
      const onlyOwnStateChanges = mutations.every((mutation) =>
        mutation.target instanceof Element && Boolean(mutation.target.closest(`[${ACTIONS_MARKER}]`))
      );
      if (!onlyOwnStateChanges) schedule();
    });
    observer.observe(document.documentElement, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'disabled',
        'aria-disabled',
        'aria-busy',
        ...ChatGptDom.ATTACHMENT_OBSERVED_ATTRIBUTES,
        'data-streaming',
        'data-is-streaming',
        'data-generating',
        'data-loading',
        'data-state',
        'data-status'
      ]
    });
    window.addEventListener('popstate', schedule);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener('popstate', schedule);
      document.removeEventListener('scroll', reposition, { capture: true });
      document.removeEventListener('visibilitychange', reposition);
      window.removeEventListener('resize', reposition);
      stopWatching();
      for (const assistant of actionGroups.keys()) removeActions(assistant);
    };
  }

  window.CCSModules.LongArticleActions = {
    articleFromMarkdown,
    articleFromRenderedRoot,
    candidateFor,
    extractArticle,
    isArticleRewritePromptText,
    isSupportedPage,
    replaceArticlePayloadTa,
    start,
    validArticle
  };
  start();
})();
