// 설계안 18장 검증 시나리오 중 순수 계산으로 확인할 수 있는 것들.
import { expect, test } from 'claude-code/testing'

import type {
  JobDefinition,
  Question,
  Records,
  RunDefinition,
  SessionSnapshot,
  TaskItem,
} from '../types'
import type { RunView } from '../src/domain'
import {
  STALE_MS,
  STATUS_SYMBOLS,
  SYMBOL_SET,
  TASK_MARKS,
  TASK_MARK_W,
  TASK_SET,
  applyUsage,
  badgeOf,
  canComplete,
  clip,
  countAgents,
  countTasks,
  displayWidth,
  effectiveConnectivity,
  emptyLedger,
  folderName,
  formatWait,
  homeConflicts,
  jobNumber,
  latestRuns,
  matchesFilter,
  pad,
  progressText,
  remainingText,
  rowCells,
  rowLine,
  rowLayout,
  rowPrefixWidth,
  sortRuns,
  sparkline,
  statusSymbol,
  summarize,
  supersedeQuestions,
  taskGlyphs,
  turnActivityAfter,
  unacknowledged,
  usageText,
} from '../src/domain'
import {
  applyDiff,
  buildJob,
  diffTasks,
  hasDiff,
  parseArgs,
  parseTemplate,
  pickCanvasNode,
  validateHome,
} from '../src/importer'

const NOW = 1_000_000_000_000

const task = (id: string, state: TaskItem['state'] = 'pending', title = `작업 ${id}`): TaskItem => ({
  taskId: id,
  sourceTaskId: id,
  title,
  state,
  assigneeAgentId: null,
  approvalRequired: false,
  evidenceRefs: [],
})

const job = (id: string, tasks: TaskItem[], home = '/home/u/p'): JobDefinition => ({
  schemaVersion: 1,
  jobId: id,
  title: `작업 ${id}`,
  sourceRef: { kind: 'markdown', path: `/x/${id}.md` },
  sourceRevision: 'r',
  home,
  homeError: null,
  environmentId: 'wsl',
  prompt: '',
  refs: [],
  tasks,
  warnings: [],
  importedAt: NOW,
})

const run = (j: JobDefinition, runId = `r-${j.jobId}`, createdAt = NOW): RunDefinition => ({
  schemaVersion: 1,
  runId,
  jobId: j.jobId,
  definitionSnapshot: j,
  createdAt,
  ownerSessionId: 's1',
  terminalRef: { cwd: j.home, surface: 'terminal' },
})

const snap = (r: RunDefinition, patch: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  schemaVersion: 1,
  runId: r.runId,
  sessionId: `s-${r.runId}`,
  collectorEpoch: NOW,
  sequence: 1,
  runState: 'running',
  connectivity: 'connected',
  tasks: r.definitionSnapshot.tasks,
  agents: [],
  agentsCollected: false,
  usage: emptyLedger(),
  contextPercent: null,
  updatedAt: NOW,
  heartbeatAt: NOW,
  cwd: r.definitionSnapshot.home,
  events: [],
  ...patch,
})

const question = (q: Partial<Question> & { runId: string }): Question => ({
  questionId: 'q1',
  revision: 1,
  sessionId: 's',
  kind: 'ask',
  text: '계속할까요?',
  options: [],
  sourceCallId: 'q1',
  status: 'pending',
  createdAt: NOW,
  resolvedAt: null,
  ...q,
})

const records = (p: Partial<Records>): Records => ({
  jobs: [],
  runs: [],
  sessions: [],
  questions: [],
  builtAt: NOW,
  skipped: 0,
  keyCount: 0,
  ...p,
})

