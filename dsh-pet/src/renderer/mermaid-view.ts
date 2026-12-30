/**
 * 把 Markdown 里的 mermaid 代码块画成图。
 *
 * 画不出来（语法错、类型不支持）就保留源码，不影响阅读。文档不可信：`strict` 会转义标签、
 * 禁掉点击与脚本；页面的 CSP 也不允许任何内联脚本和网络请求。
 */
import mermaid from 'mermaid'

let initialized = false
let serial = 0

export async function drawDiagrams(root: HTMLElement): Promise<void> {
  const blocks = [...root.querySelectorAll<HTMLElement>('pre.language-mermaid')]
  if (blocks.length === 0) return
  if (!initialized) {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: 'neutral',
      fontFamily: "'Microsoft YaHei', 'Segoe UI', sans-serif" })
    initialized = true
  }
  for (const block of blocks) {
    try {
      const { svg } = await mermaid.render(`md-diagram-${++serial}`, block.textContent ?? '')
      const figure = document.createElement('div')
      figure.className = 'md-diagram'
      figure.innerHTML = svg
      block.replaceWith(figure)
    } catch (error) {
      console.warn('流程图画不出来，保留源码：', error instanceof Error ? error.message : String(error))
    }
  }
}
