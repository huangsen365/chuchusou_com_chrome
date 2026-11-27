import { evaluate } from "./cdp.mjs"

// Gemini 速答回复的最小夹具（2026-10 真实页面结构）：<model-response> 正文在 message-content 的
// .markdown（生成中 aria-busy="true"）；writing block 落成 <code-block>，头部 .code-block-decoration 有
// 「Plaintext」标签和复制按钮；整条回复的复制按钮是 <message-actions> 里的 <copy-button>。
// A/B 两行在同一个 <p> 里用真实换行分隔（Gemini 用 pre-wrap 渲染，不是 <br>）。
export function geminiSelectAFixture() {
  const codeBlock = (text) => `<response-element class="no-md md-has-block-component"><code-block><div class="code-block">
      <div class="formatted-code-block-internal-container"><div class="animated-opacity">
        <div class="code-block-decoration header-formatted"><span>Plaintext</span><div class="buttons">
          <gem-icon-button arialabel="Download code"><button aria-label="Download code"><mat-icon fonticon="download">download</mat-icon></button></gem-icon-button>
          <gem-icon-button arialabel="Copy code"><button aria-label="Copy code"><mat-icon fonticon="content_copy">content_copy</mat-icon></button></gem-icon-button>
        </div></div>
        <pre><code role="text" data-test-id="code-content" class="code-container formatted">${text}</code></pre>
      </div></div></div></code-block></response-element>`
  const actions = `<div class="response-container-footer"><message-actions class="hide-on-print"><div class="actions-container-v2"><div class="buttons-container-v2">
      <gem-icon-button arialabel="Good response"><button aria-label="Good response">👍</button></gem-icon-button>
      <gem-icon-button arialabel="Redo"><button aria-label="Redo">↻</button></gem-icon-button>
      <copy-button><gem-icon-button arialabel="Copy"><button aria-label="Copy">⧉</button></gem-icon-button></copy-button>
      <gem-icon-button arialabel="Show more options"><button aria-label="Show more options">⋮</button></gem-icon-button>
    </div></div></message-actions></div>`
  const response = (id, body, busy = "false") => `<div class="conversation-container" id="${id}">
      <user-query><div class="query-text">请针对以下主题生成回答：夹具主题</div></user-query>
      <model-response><div class="response-container">
        <message-content><div class="markdown markdown-main-panel" aria-busy="${busy}" style="white-space:pre-wrap">${body}</div></message-content>
        ${actions}
      </div></model-response>
    </div>`
  const choices = "A：是否继续生成详细内容？\nB：是否需要将【短篇回答】和【中篇回答】改得更口语、更有活人感？"
  const fastAnswer = `<p>【短篇回答】</p>${codeBlock("这是 Gemini 代码块里的短篇回答。")}<p>【中篇回答】</p>${codeBlock("这是 Gemini 代码块里的中篇回答。")}<p id="gemini-choices">${choices}</p>`
  // 没标语言的代码块没有头部，框里直接是 pre > code
  const plainBlock = (text) => `<response-element class="no-md md-has-block-component"><code-block><div class="code-block"><div class="formatted-code-block-internal-container"><div class="animated-opacity"><pre><code role="text" data-test-id="code-content" class="code-container formatted">${text}</code></pre></div></div></div></code-block></response-element>`
  // 模型把草稿和自检过程漏进正文（2026-11 实测 1162b3b7…）：先一版短篇草稿（代码块），接着自检
  // （段落 + 有序列表）和草稿，最后才按结构重写一遍——回复里有三个代码块，收尾那段才是速答。
  // betweenFinalAnswers：夹在最终短篇和【中篇回答】之间的内容（收尾不干净的反例）
  const draftLeak = (betweenFinalAnswers = "") => [
    `<p>【短篇回答】</p>${plainBlock("这是用了禁用词的短篇草稿。")}`,
    "<p>（哦，等等，这个词全文不用！立刻改掉！）</p><p>让我重新检查约束：</p>",
    '<ol start="1"><li><p>禁用词全文不用。</p></li><li><p>约1句话，80字以内。</p></li></ol>',
    "<p>短篇草稿：\n这是改过的短篇草稿。</p><p>输出严格遵循第一轮输出结构要求。</p>",
    `<p>【短篇回答】</p>${plainBlock("这是 Gemini 重写后的短篇回答。")}${betweenFinalAnswers}`,
    `<p>【中篇回答】</p>${plainBlock("这是 Gemini 重写后的中篇第一段。\n\n这是 Gemini 重写后的中篇第二段。")}<p>${choices}</p>`
  ].join("")
  // 只有短篇放进了代码块，中篇直接写成段落（2026-11 实测 7fa8b16d…）
  const oneBlock = `<p>【短篇回答】</p>${codeBlock("这是 Gemini 只放进代码块的短篇回答。")}<p>【中篇回答】</p><p>这是直接写成段落的中篇第一段。</p><p>这是直接写成段落的中篇第二段。</p><p>${choices}</p>`
  // 反例：两篇都是段落，中篇里只是带了一段代码——这个块不是两篇正文之一
  const strayBlock = `<p>【短篇回答】</p><p>这是写成段落的短篇回答。</p><p>【中篇回答】</p><p>这是写成段落的中篇回答，后面带一段代码。</p>${codeBlock("print(1)")}<p>${choices}</p>`
  return `<!doctype html><meta charset="utf-8"><title>Gemini select-A fixture</title>
    <style>
      body { font: 16px/1.5 system-ui; }
      .buttons-container-v2 { display: flex; align-items: center; }
      .ql-editor { width: 720px; min-height: 120px; border: 1px solid #999; white-space: pre-wrap; }
    </style>
    <main>
      ${response("gemini-fast", fastAnswer)}
      ${response("gemini-plain", "<p>这是一条普通回答，没有速答结构。</p>")}
      ${response("gemini-streaming", fastAnswer.replace('id="gemini-choices"', ""), "true")}
      ${response("gemini-draft-leak", draftLeak())}
      ${response("gemini-draft-noisy", draftLeak("<p>字数统计：76字。</p>"))}
      ${response("gemini-one-block", oneBlock)}
      ${response("gemini-stray-block", strayBlock)}
    </main>
    <rich-textarea><div class="ql-editor ql-blank" contenteditable="true" role="textbox" aria-label="Enter a prompt for Gemini"><p><br></p></div></rich-textarea>
    <button class="send-button" type="button" aria-label="Send message">Send</button>
    <script>
      window.__geminiSends = 0
      document.querySelector('.send-button').addEventListener('click', () => { window.__geminiSends += 1 })
    </script>`
}