test('T01 템플릿에서 타이틀·Home·Task를 정확히 읽는다', () => {
  const md = [
    '# Agent Task Template',
    '## Title',
    '통합 테스트 자동화',
    '## Home path',
    '/home/pyhu26/project/temp',
    '## Prompt',
    '테스트 기획서를 먼저 작성한다.',
    '```md',
    '- [ ] [T99] 코드 블록 안 체크박스',
    '```',
    '## Ref',
    '- /absolute/path/to/WBS.xlsx',
    '## Task',
    '- [ ] [T01] 테스트 기획서 작성',
    '- [x] [T02] 검수 완료',
    '- [-] [T03] 취소한 일',
    '- [ ] ID 없는 일',
  ].join('\n')
  const p = parseTemplate(md)
  expect(p.title).toBe('통합 테스트 자동화')
  expect(p.home).toBe('/home/pyhu26/project/temp')
  expect(p.refs).toEqual(['/absolute/path/to/WBS.xlsx'])
  // Prompt 안의 코드 블록 체크박스는 Task가 아니다.
  expect(p.tasks.map(t => t.taskId)).toEqual(['T01', 'T02', 'T03', 'auto-01'])
  expect(p.tasks.map(t => t.state)).toEqual(['pending', 'completed', 'cancelled', 'pending'])
  expect(p.tasks[3]?.sourceTaskId).toBe(null)
})

test('T02 Task 10개 중 7개 완료는 "잔여 3/10 · 완료 7"', () => {
  const tasks = Array.from({ length: 10 }, (_, i) => task(`T${i}`, i < 7 ? 'completed' : 'pending'))
  const c = countTasks(tasks)
  expect(remainingText(c)).toBe('잔여 3/10 · 완료 7')
  expect(c.remaining).toBe(3)
})

test('취소한 Task는 분모에서 빼고 개수만 남긴다. 유효 Task가 0개면 완료율을 계산하지 않는다', () => {
  const c = countTasks([task('a', 'completed'), task('b', 'cancelled'), task('c', 'blocked')])
  expect(c).toEqual({ valid: 2, remaining: 1, done: 1, cancelled: 1 })
  expect(remainingText(countTasks([]))).toBe('Task 미정의')
  expect(remainingText(countTasks([task('x', 'cancelled')]))).toBe('Task 미정의')
})

test('Home 검증: 불명확한 절대경로와 환경이 다른 경로는 오류', () => {
  expect(validateHome('/home/pyhu26/project/temp', 'wsl')).toBe(null)
  expect(validateHome('home\\pyhu26\\project\\temp', 'wsl')).toBeTruthy()
  expect(validateHome('C:\\work\\a', 'wsl')).toBeTruthy()
  expect(validateHome('/home/a', 'windows')).toBeTruthy()
  expect(validateHome('C:\\work\\a', 'windows')).toBe(null)
  expect(validateHome('/home/a/../b', 'linux')).toBeTruthy()
  expect(validateHome('', 'linux')).toBeTruthy()
})

test('Canvas는 지정한 노드 하나만 읽는다', () => {
  const json = JSON.stringify({
    nodes: [
      { id: 'a', type: 'text', text: '## Title\nA' },
      { id: 'b', type: 'file', file: 'x.md' },
    ],
  })
  expect(pickCanvasNode(json, 'a')).toEqual({ kind: 'text', text: '## Title\nA' })
  expect(pickCanvasNode(json, 'b')).toEqual({ kind: 'file', file: 'x.md' })
  expect(pickCanvasNode(json, 'zz').kind).toBe('error')
  expect(pickCanvasNode('{', 'a').kind).toBe('error')
})

test('T10 같은 요청의 사용량은 한 번만 합산한다', () => {
  const u = { input: 100, output: 20, cacheRead: 300, cacheWrite: 0 }
  let l = emptyLedger()
  l = applyUsage(l, { eventId: 'e1', agentId: 'main', at: NOW, usage: u })
  const again = applyUsage(l, { eventId: 'e1', agentId: 'main', at: NOW, usage: u })
  expect(again).toBe(l)
  l = applyUsage(l, { eventId: 'e2', agentId: 'sub', at: NOW, usage: u })
  expect(l.totals).toEqual({ input: 200, output: 40, cacheRead: 600, cacheWrite: 0 })
  expect(l.byAgent.sub?.input).toBe(100)
  expect(l.observedSteps).toBe(2)
})

