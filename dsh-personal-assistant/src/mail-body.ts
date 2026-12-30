import type { MessageStructureObject } from 'imapflow'

/**
 * 邮件正文的挑选、拆分与篇幅分配（纯函数，不碰网络）。
 *
 * 往来邮件每回复一次就把旧信整段再带一遍，按总字数硬截会让旧引用挤掉真正的新内容，
 * 还会把“新内容读全了、只是旧引用没带完”误报成没读完整。所以先拆开，再分别给篇幅。
 */
export const MAIL_TEXT_LIMITS = Object.freeze({
  /** 一轮交给模型的正文总字数；短邮件用不完的额度自动让给长邮件。 */
  total: 40_000,
  /** 单封新内容上限。 */
  fresh: 20_000,
  /** 旧引用默认只带最近一段作背景；新内容指着旧引用说话时才放宽。 */
  history: 6_000, historyWide: 20_000,
})

export interface TextPart { node: MessageStructureObject; /** 纯文本版为空时改读的 HTML 版。 */ html?: MessageStructureObject }
export interface MailStructure { parts: TextPart[]; attachments: string[]; images: number }
export interface MailText {
  fresh: string
  history: string
  /** 原文太大，没有全部下载。 */
  partial: boolean
  /** 新内容提到“见下方/批注”等，旧引用里可能夹着新话。 */
  refersHistory: boolean
  attachments: string[]
  images: number
}

/** 同一内容的纯文本版与 HTML 版只取一份；并列的多段正文全部保留。 */
export function mailStructure(root: MessageStructureObject): MailStructure {
  const attachments: string[] = []
  let images = 0
  let visited = 0
  const walk = (node: MessageStructureObject): TextPart[] => {
    if (++visited > 200) throw new Error('邮件 MIME 结构过大，保留待补取')
    const type = node.type.toLowerCase()
    const name = node.dispositionParameters?.filename || node.parameters?.name
    const attached = node.disposition?.toLowerCase() === 'attachment'
    // 附件、嵌套邮件和有文件名的文本都不下载，只如实列名。
    if (type.startsWith('image/') && !attached) { images++; return [] }
    if (attached || name || type === 'message/rfc822') { attachments.push(name || (type === 'message/rfc822' ? '附带的邮件' : '未命名附件')); return [] }
    if (type === 'text/plain' || type === 'text/html') return [{ node }]
    if (!type.startsWith('multipart/')) return []
    const children = (node.childNodes ?? []).map(walk).filter(list => list.length > 0)
    if (type !== 'multipart/alternative') return children.flat()
    const isPlain = (part: TextPart): boolean => part.node.type.toLowerCase() === 'text/plain'
    const plain = children.find(list => list.every(isPlain) && list.some(part => part.node.size !== 0))
    const rich = children.filter(list => list.some(part => !isPlain(part))).at(-1)
    if (!plain) return rich ?? children[0] ?? []
    const html = rich?.find(part => !isPlain(part))?.node
    return html && plain.length === 1 ? [{ node: plain[0]!.node, html }] : plain
  }
  return { parts: walk(root), attachments, images }
}

/** 各家客户端开始引用旧邮件的写法；只认带日期、收件人等成组特征的，避免把正文里的一句话当分界。 */
const QUOTE_STARTS = [
  /^[ \t>]*-{2,}[ \t]*(?:原始邮件|原邮件|回复的原邮件|回复的邮件|转发的邮件|转发邮件信息|original message|forwarded message)[ \t]*-{2,}/imu,
  /^[ \t>*]*(?:发件人|寄件者|from)[ \t*]*[:：][^\n]*\n(?:[^\n]*\n){0,4}?[ \t>*]*(?:发送时间|发送日期|日期|时间|收件人|sent|date|to)[ \t*]*[:：]/imu,
  /^[ \t>]*on\b[^\n]{4,200}(?:\n[^\n]{0,160})?\bwrote[:：][ \t]*$/imu,
  /^[^\n]{0,160}\d{4}[^\n]{0,160}(?:\n[^\n]{0,160})?写道[:：][ \t]*$/mu,
  /^>[^\n]*\n[ \t]*>/mu,
]
const FORWARD = /^\s*(?:(?:re|回复|答复)\s*[:：]\s*)*(?:fwd?|转发)\s*[:：]/iu
const REFERS_HISTORY = /[见如看][下红蓝]|下方|下面|以下|批注|标红|标注|[红蓝]字|in-?line|see below|below|highlight/iu

