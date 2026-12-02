// Mod 전체 흐름: 가져오기 → 연결 → 질문 → 화면. 네 가지 화면에서 같은 본문이 그려지는지도 본다.
import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const NOW = 1_800_000_000_000

const TEMPLATE = [
  '# Agent Task Template',
  '## Title',
  '통합 테스트 자동화',
  '## Home path',
  '/home/pyhu26/project/temp',
  '## Prompt',
  '테스트 기획서를 먼저 작성한다.',
  '## Ref',
  '- /abs/WBS.xlsx',
  '## Task',
  '- [ ] [T01] 기획서 작성',
  '- [x] [T02] 환경 준비',
  '- [ ] [T03] 테스트 진행',
].join('\n')

const PANE = {
  plugin: 'dashboard',
  component: 'Pane',
  requestId: 'adash',
  props: {
    title: 'Agent Dashboard',
    isFocused: false,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

/** 테스트가 세션이 바뀐 것처럼 보이게 하려고 바꾸는 값. world()를 부를 때마다 처음 값으로 돌아간다. */
let SESSION_ID = 'sess-0001-aaaa'
/** fs.read가 돌려주는 원본 글. 테스트가 원본이 바뀐 것처럼 보이게 하려고 바꾼다. */
let SOURCE_TEXT = ''

function world(on: On, template = TEMPLATE, seed: Record<string, unknown> = {}) {
  SESSION_ID = 'sess-0001-aaaa'
  SOURCE_TEXT = template
  const clock = mock.clock(on, { now: NOW })
  mock.store(on, seed)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: SESSION_ID }))
  on('session.version', () => ({ value: { version: '2.1.332', base: '2.1.332', builtAt: '' } }))
  on('session.machine', () => ({
    value: { sysname: 'Linux', release: '6.6.0-microsoft-standard-WSL2', machine: 'x86_64', packageManagers: [], runtimes: [] },
  }))
  on('session.cwd', () => ({ value: '/home/pyhu26/project/temp' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1000, percent: 12 }, rateLimits: [] } }))
  on('command.register', (_, e) => ({ value: { command: (e as { name: string }).name } }))
  on('tool.register', () => ({ value: { tool: 'mcp__dashboard__adash_task' } }))
  on('agent.list', () => ({ value: [] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('fs.read', () => ({ value: SOURCE_TEXT }))
  return clock
}

type Cmd = (input: { command: string; args?: string }) => Promise<{ text?: string }>

/** 명령 실행 호출. origin·presentation은 엔진이 채우는 값이라 테스트에서는 생략한다. */
const runner =
  ($: unknown) =>
  async (command: string, args = ''): Promise<{ text: string }> => {
    const call = ($ as { command: { run: Cmd } }).command.run
    const out = await call({ command, args })
    return { text: out.text ?? '' }
  }

const jobIdOf = (text: string): string => /(j-[0-9a-f]{8})/.exec(text)?.[1] ?? ''

const START = { cwd: '/home/pyhu26/project/temp', surface: 'terminal', isInteractive: true } as const

test('가져오기 → 같은 원본 재가져오기는 변경 없음', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const first = await run('adash-import', '/t/a.md')
  expect(first.text).toContain('가져왔습니다')
  expect(first.text).toContain('Task 3개')
  const again = await run('adash-import', '/t/a.md')
  expect(again.text).toContain('변경 없음')
})

test('Title이 없으면 후보만 제안하고 가져오지 않는다', async ($, on) => {
  const run = runner($)
  world(on, '## Home path\n/home/a\n## Task\n- [ ] 할 일')
  await $.session.start(START)
  const out = await run('adash-import', '/t/my-job.md')
  expect(out.text).toContain('Title이 없어 가져오지 않았습니다')
  expect(out.text).toContain('my-job')
  const list = await run('adash-link')
  expect(list.text).toContain('가져온 작업이 없습니다')
})

test('연결 → 질문 중에는 답변 필요, 해결되면 해제. 확인은 해결이 아니다', async ($, on) => {
  const run = runner($)
  const clock = world(on)
  let release = (): void => {}
  const gate = new Promise<void>(r => {
    release = r
  })
  on('tool.call', async () => {
    await gate
    return { result: {} }
  })
  await $.session.start(START)
  const imported = await run('adash-import', '/t/a.md')
  const jobId = jobIdOf(imported.text)
  const linked = await run('adash-link', jobId)
  expect(linked.text).toContain('연결했습니다')
  expect(linked.text).toContain('잔여 2/3')

  // 모델이 질문을 던지면 호출이 열려 있는 동안 질문이 기록된다.
  const asking = ($ as unknown as { tool: { call: (i: unknown) => Promise<unknown> } }).tool.call({
    tool: 'AskUserQuestion',
    questions: [
      {
        question: '계속할까요?',
        header: '확인',
        multiSelect: false,
        options: [
          { label: '예', description: '' },
          { label: '아니오', description: '' },
        ],
      },
    ],
  })
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
  await clock.advance(400)
  await run('adash')

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /답변 \[1\/1\]/ })).toBeDefined()
    // 답변 필요 행: 한 칸 기호 `?` 하나. 질문 내용·대기 시간 줄은 행에 없다.
    expect(await ui.find({ type: 'Text', text: /^\?$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /계속할까요/ })).toBeUndefined()
    await ui.unmount()
  }

  // 확인 버튼은 움직임만 끈다. 질문은 그대로 남는다.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const inbox = await ui.find({ key: 'tab-inbox' })
  expect(inbox).toBeDefined()
  await ui.press({ key: 'tab-inbox' })
  const ack = await ui.find({ type: 'Button', text: /확인/ })
  expect(ack).toBeDefined()
  await ui.press({ key: ack?.key as string })
  expect(await ui.find({ type: 'Text', text: /확인함/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /! 답변 필요/ })).toBeDefined()
  await ui.unmount()

  // 질문 소유 세션의 호출이 끝나야 해결된다.
  release()
  await asking
  await clock.advance(400)
  await run('adash')
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await after.find({ type: 'Text', text: /답변 \[0\/0\]/ })).toBeDefined()
  await after.unmount()
})