test('T11 미수집과 실제 0을 구분하고 부분 합계를 표시한다', () => {
  expect(usageText(emptyLedger())).toBe('미수집')
  const zero = applyUsage(emptyLedger(), {
    eventId: 'z',
    agentId: 'main',
    at: NOW,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })
  expect(usageText(zero)).toBe('관측 0')
  const partial = applyUsage(zero, { eventId: 'm', agentId: 'main', at: NOW, usage: null })
  expect(partial.missingSteps).toBe(1)
  expect(usageText(partial)).toBe('관측 0 · 일부 미수집')
})

test('sparkline은 첫 관측 이전을 공백으로 둔다', () => {
  const l = applyUsage(emptyLedger(), {
    eventId: 'a',
    agentId: 'main',
    at: NOW,
    usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 },
  })
  const s = sparkline(l, NOW, 5)
  expect(s.length).toBe(5)
  expect(s.slice(0, 4)).toBe('    ')
  expect(s.slice(4)).not.toBe(' ')
  expect(sparkline(emptyLedger(), NOW)).toBe('')
})

test('T09 Agent는 고유 ID로만 센다. 하위를 못 읽었으면 미수집', () => {
  const j = job('a', [task('T1')])
  const r = run(j)
  const ag = (id: string, state: 'running' | 'idle') => ({
    agentId: id,
    parentAgentId: null,
    role: 'Tester',
    description: '',
    state,
    startedAt: NOW,
    finishedAt: null,
  })
  const s = snap(r, { agents: [ag('x', 'running'), ag('x', 'running'), ag('y', 'idle')], agentsCollected: true })
  expect(countAgents(s, true)).toEqual({ running: 2, total: 3, collected: true })
  expect(countAgents(snap(r), true).collected).toBe(false)
})

test('T12 응답 종료만으로 실행을 완료로 보지 않는다', () => {
  expect(canComplete([task('a', 'completed'), task('b', 'pending')], 0)).toBe(false)
  expect(canComplete([task('a', 'completed')], 1)).toBe(false)
  expect(canComplete([], 0)).toBe(false)
  expect(canComplete([task('a', 'completed'), task('b', 'cancelled')], 0)).toBe(true)
})

test('T13 heartbeat가 끊기면 완료가 아니라 stale', () => {
  const r = run(job('a', [task('T1')]))
  const s = snap(r, { heartbeatAt: NOW })
  expect(effectiveConnectivity(s, NOW + STALE_MS - 1)).toBe('connected')
  expect(effectiveConnectivity(s, NOW + STALE_MS + 1)).toBe('stale')
  expect(effectiveConnectivity(snap(r, { heartbeatAt: null }), NOW)).toBe('unknown')
  expect(effectiveConnectivity(snap(r, { connectivity: 'disconnected' }), NOW)).toBe('disconnected')
  expect(effectiveConnectivity(undefined, NOW)).toBe('unknown')
  const rec = records({ jobs: [r.definitionSnapshot], runs: [r], sessions: [s] })
  const v = latestRuns(rec, NOW + STALE_MS + 1)[0]
  expect(v?.runState).toBe('running')
  expect(badgeOf(v!).label).toBe('지연')
})

test('T05·T07 확인은 질문을 해결로 바꾸지 않고, 새 revision만 다시 알린다', () => {
  const q = question({ runId: 'r' })
  expect(unacknowledged([q], {})).toHaveLength(1)
  expect(unacknowledged([q], { q1: 1 })).toHaveLength(0)
  // 내용이 바뀐 새 revision은 다시 알림 대상.
  expect(unacknowledged([{ ...q, revision: 2 }], { q1: 1 })).toHaveLength(1)
  // 해결된 질문은 알림 대상이 아니다.
  expect(unacknowledged([{ ...q, status: 'resolved' }], {})).toHaveLength(0)
})

