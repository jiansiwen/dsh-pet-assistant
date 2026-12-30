/**
 * 口令式打断的行为契约：只有明确口令才停朗读。
 *
 * 这条规则来自现场问题：外放时助理自己的回声被当成插话，朗读频繁"说一半自己停了"。
 * 把"任何声音"改成"明确口令"，回声与闲聊就不再能打断朗读。
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { isDocEndCommand, isNarrationEcho, isNextSectionCommand, isStandaloneInterrupt, looksLikeDocQuestion, parseInterruptPhrase, planInterruptInput, plausibleDirectQuestion, preferDocQuestionTranscript, preferInterruptTranscript } from '../src/voice-conversation.ts'
import { DOC_QUESTION_WINDOW_MS, DocQuestionWindow } from '../src/voice-conversation.ts'

test('讲解插话的停一下进入后续听写，口令后直接带问题时只发送问题', () => {
  assert.deepEqual(planInterruptInput('停一下', true), { action: 'listen' })
  assert.deepEqual(planInterruptInput('停一下，这段什么意思？', true), { action: 'send', text: '这段什么意思？' })
  assert.deepEqual(planInterruptInput('这里是什么意思？', true), { action: 'direct' })
  assert.deepEqual(planInterruptInput('普通环境声', false), { action: 'ignore' })
  assert.deepEqual(planInterruptInput('暂停服务应该通知谁', false), { action: 'ignore' })
})

test('精修丢失明确口令时保留完整的流式口令，不补发未经精修的提问', () => {
  assert.equal(preferInterruptTranscript('一下。', '停一下'), '停一下')
  assert.equal(preferInterruptTranscript('这段文档', '休息一下'), '休息一下')
  assert.equal(preferInterruptTranscript('暂停一下，这段什么意思？', '停一下'), '暂停一下，这段什么意思？')
  assert.equal(preferInterruptTranscript('有人在读文档', '暂停服务应该通知谁'), '有人在读文档')
  assert.equal(preferInterruptTranscript('有人在读文档', '停一下，这段什么意思？'), '有人在读文档')
})

test('口令连着问题及口令后的问题，只从同一段音频的可对齐转写找回掉的开头', () => {
  const head = '提醒功能是怎么实现的？'
  const tail = '功能是怎么实现的。'
  const together = `停一下，${head}`
  for (const refined of [tail, `停一下，${tail}`]) {
    const preserved = preferInterruptTranscript(refined, together, ['读者'])
    assert.deepEqual(planInterruptInput(preserved, false, ['读者'], true), { action: 'send', text: head })
  }
  assert.equal(preferDocQuestionTranscript(tail, head), head)
  assert.equal(preferDocQuestionTranscript(head, tail), head)
  assert.equal(preferDocQuestionTranscript('功能是怎么设置的？', head), '功能是怎么设置的？')
  assert.equal(preferInterruptTranscript('有人在讨论怎么设置', together, ['读者']), '有人在讨论怎么设置')
})

test('固定打断词在讲解模式照常接管，点名说口令不发给模型', () => {
  const names = ['小潘', '读者']
  for (const text of ['停一下', '稍等一下', '暂停一下', '等等：', '等一下。', '停？', '打断一下', '读者，停一下', '小潘同学，等一下。']) {
    assert.equal(isStandaloneInterrupt(text, names), true, text)
    assert.deepEqual(planInterruptInput(text, false, names, true), { action: 'listen' }, text)
  }
  assert.equal(isStandaloneInterrupt('停一下，这段什么意思？'), false)
  assert.equal(isStandaloneInterrupt('暂停服务'), false)
  assert.deepEqual(planInterruptInput('读者，等等：第三段再讲一遍', false, names, true), { action: 'send', text: '第三段再讲一遍' })
  assert.deepEqual(planInterruptInput('读者，休息一下', false, names, true), { action: 'rest' })
  assert.equal(isNarrationEcho('停', '这里是停车场。'), false)
  assert.equal(isNarrationEcho('停。', '停。'), true)
})

test('6 秒只等开口；说完在慢转写中跨过旧的 12 秒截止也不续讲', () => {
  const prompt = new DocQuestionWindow('本场讲解', true)
  assert.equal(prompt.waitForSpeech(1_000), 6_000)
  assert.equal(prompt.waitForSpeech(6_000), 1_000)
  prompt.startedSpeech()
  assert.equal(prompt.waitForSpeech(7_000), null)
  assert.equal(prompt.waitForSpeech(18_700), null, '模拟现场慢转写期间仍保留提问窗口')
  prompt.settledSpeech()
  assert.equal(prompt.waitForSpeech(18_800), 0, '若内容无效，已过静默期限就续讲，不让噪声无限续时')
})

test('口令暂停等待 6 秒；下一段与结束指令 Narrow Match，不误伤讨论', () => {
  assert.equal(DOC_QUESTION_WINDOW_MS, 6000)
  for (const text of ['下一段', '下一个', ' 下一段。 ']) assert.equal(isNextSectionCommand(text), true, text)
  for (const text of ['下一段讲什么', '下一个问题', '继续']) assert.equal(isNextSectionCommand(text), false, text)
  for (const text of ['结束', '结束讲解', ' 结束。 ']) assert.equal(isDocEndCommand(text), true, text)
  for (const text of ['结束讨论', '结束会议', '继续']) assert.equal(isDocEndCommand(text), false, text)
  assert.equal(isDocEndCommand('嗯，停止演讲关闭文档。'), true)
  assert.equal(isDocEndCommand('结束演讲，然后关闭这份文档。'), true)
  assert.equal(isDocEndCommand('讲完就关闭文档吗？'), false)
})

test('直接提问的门槛：咳嗽、单字回声、被截断的口令尾巴都不打断讲解', () => {
  assert.equal(plausibleDirectQuestion('第三段再讲一遍'), true)
  assert.equal(plausibleDirectQuestion('为什么'), true)
  assert.equal(plausibleDirectQuestion('嗯'), false)
  assert.equal(plausibleDirectQuestion('啊？'), false)
  assert.equal(plausibleDirectQuestion('い下。'), false, '"停一下"只识别出尾巴时不能当提问')
  assert.equal(plausibleDirectQuestion('。。。'), false)
  assert.equal(plausibleDirectQuestion('   '), false)
})

describe('parseInterruptPhrase', () => {
  for (const word of ['停一下', '等等', '等一下', '打断一下', '暂停', '停下来', '别说了', '先别说', '安静一下', '停', '停！',
    '暂停一下', '稍等一下', '稍等', '等会', '等会儿', '先停一下']) {
    test(`识别口令「${word}」`, () => {
      const result = parseInterruptPhrase(word)
      assert.equal(result.matched, true, `${word} 应被识别为打断口令`)
    })
  }

  for (const word of ['稍微等一下', '请你停一下', '麻烦先停一下', '我说停一下', '嗯，停一下']) {
    test(`带客套前缀的口令「${word}」也识别`, () => {
      assert.equal(parseInterruptPhrase(word).matched, true, `${word} 应被识别为打断口令`)
      assert.equal(parseInterruptPhrase(word).rest, '', '整句只有口令时不该残留"问题"')
    })
  }

  test('真提问里出现"停一下"不算口令', () => {
    assert.equal(parseInterruptPhrase('为什么停一下就没声了').matched, false)
  })

  test('口令后面带的问题原样保留', () => {
    assert.deepEqual(parseInterruptPhrase('停一下，这一段是什么意思'), { matched: true, rest: '这一段是什么意思' })
    assert.deepEqual(parseInterruptPhrase('等等，重讲一下第三页'), { matched: true, rest: '重讲一下第三页' })
  })

  for (const text of ['嗯', '你好', '今天的计划是什么', '停车场怎么走', '停下来看看这个功能']) {
    test(`普通内容不打断：「${text}」`, () => {
      const result = parseInterruptPhrase(text)
      // 「停下来看看这个功能」以口令词开头：按口令处理，rest 交给后续问答。
      if (text.startsWith('停下来')) {
        assert.equal(result.matched, true)
        assert.equal(result.rest, '看看这个功能')
        return
      }
      assert.equal(result.matched, false)
    })
  }

  test('空白与只有标点时不打断', () => {
    assert.equal(parseInterruptPhrase('   ').matched, false)
    assert.equal(parseInterruptPhrase('。').matched, false)
  })
})

describe('休息口令', () => {
  test('休息一下进入休息，与提问暂停分开', () => {
    assert.deepEqual(planInterruptInput('休息一下', true), { action: 'rest' })
    assert.deepEqual(planInterruptInput('大家休息一下', true), { action: 'rest' })
    assert.deepEqual(planInterruptInput('休息一会儿', false), { action: 'rest' })
    assert.deepEqual(planInterruptInput('我们休息一下', true), { action: 'rest' })
    assert.deepEqual(planInterruptInput('停一下', true), { action: 'listen' }, '停一下仍是提问暂停')
  })
  test('讨论里带休息字样不误判成休息', () => {
    assert.notEqual(planInterruptInput('我们休息讨论一下这个问题', true).action, 'rest')
    assert.notEqual(planInterruptInput('休息区在哪', true).action, 'rest')
  })
})

describe('念稿回声门禁', () => {
  test('口令落在正在念的段落里判回声', () => {
    assert.equal(isNarrationEcho('停一下', '请大家停一下，注意这里的配置。'), true)
    assert.equal(isNarrationEcho('等一下', '我们等一下再看结果。'), true)
    assert.equal(isNarrationEcho('稍微等一下', '我们稍微等一下再看。'), true, '客套前缀剥掉后仍判回声')
  })
  test('念的段落里没有口令则不算回声（真打断放行）', () => {
    assert.equal(isNarrationEcho('停一下', '这一段讲音频处理的流程。'), false)
    assert.equal(isNarrationEcho('停一下', ''), false)
  })
  test('非口令不参与回声判定', () => {
    assert.equal(isNarrationEcho('这段什么意思', '这段什么意思呢'), false)
  })
  test('真人的问题与稿子不同，不能因为稿子也含口令就丢掉整句', () => {
    assert.equal(isNarrationEcho('停一下，这页为什么这样安排？', '请大家停一下，注意这里的配置。'), false)
    assert.equal(isNarrationEcho('停一下，注意这里的配置。', '请大家停一下，注意这里的配置。'), true)
    assert.equal(isNarrationEcho('休息一下', '第二部分结束后，我们休息一下。'), true)
  })
})

describe('举手式打断', () => {
  const names = ['小潘', '读者']
  test('先打招呼再提问：停下来并把问题送出去', () => {
    assert.deepEqual(planInterruptInput('请问这个数据从哪来的？', false), { action: 'send', text: '这个数据从哪来的？' })
    assert.deepEqual(planInterruptInput('不好意思，我问一下，日报会发给谁', false), { action: 'send', text: '日报会发给谁' })
    assert.deepEqual(planInterruptInput('小潘，这页的架构怎么理解', false, names), { action: 'send', text: '这页的架构怎么理解' })
    assert.deepEqual(planInterruptInput('读者同学，我想请教一下安全怎么做', false, names), { action: 'send', text: '安全怎么做' })
  })
  test('只打了招呼：停下来等问题', () => {
    for (const text of ['我有个问题', '请问一下', '不好意思，我有个小问题。', '不好意思，停一下', '小潘']) {
      assert.deepEqual(planInterruptInput(text, false, names), { action: 'listen' }, text)
    }
  })
  test('旁人闲聊、念标题、没有招呼的半句话不打断', () => {
    for (const text of ['问他一下就知道了', '我问一下他', '有问题的地方已经改了', '小潘同学功能介绍', '这个问题之前讨论过', '那个会议室几点', '你好']) {
      assert.deepEqual(planInterruptInput(text, false, names), { action: 'ignore' }, text)
    }
  })
  test('稿子里的"请问"和名字被麦克风录回来不算打断，真人问的照样算', () => {
    const narration = '请问大家平时怎么写日报？小潘，帮我总结今天的工作。'
    assert.equal(isNarrationEcho('请问大家平时怎么写日报', narration, names), true)
    assert.equal(isNarrationEcho('小潘，帮我总结今天的工作', narration, names), true)
    assert.equal(isNarrationEcho('请问日报发给谁', narration, names), false)
    assert.equal(isNarrationEcho('小潘，这页怎么理解', narration, names), false)
  })
})

test('现场讲解忽略房间闲聊，保留点名和主动举手', () => {
  const plan = (text: string) => planInterruptInput(text, true, ['读者', '小潘'], true)
  for (const text of ['我爱我的幼儿园。', '请问你今天几点走？', '我有个问题想问你', '这段内容怎么理解？', '等一下，我去拿水。', '小潘同学功能介绍']) {
    assert.deepEqual(plan(text), { action: 'ignore' }, text)
  }
  assert.deepEqual(plan('读者，再举个例子'), { action: 'send', text: '再举个例子' })
  assert.deepEqual(plan('我有个问题，再举个例子'), { action: 'send', text: '再举个例子' })
  assert.deepEqual(plan('请问，这段是什么意思？'), { action: 'send', text: '这段是什么意思？' })
  assert.deepEqual(plan('小潘同学'), { action: 'listen' })
  assert.deepEqual(plan('读者请问一下，这页讲了什么？'), { action: 'send', text: '这页讲了什么？' })
  assert.deepEqual(plan('停一下，这段是什么意思？'), { action: 'send', text: '这段是什么意思？' })
  assert.equal(looksLikeDocQuestion('我爱我的幼儿园'), false)
  assert.equal(looksLikeDocQuestion('介绍一下语音唤醒'), true)
  assert.equal(looksLikeDocQuestion('这段是什么意思'), true)
})