export async function verifyGeminiSelectA(cdp) {
  return evaluate(cdp, `(${(async function () {
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const assert = (condition, label) => { if (!condition) throw new Error(label) }
    const waitFor = async (predicate, label, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate()) return
        await delay(50)
      }
      throw new Error(label)
    }
    const marker = '[data-ccs-select-a-rewrite]'
    const turn = (id) => document.getElementById(id)
    const button = () => turn('gemini-fast').querySelector(marker)
    const composer = document.querySelector('rich-textarea .ql-editor')

    await waitFor(() => button(), 'Gemini 速答回复没有出现选A按钮')

    // 草稿和自检漏进正文：前面多一个草稿代码块，收尾那段完整 → 仍有按钮；收尾那段还夹着别的话 → 没有
    const leaked = turn('gemini-draft-leak')
    assert(leaked.querySelectorAll('code-block').length === 3, '草稿夹具应有三个代码块')
    await waitFor(() => leaked.querySelector(marker), '草稿漏进正文的 Gemini 速答回复没有出现选A按钮')
    assert(leaked.querySelector(marker).previousElementSibling?.tagName === 'COPY-BUTTON', '草稿回复的选A按钮没有紧跟在复制按钮后面')
    assert(!turn('gemini-draft-noisy').querySelector(marker), '收尾不干净的草稿回复不该有选A按钮')
    leaked.remove()
    turn('gemini-draft-noisy').remove()
    // 只有一篇放进了代码块：这个块正好是短篇正文 → 有按钮；正文里只是带了一段代码 → 没有
    const oneBlock = turn('gemini-one-block')
    assert(oneBlock.querySelectorAll('code-block').length === 1 && turn('gemini-stray-block').querySelectorAll('code-block').length === 1, '单块夹具应各有一个代码块')
    await waitFor(() => oneBlock.querySelector(marker), '只有短篇在代码块里的 Gemini 速答回复没有出现选A按钮')
    assert(oneBlock.querySelector(marker).previousElementSibling?.tagName === 'COPY-BUTTON' && !oneBlock.querySelector(marker).closest('code-block'), '单块回复的选A按钮位置不对')
    assert(!turn('gemini-stray-block').querySelector(marker), '正文里只带一段代码的回复不该有选A按钮')
    oneBlock.remove()
    turn('gemini-stray-block').remove()
    assert(button().previousElementSibling?.tagName === 'COPY-BUTTON', '选A按钮没有紧跟在整条回复的复制按钮后面')
    assert(!button().closest('code-block'), '选A按钮跑进了代码块')
    assert(!turn('gemini-plain').querySelector(marker), '普通回答不该有选A按钮')
    assert(!turn('gemini-streaming').querySelector(marker), '生成中的回复不该有选A按钮')
    assert(document.querySelectorAll(marker).length === 1, '选A按钮重复')

    // 生成结束（aria-busy 翻成 false）后按钮出现
    turn('gemini-streaming').querySelector('.markdown').setAttribute('aria-busy', 'false')
    await waitFor(() => turn('gemini-streaming').querySelector(marker), '生成结束后没有出现选A按钮')
    turn('gemini-streaming').remove()

    // A/B 不完整 → 按钮撤掉；恢复 → 回来
    const choices = document.getElementById('gemini-choices')
    const valid = choices.textContent
    choices.textContent = 'A：是否继续生成详细内容？\nB：普通的不完整选项。'
    await waitFor(() => !button(), '不完整 A/B 仍保留选A按钮')
    choices.textContent = valid
    await waitFor(() => button(), '恢复完整 A/B 后选A按钮没有回来')

    // 底栏重绘（Angular 重建 message-actions）→ 按钮回到复制按钮后面
    const footer = turn('gemini-fast').querySelector('message-actions')
    const rebuilt = footer.cloneNode(true)
    rebuilt.querySelectorAll(marker).forEach((node) => node.remove())
    footer.replaceWith(rebuilt)
    await waitFor(() => button()?.previousElementSibling?.tagName === 'COPY-BUTTON' && rebuilt.contains(button()), '底栏重绘后选A按钮没有恢复')

    // 点击 → 改写提示词进 Gemini 输入框，不自动发送
    button().click()
    await waitFor(() => (composer.innerText || '').includes('原始素材参考本次对话上下文。'), 'Gemini 输入框没有填入完整选A改写提示词', 8000)
    const filled = composer.innerText
    assert(filled.startsWith('选A并且按照提示词改写：'), 'Gemini 输入框缺少选A指令')
    assert(filled.includes('# 通用「GPT-4.5 感」原始素材深度改写提示词'), 'Gemini 输入框缺少改写模板')
    assert(!/\$\{[A-Za-z]+\}/.test(filled), 'Gemini 填入残留提示词变量')
    assert(window.__geminiSends === 0, '选A自动发送了提示词')
    await waitFor(() => !button().disabled, '填入后选A按钮没有恢复', 6000)

    // 输入框已有草稿 → 不覆盖
    composer.textContent = 'Gemini 页面里尚未发送的草稿。'
    composer.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: composer.textContent }))
    button().click()
    await waitFor(() => button().textContent.includes('填入失败'), 'Gemini 输入框有草稿时没有拒绝覆盖')
    assert(composer.textContent === 'Gemini 页面里尚未发送的草稿。' && window.__geminiSends === 0, 'Gemini 草稿被覆盖或被发送')
    return { ok: true }
  }).toString()})()`, { timeoutMs: 30_000 })
}