test('답변이 남은 실행은 완료로 보이지 않고, 정렬은 미해결 답변이 맨 위', () => {
  const ja = job('a', [task('T1', 'completed')])
  const jb = job('b', [task('T1')])
  const jc = job('c', [task('T1')])
  const [ra, rb, rc] = [run(ja), run(jb), run(jc)] as [RunDefinition, RunDefinition, RunDefinition]
  const rec = records({
    jobs: [ja, jb, jc],
    runs: [ra, rb, rc],
    sessions: [snap(ra, { runState: 'completed' }), snap(rb), snap(rc, { updatedAt: NOW + 5 })],
    questions: [question({ runId: ra.runId, questionId: 'qa' })],
  })
  const views = latestRuns(rec, NOW)
  const a = views.find(v => v.job.jobId === 'a')!
  expect(a.runState).toBe('waiting_input')
  expect(badgeOf(a).mark).toBe('!')
  expect(sortRuns(views).map(v => v.job.jobId)).toEqual(['a', 'c', 'b'])
  const t = summarize(views)
  expect(t.questions).toBe(1)
  expect(t.answerRuns).toBe(1)
  expect(t.jobs).toBe(3)
})

test('기본 목록은 완료를 숨기고, 필터·검색·보관이 동작한다', () => {
  const ja = job('a', [task('T1', 'completed')])
  const jb = job('b', [task('T1')], '/home/u/docs')
  const [ra, rb] = [run(ja), run(jb)] as [RunDefinition, RunDefinition]
  const rec = records({
    jobs: [ja, jb],
    runs: [ra, rb],
    sessions: [snap(ra, { runState: 'completed' }), snap(rb)],
  })
  const views = latestRuns(rec, NOW)
  const base = { statusFilter: 'all', search: '', includeDone: false, includeArchived: false, archivedJobIds: [] as string[] }
  expect(views.filter(v => matchesFilter(v, base)).map(v => v.job.jobId)).toEqual(['b'])
  expect(views.filter(v => matchesFilter(v, { ...base, includeDone: true }))).toHaveLength(2)
  expect(views.filter(v => matchesFilter(v, { ...base, search: 'docs' }))).toHaveLength(1)
  expect(views.filter(v => matchesFilter(v, { ...base, archivedJobIds: ['b'] }))).toHaveLength(0)
})

test('T17 원본 변경: 순서 이동은 차이가 아니고, 반영해도 완료 체크는 보존된다', () => {
  const old = [task('T1', 'completed'), task('T2'), task('T3')]
  const reordered = [task('T3'), task('T1', 'completed'), task('T2')]
  expect(hasDiff(diffTasks(old, reordered))).toBe(false)
  const changed = [task('T1'), task('T2', 'pending', '바뀐 제목'), task('T4')]
  const d = diffTasks(old, changed)
  expect(d.added.map(t => t.taskId)).toEqual(['T4'])
  expect(d.removed.map(t => t.taskId)).toEqual(['T3'])
  expect(d.retitled).toHaveLength(1)
  const merged = applyDiff(old, changed)
  expect(merged.find(t => t.taskId === 'T1')?.state).toBe('completed')
  expect(merged.find(t => t.taskId === 'T2')?.title).toBe('바뀐 제목')
})

test('buildJob: 같은 원본은 같은 jobId, Home 오류는 표시만 한다', () => {
  const parsed = parseTemplate('## Title\nA\n## Home path\nhome\\x\n## Task\n- [ ] 할 일')
  const a = buildJob({ parsed, titleOverride: null, ref: { kind: 'markdown', path: '/a.md' }, revisionText: 'x', environmentId: 'wsl', now: NOW })
  const b = buildJob({ parsed, titleOverride: '다른 이름', ref: { kind: 'markdown', path: '/a.md' }, revisionText: 'x', environmentId: 'wsl', now: NOW })
  expect(a.jobId).toBe(b.jobId)
  expect(b.title).toBe('다른 이름')
  expect(a.homeError).toBeTruthy()
})