test('좁은 화면에서도 타이틀·진행 표시가 한 줄에 보인다', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const imported = await run('adash-import', '/t/a.md')
  const jobId = jobIdOf(imported.text)
  await run('adash-link', jobId)
  await run('adash')
  const narrow = { ...PANE, props: { ...PANE.props, bodyColumns: 40 } }
  const ui = await $.ui.mount({ ...narrow, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Task \[2\/3\]/ })).toBeDefined()
  // 좁아도 작업 하나는 한 줄이다: 폴더 이름(경로의 마지막 폴더)과 Task 진행 표시(시작 전·완료·시작 전)가 같은 행에 나온다.
  expect(await ui.find({ type: 'Text', text: /temp/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /🔳✅🔳/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /미수집|K\b/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', text: /통합 테스트 자동화/ })).toBeDefined()
  await ui.unmount()
})

test('넓은 화면: 상태 기호·제목·경로·Task 진행 표시만 한 줄에 나온다', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const jobId = jobIdOf((await run('adash-import', '/t/a.md')).text)
  await run('adash-link', jobId)
  await run('adash')
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Button', text: /통합 테스트 자동화/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /🔳✅🔳/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /미수집|K\b/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('연결을 끊고 다시 연결하면 새 실행이 된다', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const imported = await run('adash-import', '/t/a.md')
  const jobId = jobIdOf(imported.text)
  await run('adash-link', jobId)
  await run('adash-unlink')
  // 연결을 끊으면 끝난 것이 아니므로 다시 연결하면 같은 Home 충돌이 아닌 새 실행이 된다.
  const again = await run('adash-link', jobId)
  expect(again.text).toContain('연결했습니다')
})

