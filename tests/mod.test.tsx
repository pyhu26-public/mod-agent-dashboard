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

function world(on: On, template = TEMPLATE, seed: Record<string, unknown> = {}) {
  SESSION_ID = 'sess-0001-aaaa'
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
  on('fs.read', () => ({ value: template }))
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

test('좁은 화면에서도 타이틀·잔여 수가 보인다 (표 → 압축 목록)', async ($, on) => {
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
  // 둘째 줄에 폴더 이름(경로의 마지막 폴더)과 Task 진행 표시(남음·완료·남음)가 함께 나온다. Agent·Token은 행에 없다.
  expect(await ui.find({ type: 'Text', text: /temp +▫▪▫/ })).toBeDefined()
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
    expect(await ui.find({ type: 'Text', text: /▫▪▫/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /미수집|K\b|✅|🟩/ })).toBeUndefined()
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