test('T16 같은 Home에서 진행 중인 다른 실행을 찾는다', () => {
  const ja = job('a', [task('T1')], '/home/u/p/')
  const jb = job('b', [task('T1')], '/home/u/p')
  const jc = job('c', [task('T1')], '/home/u/other')
  const [ra, rb, rc] = [run(ja), run(jb), run(jc)] as [RunDefinition, RunDefinition, RunDefinition]
  const rec = records({
    jobs: [ja, jb, jc],
    runs: [ra, rb, rc],
    sessions: [snap(ra), snap(rb, { runState: 'completed' }), snap(rc)],
  })
  expect(homeConflicts(rec, '/home/u/p', 'wsl', null, NOW).map(v => v.job.jobId)).toEqual(['a'])
  // 자기 자신(이어가기)은 충돌이 아니다.
  expect(homeConflicts(rec, '/home/u/p', 'wsl', ra.runId, NOW)).toHaveLength(0)
  // 환경이 다르면 같은 경로여도 다른 곳이다.
  expect(homeConflicts(rec, '/home/u/p', 'windows', null, NOW)).toHaveLength(0)
})

test('폭 계산: 한글은 2칸, 자르기·채우기가 칸 수를 지킨다', () => {
  expect(displayWidth('가a')).toBe(3)
  expect(displayWidth(clip('통합 테스트 자동화', 8))).toBeLessThanOrEqual(8)
  expect(displayWidth(pad('가', 6))).toBe(6)
  expect(clip('abc', 10)).toBe('abc')
})

test('Task 표시: 완료·진행·대기·막힘만 그리고 취소는 뺀다. 넘치면 개수로 줄인다', () => {
  const tasks = [
    task('1', 'completed'),
    task('2', 'completed'),
    task('3', 'in_progress'),
    task('4', 'pending'),
    task('5', 'blocked'),
    task('6', 'cancelled'),
  ]
  const m = TASK_MARKS[TASK_SET]
  expect(taskGlyphs(tasks, 10)).toEqual({ text: m.completed + m.completed + m.in_progress + m.pending + m.blocked, more: 0 })
  expect(taskGlyphs(tasks, 3)).toEqual({ text: m.completed + m.completed + m.in_progress, more: 2 })
  // 기본 세트는 이모지: 완료 ✅(체크), 진행 중 🟨, 시작 전 🔳, 막힘 🟥
  expect(TASK_MARKS.emoji).toEqual({ completed: '✅', in_progress: '🟨', pending: '🔳', blocked: '🟥', cancelled: '' })
  expect(TASK_SET).toBe('emoji')
})

test('기호 폭: 상태 기호·대체 세트는 1칸, 이모지 세트는 Task 하나 2칸. 두 상태 세트가 같은 key를 가진다', () => {
  const oneCol = [
    ...Object.values(STATUS_SYMBOLS.unicode),
    ...Object.values(STATUS_SYMBOLS.ascii),
    ...Object.values(TASK_MARKS.symbol),
    ...Object.values(TASK_MARKS.ascii),
  ].filter(s => s !== '')
  for (const s of oneCol) expect(displayWidth(s)).toBe(1)
  for (const s of Object.values(TASK_MARKS.emoji).filter(x => x !== '')) expect(displayWidth(s)).toBe(2)
  expect(TASK_MARK_W).toBe(2)
  expect(Object.keys(STATUS_SYMBOLS.ascii).sort()).toEqual(Object.keys(STATUS_SYMBOLS.unicode).sort())
  // 사용자가 정한 상태 기호 (설계 확정)
  expect(STATUS_SYMBOLS.unicode).toEqual({
    answer: '?', failed: '✗', stale: '◌', running: '⏵', queued: '▫', paused: '▫', done: '✓', cancelled: '-',
  })
  expect(statusSymbol('answer')).toBe(STATUS_SYMBOLS[SYMBOL_SET].answer)
  // 대기와 쉼은 하나로 합친다.
  expect(statusSymbol('queued')).toBe(statusSymbol('paused'))
})