test('이어받으면 이전 세션이 남긴 질문은 중단 처리되고 답변 필요에서 빠진다', async ($, on) => {
  const run = runner($)
  const clock = world(on)
  let release = (): void => {}
  const gate = new Promise<void>(r => {
    release = r
  })
  on('tool.call', async () => {
    await gate
    return { result: {} }
  })
  await $.session.start(START)
  const jobId = jobIdOf((await run('adash-import', '/t/a.md')).text)
  await run('adash-link', jobId)

  // 첫 세션이 질문을 던진 채 끊긴다. 그 질문은 저장소에 미해결로 남는다.
  const asking = ($ as unknown as { tool: { call: (i: unknown) => Promise<unknown> } }).tool.call({
    tool: 'AskUserQuestion',
    questions: [{ question: '계속할까요?', header: '확인', multiSelect: false, options: [{ label: '예', description: '' }] }],
  })
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
  await clock.advance(400)
  await run('adash-unlink')
  await run('adash')
  const before = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await before.find({ type: 'Text', text: /답변 \[1\/1\]/ })).toBeDefined()
  await before.unmount()

  // 다른 세션 ID로 다시 시작해 같은 작업을 이어받는다.
  SESSION_ID = 'sess-0002-bbbb'
  await clock.advance(60_000)
  await $.session.start(START)
  const out = await run('adash-link', `${jobId} --continue`)
  expect(out.text).toContain('이어가기')
  expect(out.text).toContain('미해결 질문 1건을 중단 처리')
  await run('adash')
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await after.find({ type: 'Text', text: /답변 \[0\/0\]/ })).toBeDefined()
  expect(await after.find({ type: 'Text', text: /^\?$/ })).toBeUndefined()
  await after.unmount()

  release()
  await asking
})

test('행의 ✕를 누르면 대시보드에서 빠지고, 보관함을 켜면 ↩로 다시 넣을 수 있다 (기록은 지우지 않는다)', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const jobId = jobIdOf((await run('adash-import', '/t/a.md')).text)
  await run('adash-link', jobId)
  await run('adash')

  const first = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await first.find({ type: 'Text', text: /작업 \[1\]/ })).toBeDefined()
  const rm = await first.find({ type: 'Button', text: /✕/ })
  expect(rm).toBeDefined()
  await first.press({ key: rm?.key as string })
  await first.unmount()

  // 빠진 작업은 목록과 맨 위 요약에서 사라진다.
  const out = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await out.find({ type: 'Text', text: /작업 \[0\]/ })).toBeDefined()
  expect(await out.find({ type: 'Button', text: /통합 테스트 자동화/ })).toBeUndefined()
  // 기록은 그대로: 보관함을 켜면 다시 보이고, ✕ 대신 ↩가 나온다.
  await out.press({ key: 'archived' })
  await out.unmount()
  const shown = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await shown.find({ type: 'Button', text: /통합 테스트 자동화/ })).toBeDefined()
  expect(await shown.find({ type: 'Button', text: /✕/ })).toBeUndefined()
  const undo = await shown.find({ type: 'Button', text: /↩/ })
  expect(undo).toBeDefined()
  await shown.press({ key: undo?.key as string })
  await shown.unmount()

  // 다시 넣으면 보관함을 꺼도 계속 보인다.
  const back = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await back.find({ type: 'Text', text: /작업 \[1\]/ })).toBeDefined()
  expect(await back.find({ type: 'Button', text: /✕/ })).toBeDefined()
  await back.unmount()
})