export function splitMailText(raw: string, subject: string): Pick<MailText, 'fresh' | 'history' | 'refersHistory'> {
  const text = raw.replace(/\r\n?/gu, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, ' ')
    .replace(/[ \t\u00a0]+$/gmu, '').replace(/\n{3,}/gu, '\n\n').trim()
  const starts = QUOTE_STARTS.map(pattern => text.search(pattern)).filter(index => index >= 0)
  const at = starts.length ? Math.min(...starts) : -1
  const fresh = at < 0 ? text : text.slice(0, at).trim()
  // 转发的原文就是要看的内容；没写新话的也不能当成空信。
  if (at < 0 || fresh === '' || FORWARD.test(subject)) return { fresh: text, history: '', refersHistory: false }
  return { fresh, history: text.slice(at).trim(), refersHistory: REFERS_HISTORY.test(fresh) }
}

/** 从短到长分配：短的全给，剩下的平分给长的。 */
function share(wants: number[], total: number): number[] {
  const result = wants.map(() => 0)
  let left = total
  const order = wants.map((_, index) => index).sort((a, b) => wants[a]! - wants[b]!)
  order.forEach((index, done) => {
    result[index] = Math.min(wants[index]!, Math.floor(left / (order.length - done)))
    left -= result[index]!
  })
  return result
}

const names = (items: string[]): string => {
  const shown = items.slice(0, 10).map(item => item.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 80)).join('、')
  return items.length > 10 ? `${shown} 等 ${items.length} 个` : shown
}

/** 先保证每封的新内容，剩余篇幅再给旧引用；缺了什么就说缺什么，不笼统说“未读完整”。 */
export function renderMailTexts(mails: readonly MailText[], total: number = MAIL_TEXT_LIMITS.total): Array<{ text: string; truncated: boolean }> {
  const fresh = share(mails.map(mail => Math.min(mail.fresh.length, MAIL_TEXT_LIMITS.fresh)), total)
  const history = share(mails.map(mail => Math.min(mail.history.length, mail.refersHistory ? MAIL_TEXT_LIMITS.historyWide : MAIL_TEXT_LIMITS.history)),
    total - fresh.reduce((sum, value) => sum + value, 0))
  return mails.map((mail, index) => {
    // 下载没到底但已见到旧引用：缺的只是更早的历史，新内容是全的。
    const truncated = fresh[index]! < mail.fresh.length || (mail.partial && mail.history === '')
    const historyCut = mail.history !== '' && (mail.partial || history[index]! < mail.history.length)
    return { truncated, text: [
      mail.history === '' ? mail.fresh.slice(0, fresh[index]) : `【本封新内容】\n${mail.fresh.slice(0, fresh[index])}`,
      truncated ? '[本封新内容过长，未完整提供；不要推断缺失部分，提醒用户查看原邮件。]' : '',
      history[index]! > 0 ? `【引用的历史往来：仅作背景】\n${mail.history.slice(0, history[index])}` : '',
      historyCut ? `[更早的历史引用已省略${mail.refersHistory ? '；新内容提到了下方或批注，若依据不足请提醒用户查看原邮件' : ''}。]` : '',
      mail.attachments.length ? `[附件未读取：${names(mail.attachments)}]` : '',
      mail.images ? `[正文图片 ${mail.images} 张未读取]` : '',
    ].filter(Boolean).join('\n\n') }
  })
}