test('번호: 제목이 번호로 시작할 때만 번호를 뽑는다', () => {
  expect(jobNumber('02. 화면별 메뉴얼 기능')).toBe('02')
  expect(jobNumber('2 - 제목')).toBe('2')
  expect(jobNumber('[02] 제목')).toBe('02')
  expect(jobNumber('3) 제목')).toBe('3')
  expect(jobNumber('  07: 앞에 공백')).toBe('07')
  // 번호가 아닌 숫자, 번호가 없는 제목은 그대로(null)
  expect(jobNumber('화면별 메뉴얼 기능')).toBeNull()
  expect(jobNumber('2024년 계획')).toBeNull()
  expect(jobNumber('3D 모델링')).toBeNull()
  expect(jobNumber('1.2 개요')).toBeNull()
  expect(jobNumber('AI 예측 02.')).toBeNull()
})

test('경로 칸: 세션 Home의 마지막 폴더 이름만 표시한다', () => {
  expect(folderName('/home/pyhu26/project/temp')).toBe('temp')
  expect(folderName('/home/u/project/temp/')).toBe('temp')
  expect(folderName('C:\\work\\app')).toBe('app')
  expect(folderName('/home/u/프로젝트/한글폴더')).toBe('한글폴더')
  expect(folderName('/')).toBe('/')
  expect(folderName('')).toBe('')
})

/** 제목·경로 길이와 한글 폭이 제각각인 작업 여러 개를 만든다. */
function mixedViews() {
  const specs: [string, string][] = [
    ['02. 화면별 메뉴얼 기능', '/home/pyhu26/project/temp'],
    ['통합 테스트 자동화 아주 길고 긴 제목입니다 정말로 깁니다', '/home/u/프로젝트/한글경로입니다'],
    ['AI 예측', '/a/b'],
    ['[10] WBS 현행화', '/home/pyhu26/project/mod-agent-dashboard'],
  ]
  const runs = specs.map(([title, home], i) => {
    // 첫 작업은 Task가 12개라 진행 표시가 길다.
    const tasks =
      i === 0
        ? Array.from({ length: 12 }, (_, k) => task(`T${k}`, k < 6 ? 'completed' : k < 8 ? 'in_progress' : 'pending'))
        : [task('T1', 'completed'), task('T2'), task('T3', 'in_progress')]
    const j = { ...job(`m${i}`, tasks, home), title }
    return run(j)
  })
  const rec = records({ runs, sessions: runs.map(r => snap(r)) })
  return latestRuns(rec, NOW)
}

test('한 줄 배치: 어떤 폭·제목·경로여도 한 줄이고 진행 표시가 같은 열에서 시작한다', () => {
  const cells = mixedViews().map(rowCells)
  for (const columns of [30, 40, 60, 80, 92, 100, 140]) {
    const avail = columns - 2
    const w = rowLayout(cells, avail)
    const prefix = rowPrefixWidth(w)
    for (const c of cells) {
      const progress = progressText(c, w.progAvail)
      const line = rowLine(c, w, progress)
      expect(line.includes('\n')).toBe(false)
      // 진행 표시 앞까지의 칸 수가 모든 행에서 같다.
      expect(displayWidth(line) - displayWidth(progress)).toBe(prefix)
      // 한 줄이 행 폭을 넘지 않는다. (아주 좁은 30칸은 최소 칸 수 때문에 넘을 수 있어 40칸부터 확인)
      if (columns >= 40) expect(displayWidth(line)).toBeLessThanOrEqual(avail)
      // 상태 기호는 항상 1칸이다.
      expect(displayWidth(c.symbol)).toBe(1)
      // 진행 표시는 progW칸으로 채워 그 뒤 ✕ 버튼이 모든 행에서 같은 열에 온다.
      expect(displayWidth(pad(progress, w.progW))).toBe(w.progW)
      expect(displayWidth(progress)).toBeLessThanOrEqual(w.progW)
      expect(w.progW).toBeLessThanOrEqual(w.progAvail)
    }
  }
})