test('/adash-title: 제목을 바꾸면 작업 정의와 실행 기록이 함께 바뀌고 번호가 행에 나온다', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const jobId = jobIdOf((await run('adash-import', '/t/a.md')).text)
  await run('adash-link', jobId)

  const out = await run('adash-title', `${jobId} 02. 화면별 메뉴얼 기능`)
  expect(out.text).toContain('제목을 바꿨습니다')
  expect(out.text).toContain('"통합 테스트 자동화" → "02. 화면별 메뉴얼 기능"')
  // 이전 제목으로 되돌리는 명령을 알려 준다.
  expect(out.text).toContain(`/adash-title ${jobId} 통합 테스트 자동화`)
  // 연결 목록(작업 정의)에도 바뀐 제목이 나온다.
  await run('adash-unlink')
  expect((await run('adash-link')).text).toContain('02. 화면별 메뉴얼 기능')

  await run('adash-link', `${jobId} --continue`)
  await run('adash')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // 행에는 제목 전체가 아니라 번호 `02`만 나온다.
  expect(await ui.find({ type: 'Text', text: /^ 02 *$/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /통합 테스트 자동화/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', text: /화면별 메뉴얼 기능/ })).toBeUndefined()
  await ui.unmount()

  // 되돌리기: 이전 제목으로 다시 바꾸면 번호가 없어져 제목 전체가 나온다.
  await run('adash-title', `${jobId} 통합 테스트 자동화`)
  const back = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await back.find({ type: 'Button', text: /통합 테스트 자동화/ })).toBeDefined()
  await back.unmount()
})

test('/adash-title: 잘못된 입력은 아무것도 바꾸지 않는다', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const jobId = jobIdOf((await run('adash-import', '/t/a.md')).text)
  expect((await run('adash-title')).text).toContain('사용법')
  expect((await run('adash-title', jobId)).text).toContain('사용법')
  expect((await run('adash-title', 'xyz 새 제목')).text).toContain('j-로 시작')
  expect((await run('adash-title', 'j-00000000 새 제목')).text).toContain('찾지 못했습니다')
  expect((await run('adash-title', `${jobId} 통합 테스트 자동화`)).text).toContain('이미 같은 제목')
  expect((await run('adash-link')).text).toContain('통합 테스트 자동화')
})

test('/adash-import --update: 바꾼 제목이 원래 제목으로 되돌아가지 않는다', async ($, on) => {
  const run = runner($)
  world(on)
  await $.session.start(START)
  const jobId = jobIdOf((await run('adash-import', '/t/a.md')).text)
  await run('adash-title', `${jobId} 04. 화면별 메뉴얼 열기 기능`)
  // 원본에 Task가 늘어난 상황에서 --update로 다시 가져온다.
  SOURCE_TEXT = `${TEMPLATE}\n- [ ] [T04] 새로 생긴 Task`
  const out = await run('adash-import', '/t/a.md --update')
  expect(out.text).toContain('갱신했습니다')
  expect(out.text).toContain('04. 화면별 메뉴얼 열기 기능')
  const list = (await run('adash-link')).text
  expect(list).toContain('04. 화면별 메뉴얼 열기 기능')
  expect(list).not.toContain('통합 테스트 자동화')
})

/**
 * 질문이 열린 채 프로세스가 끝나 다시 연결되는 상황을 저장소에 미리 넣어 둔다.
 * 세션은 sess-0001-aaaa(테스트의 현재 세션), Task는 모두 완료, 기록은 답변 대기에서 멈춰 있다.
 */