test('칸이 모자라면 폴더를 먼저, 그다음 진행 표시를 줄이고 번호는 마지막까지 지킨다', () => {
  const cells = mixedViews().map(rowCells)
  const natural = rowLayout(cells, 400)
  // 여유가 있으면 모두 자연 폭.
  expect(natural.pathW).toBe(Math.min(22, Math.max(...cells.map(c => displayWidth(c.path)))))
  // 조금 모자라면 폴더만 줄고 진행 표시 자리는 그대로.
  const need = rowPrefixWidth(natural) + Math.max(...cells.map(c => displayWidth(progressText(c, 999))))
  const tight = rowLayout(cells, need - 6)
  expect(tight.pathW).toBeLessThan(natural.pathW)
  expect(tight.pathW).toBeGreaterThanOrEqual(4)
  expect(tight.numW).toBe(natural.numW)
  expect(tight.progAvail).toBeGreaterThanOrEqual(Math.max(...cells.map(c => displayWidth(progressText(c, 999)))))
  // 많이 모자라면 폴더는 최소 4칸에서 멈추고 진행 표시가 줄어든다.
  const tiny = rowLayout(cells, 40)
  expect(tiny.pathW).toBe(4)
  expect(tiny.progAvail).toBeLessThan(Math.max(...cells.map(c => displayWidth(progressText(c, 999)))))
  // 번호만 있는 행의 번호 칸은 줄지 않는다.
  const numbered = mixedViews().map(rowCells).filter(c => /^\d+$/.test(c.label))
  expect(numbered.length).toBeGreaterThan(0)
  for (const c of numbered) expect(pad(c.label, tiny.numW).startsWith(c.label)).toBe(true)
})

test('진행 표시: Task 하나 = TASK_MARK_W칸으로 세어 넘치면 +N으로 줄이고, Task가 없으면 미정의', () => {
  const j = job('p', Array.from({ length: 30 }, (_, i) => task(`T${i}`, i < 20 ? 'completed' : 'pending')))
  const r = run(j)
  const c = rowCells(latestRuns(records({ runs: [r], sessions: [snap(r)] }), NOW)[0] as RunView)
  const m = TASK_MARKS[TASK_SET]
  // 칸이 충분하면 전부: 30개 x TASK_MARK_W칸
  expect(progressText(c, 30 * TASK_MARK_W)).toBe(m.completed.repeat(20) + m.pending.repeat(10))
  // 모자라면 앞의 몇 개와 ` +N`. 표시 폭이 칸 수를 넘지 않는다.
  for (const avail of [8, 14, 25, 40, 59]) {
    const t = progressText(c, avail)
    expect(displayWidth(t)).toBeLessThanOrEqual(avail)
    expect(t).toMatch(/ \+\d+$/)
  }
  // 넘친 개수가 정확하다: 보인 Task 수 + N = 30
  const t = progressText(c, 25)
  const shown = [...t.replace(/ \+\d+$/, '')].length
  expect(shown + Number(/\+(\d+)$/.exec(t)?.[1])).toBe(30)
  const empty = job('e', [])
  const re = run(empty)
  expect(progressText(rowCells(latestRuns(records({ runs: [re], sessions: [snap(re)] }), NOW)[0] as RunView), 10)).toBe('미정의')
})

test('더 늦게 시작한 세션이 있으면 옛 세션의 미해결 질문은 중단으로 본다', () => {
  const j = job('a', [task('T1')])
  const r = run(j)
  const old = snap(r, { sessionId: 's-old', collectorEpoch: NOW, updatedAt: NOW })
  const next = snap(r, { sessionId: 's-new', collectorEpoch: NOW + 60_000, updatedAt: NOW + 61_000 })
  const q = question({ runId: r.runId, sessionId: 's-old', createdAt: NOW + 1000 })
  const out = supersedeQuestions(records({ runs: [r], sessions: [old, next], questions: [q] }))
  expect(out.questions[0]?.status).toBe('dismissed')
  // 화면 집계에서도 답변 필요가 아니다.
  const v = latestRuns(out, NOW + 70_000)[0]
  expect(v?.pending).toHaveLength(0)
})