const STUCK_Q = 'toolu_01DLFLYGLB4rH2Bne4Ly1MXA'
function stuckQuestion(extraEvents: { at: number; text: string }[]) {
  const tasks = [
    { taskId: 'S1', sourceTaskId: 'S1', title: '끝난 일 1', state: 'completed', assigneeAgentId: null, approvalRequired: false, evidenceRefs: [] },
    { taskId: 'S2', sourceTaskId: 'S2', title: '끝난 일 2', state: 'completed', assigneeAgentId: null, approvalRequired: false, evidenceRefs: [] },
  ]
  const job = {
    schemaVersion: 1,
    jobId: 'j-stuck000',
    title: '멈춘 질문 작업',
    sourceRef: { kind: 'markdown', path: '/x/stuck.md' },
    sourceRevision: 'r',
    home: '/home/pyhu26/project/stuck',
    homeError: null,
    environmentId: 'wsl',
    prompt: '',
    refs: [],
    tasks,
    warnings: [],
    importedAt: NOW - 100_000,
  }
  const run = {
    schemaVersion: 1,
    runId: 'r-stuck000',
    jobId: 'j-stuck000',
    definitionSnapshot: job,
    createdAt: NOW - 100_000,
    ownerSessionId: 'sess-0001-aaaa',
    terminalRef: { cwd: job.home, surface: 'terminal' },
  }
  const snap = {
    schemaVersion: 1,
    runId: 'r-stuck000',
    sessionId: 'sess-0001-aaaa',
    collectorEpoch: NOW - 90_000,
    sequence: 9,
    runState: 'waiting_input',
    connectivity: 'connected',
    tasks,
    agents: [],
    agentsCollected: false,
    usage: { totals: null, byAgent: {}, minutes: {}, seen: [], observedSteps: 0, missingSteps: 0, firstObservedAt: null },
    contextPercent: null,
    updatedAt: NOW - 1000,
    heartbeatAt: NOW - 1000,
    cwd: job.home,
    events: [{ at: NOW - 80_000, text: '질문 발생' }, ...extraEvents],
  }
  const question = {
    questionId: STUCK_Q,
    revision: 1,
    runId: 'r-stuck000',
    sessionId: 'sess-0001-aaaa',
    kind: 'ask',
    text: 'UI 소스 폴더가 어디인가요?',
    options: [],
    sourceCallId: STUCK_Q,
    status: 'pending',
    createdAt: NOW - 80_000,
    resolvedAt: null,
  }
  return {
    'ad:v1:job:j-stuck000:definition': job,
    'ad:v1:run:r-stuck000:definition': run,
    'ad:v1:run:r-stuck000:session:sess-0001-aaaa': snap,
    'ad:v1:link:sess-0001-aaaa': { runId: 'r-stuck000' },
    [`ad:v1:question:${STUCK_Q}`]: question,
  }
}

test('버그: 질문 뒤 턴이 이어진 기록이 있으면 다시 연결할 때 해결로 닫고 완료로 보인다', async ($, on) => {
  const run = runner($)
  world(on, TEMPLATE, stuckQuestion([{ at: NOW - 60_000, text: '턴 시작' }, { at: NOW - 30_000, text: '턴 종료(answer)' }]))
  await $.session.start(START)
  await run('adash')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /답변 \[0\/0\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\?$/ })).toBeUndefined()
  // Task가 모두 끝났으므로 진행 중이 아니라 완료다(완료 작업은 기본 목록에서 숨는다).
  expect(await ui.find({ type: 'Text', text: /진행 \[0\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Task \[0\/2\]/ })).toBeDefined()
  await ui.unmount()
  // 저장소의 질문도 해결로 닫혔다. 수동 정리 명령이 더 할 일이 없다.
  expect((await run('adash-resolve', 'e4Ly1MXA')).text).toContain('미해결 질문이 없습니다')
})

test('버그: 기록이 없어 되살린 질문은 새 턴이 시작되면 해결로 정리된다', async ($, on) => {
  const run = runner($)
  const clock = world(on, TEMPLATE, stuckQuestion([]))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  await $.session.start(START)
  await run('adash')
  const before = await $.ui.mount({ ...PANE, surface: 'terminal' })
  // 이 프로세스에는 질문 호출이 없지만, 턴이 이어지기 전까지는 열린 질문으로 보인다.
  expect(await before.find({ type: 'Text', text: /답변 \[1\/1\]/ })).toBeDefined()
  await before.unmount()

  await $.turn.start({ text: '계속해 주세요', turnId: 't-1' })
  await clock.advance(400)
  await run('adash')
  const after = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await after.find({ type: 'Text', text: /답변 \[0\/0\]/ })).toBeDefined()
  await after.unmount()
  expect((await run('adash-resolve', 'e4Ly1MXA')).text).toContain('미해결 질문이 없습니다')
})