test('질문 주인이 가장 늦은 세션이거나 세션이 하나뿐이면 질문은 그대로', () => {
  const j = job('a', [task('T1')])
  const r = run(j)
  const owner = snap(r, { sessionId: 's-owner', collectorEpoch: NOW + 60_000 })
  const older = snap(r, { sessionId: 's-older', collectorEpoch: NOW })
  const q = question({ runId: r.runId, sessionId: 's-owner' })
  expect(supersedeQuestions(records({ runs: [r], sessions: [owner, older], questions: [q] })).questions[0]?.status).toBe('pending')
  expect(supersedeQuestions(records({ runs: [r], sessions: [owner], questions: [q] })).questions[0]?.status).toBe('pending')
  // 다른 작업의 새 세션은 영향을 주지 않는다.
  const other = run(job('b', [task('T1')]))
  const otherNew = snap(other, { sessionId: 's-x', collectorEpoch: NOW + 99_000 })
  expect(supersedeQuestions(records({ runs: [r, other], sessions: [owner, otherNew], questions: [q] })).questions[0]?.status).toBe('pending')
})

test('질문 뒤에 턴이 이어진 기록이 있으면 미해결 질문을 해결로 본다', () => {
  const j = job('a', [task('T1', 'completed')])
  const r = run(j)
  const ev = [
    { at: NOW + 500, text: '질문 발생' },
    { at: NOW + 1000, text: '턴 시작' },
  ]
  const s = snap(r, { sessionId: 's-q', events: ev })
  const q = question({ runId: r.runId, sessionId: 's-q', createdAt: NOW + 500 })
  expect(turnActivityAfter(ev, NOW + 500)).toBe(NOW + 1000)
  expect(turnActivityAfter(ev, NOW + 1000)).toBeNull()
  expect(turnActivityAfter([{ at: NOW + 2000, text: '턴 종료(answer)' }], NOW)).toBe(NOW + 2000)
  const out = supersedeQuestions(records({ runs: [r], sessions: [s], questions: [q] }))
  expect(out.questions[0]?.status).toBe('resolved')
  expect(out.questions[0]?.resolvedAt).toBe(NOW + 1000)
  // 턴 기록이 질문보다 앞서면 아직 열린 질문이다.
  const early = snap(r, { sessionId: 's-q', events: [{ at: NOW, text: '턴 시작' }, { at: NOW + 500, text: '질문 발생' }] })
  expect(supersedeQuestions(records({ runs: [r], sessions: [early], questions: [q] })).questions[0]?.status).toBe('pending')
})

test('열린 질문이 없는데 답변 대기로 남은 기록은 완료 판정을 막지 않는다', () => {
  const done = job('d', [task('T1', 'completed'), task('T2', 'completed')])
  const rd = run(done)
  const vd = latestRuns(records({ runs: [rd], sessions: [snap(rd, { runState: 'waiting_input' })] }), NOW)[0]
  expect(vd?.runState).toBe('completed')
  const open = job('o', [task('T1', 'completed'), task('T2')])
  const ro = run(open)
  const vo = latestRuns(records({ runs: [ro], sessions: [snap(ro, { runState: 'waiting_input' })] }), NOW)[0]
  expect(vo?.runState).toBe('paused')
  // 질문이 정말 열려 있으면 그대로 답변 대기.
  const q = question({ runId: rd.runId, sessionId: `s-${rd.runId}`, createdAt: NOW })
  const vq = latestRuns(records({ runs: [rd], sessions: [snap(rd, { runState: 'waiting_input' })], questions: [q] }), NOW)[0]
  expect(vq?.runState).toBe('waiting_input')
})

test('폭 계산: 이모지는 2칸', () => {
  expect(displayWidth('✅🟩⬜')).toBe(6)
  expect(displayWidth(pad('✅✅', 8))).toBe(8)
})

test('대기 시간 표시', () => {
  expect(formatWait(12 * 60_000)).toBe('대기 12분')
  expect(formatWait(30_000)).toBe('대기 30초')
  expect(formatWait(3_700_000)).toBe('대기 1시간 1분')
})

test('명령 인자: 따옴표 묶음과 플래그', () => {
  const a = parseArgs('/a/b.md node1 --title "통합 테스트" --update')
  expect(a.pos).toEqual(['/a/b.md', 'node1'])
  expect(a.flags).toEqual({ title: '통합 테스트', update: true })
})