test('/adash-resolve: 남은 질문을 ID 끝자리로 해결로 바꾼다', async ($, on) => {
  const run = runner($)
  world(on, TEMPLATE, stuckQuestion([]))
  await $.session.start(START)
  await run('adash')
  expect((await run('adash-resolve')).text).toContain('질문 ID')
  expect((await run('adash-resolve', 'abc')).text).toContain('질문 ID')
  expect((await run('adash-resolve', 'zzzzzzzz')).text).toContain('미해결 질문이 없습니다')
  expect((await run('adash-resolve', 'e4Ly1MXA')).text).toContain('해결로 바꿨습니다')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /답변 \[0\/0\]/ })).toBeDefined()
  await ui.unmount()
})

/** 다른 터미널에서 이미 진행 중인 실행을 저장소에 미리 넣어 둔다. */
function otherTerminal(home: string) {
  const tasks = [
    { taskId: 'X1', sourceTaskId: 'X1', title: '다른 일', state: 'pending', assigneeAgentId: null, approvalRequired: false, evidenceRefs: [] },
  ]
  const job = {
    schemaVersion: 1,
    jobId: 'j-other000',
    title: '다른 터미널 작업',
    sourceRef: { kind: 'markdown', path: '/x/other.md' },
    sourceRevision: 'r',
    home,
    homeError: null,
    environmentId: 'wsl',
    prompt: '',
    refs: [],
    tasks,
    warnings: [],
    importedAt: NOW,
  }
  const run = {
    schemaVersion: 1,
    runId: 'r-other000',
    jobId: 'j-other000',
    definitionSnapshot: job,
    createdAt: NOW,
    ownerSessionId: 'sess-other',
    terminalRef: { cwd: home, surface: 'terminal' },
  }
  const snap = {
    schemaVersion: 1,
    runId: 'r-other000',
    sessionId: 'sess-other',
    collectorEpoch: NOW,
    sequence: 3,
    runState: 'running',
    connectivity: 'connected',
    tasks,
    agents: [],
    agentsCollected: false,
    usage: { totals: null, byAgent: {}, minutes: {}, seen: [], observedSteps: 0, missingSteps: 0, firstObservedAt: null },
    contextPercent: null,
    updatedAt: NOW,
    heartbeatAt: NOW,
    cwd: home,
    events: [],
  }
  return {
    'ad:v1:job:j-other000:definition': job,
    'ad:v1:run:r-other000:definition': run,
    'ad:v1:run:r-other000:session:sess-other': snap,
  }
}

test('T16 같은 Home에서 진행 중인 다른 터미널 작업이 있으면 연결을 막고, 명시하면 허용한다', async ($, on) => {
  const run = runner($)
  // 다른 터미널에서 이미 진행 중인 기록이 저장소에 있다.
  world(on, TEMPLATE, otherTerminal('/home/pyhu26/project/temp'))
  await $.session.start(START)
  const imported = await run('adash-import', '/t/a.md')
  const jobId = jobIdOf(imported.text)
  const blocked = await run('adash-link', jobId)
  expect(blocked.text).toContain('막았습니다')
  expect(blocked.text).toContain('다른 터미널 작업')
  const allowed = await run('adash-link', `${jobId} --allow-shared-home`)
  expect(allowed.text).toContain('연결했습니다')
})

test('다른 터미널 작업이 있으면 한 화면에 함께 보인다 (한 저장소를 두 세션이 나눠 쓰는 모양)', async ($, on) => {
  const run = runner($)
  world(on, TEMPLATE, otherTerminal('/home/pyhu26/project/elsewhere'))
  await $.session.start(START)
  const imported = await run('adash-import', '/t/a.md')
  await run('adash-link', jobIdOf(imported.text))
  await run('adash')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /작업 \[2\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /다른 터미널 작업/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', text: /통합 테스트 자동화/ })).toBeDefined()
  await ui.unmount()
})
