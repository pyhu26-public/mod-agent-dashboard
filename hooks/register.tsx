// Agent Dashboard 진입점. 같은 Mod를 Worker와 Dashboard 양쪽에 로딩하고 역할만 나눈다. (설계안 9.1)
//  - Worker: /adash-link 로 작업에 연결한 세션. 자기 실행의 상태를 수집해 자기 키에만 쓴다.
//  - Dashboard: /adash 를 연 세션. 저장소를 읽어 집계하고 그린다. 모델 호출은 하지 않는다.

import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register } from 'claude-code'

import type {
  AgentRecord,
  AgentState,
  JobDefinition,
  Question,
  QuestionStatus,
  Records,
  RunDefinition,
  RunState,
  SessionSnapshot,
  TaskItem,
  TaskState,
  ViewState,
} from '../types'
import {
  applyUsage,
  canComplete,
  countTasks,
  emptyLedger,
  fnv,
  homeConflicts,
  latestRuns,
  remainingText,
  turnActivityAfter,
  unacknowledged,
  viewOfRun,
} from '../src/domain'
import {
  applyDiff,
  buildJob,
  diffTasks,
  hasDiff,
  parseArgs,
  parseTemplate,
  pickCanvasNode,
} from '../src/importer'
import {
  K,
  PREFIX,
  loadRecords,
  makeWriteQueue,
  readJob,
  readPrefs,
  readRun,
  readSession,
} from '../src/persist'
import { PaneBody, SummaryBand } from '../src/ui'
import type { Actions, DiagInfo, DiagRow } from '../src/ui'

type $ = EngineInterface

const PANE = 'adash'
const VIEWER_ID = 'default'
const TOOL_NAME = 'adash_task'
const TOOL_FULL = `mcp__dashboard__${TOOL_NAME}`

const EMPTY_RECORDS: Records = {
  jobs: [],
  runs: [],
  sessions: [],
  questions: [],
  builtAt: 0,
  skipped: 0,
  keyCount: 0,
}

const DEFAULT_VIEW: ViewState = {
  statusFilter: 'all',
  search: '',
  includeDone: false,
  includeArchived: false,
  groupByJob: true,
  expandAll: false,
  expandedIds: [],
  archivedJobIds: [],
  acknowledged: {},
  motionEnabled: true,
  isViewer: false,
  tab: 'jobs',
  selectedRunId: null,
  page: 0,
  loadedPrefs: false,
}

// 문서를 바꾸면 이전 버전이 저장한 값은 새 모양으로 읽지 않고 초기값으로 되돌린다.
const records = atom({ plugin: 'dashboard', key: 'records' } as const, EMPTY_RECORDS, {
  shape: 'records-1',
})
const view = atom({ plugin: 'dashboard', key: 'view' } as const, DEFAULT_VIEW, {
  shape: 'view-1',
})
const pulse = atom({ plugin: 'dashboard', key: 'pulse' } as const, 0)

function envOf(sysname: string, release: string): string {
  const s = sysname.toLowerCase()
  if (s.includes('windows') || s.includes('mingw') || s.includes('msys')) return 'windows'
  if (s.includes('darwin')) return 'macos'
  return release.toLowerCase().includes('microsoft') ? 'wsl' : 'linux'
}

const AGENT_STATE: Record<string, AgentState> = {
  pending: 'pending',
  running: 'running',
  waiting: 'waiting',
  idle: 'idle',
  completed: 'completed',
  failed: 'failed',
  killed: 'killed',
}

// ---- 모듈 변수. 핫 리로드 때 사라지므로 저장이 필요한 값은 저장소에 둔다.
let sessionId = ''
let epoch = 0
let cwd = ''
let surface: string | null = null
let version = '?'
let environmentId = 'linux'
let link: RunDefinition | null = null
let snap: SessionSnapshot | null = null
const pendingQ = new Map<string, Question>()
/**
 * 이 프로세스의 tool.call 훅이 지금 열어 둔 질문 ID. pendingQ에는 있는데 여기에 없는 질문은
 * 다시 연결하면서 저장소에서 되살린 것이라, 이 프로세스에는 끝을 알려 줄 호출이 없다.
 */
const liveCalls = new Set<string>()
const queue = makeWriteQueue()
let flushTimer: { cancel: () => void } | null = null
let heartbeat: { cancel: () => void } | null = null
let viewerTimer: { cancel: () => void } | null = null
let pulseTimer: { cancel: () => void } | null = null
let prefsTimer: { cancel: () => void } | null = null
let lastRenderAt = 0
let lastDigest = ''
let lastBuiltAt: number | null = null
const announced = new Set<string>()
let toolRegistered = false

// ------------------------------------------------------------------ Worker

const tasksOf = (): TaskItem[] => snap?.tasks ?? []

function setSnap(patch: Partial<SessionSnapshot>): void {
  if (snap !== null) snap = { ...snap, ...patch }
}

function addEvent($: $, text: string, at: number): void {
  if (snap === null) return
  setSnap({ events: [...snap.events, { at, text }].slice(-30) })
  void $
}

/** 상태를 저장한다. 같은 키의 저장은 큐로 한 줄 세워 최신 값을 덮어쓰지 않게 한다. */
function persist($: $): Promise<void> {
  return queue.run(async () => {
    if (link === null || snap === null) return
    const now = await $.clock.now()
    // await 뒤에서 한 번에 읽고 바꾼다. 그 사이에 훅이 바꾼 값을 잃지 않는다.
    if (snap === null || link === null) return
    snap = {
      ...snap,
      sequence: snap.sequence + 1,
      updatedAt: now,
      heartbeatAt: now,
      connectivity: 'connected',
    }
    const toWrite = snap
    const runId = link.runId
    await $.store.set(K.session(runId, sessionId), toWrite)
    const c = countTasks(toWrite.tasks)
    $.ui.status(`dashboard · ${link.definitionSnapshot.title} · ${remainingText(c)}`)
  })
}

/** 연속 이벤트는 300ms로 묶어 한 번만 저장한다. */
function schedulePersist($: $): void {
  if (flushTimer !== null || link === null) return
  flushTimer = $.clock.after(300, () => {
    flushTimer = null
    void persist($)
  })
}

async function refreshAgents($: $): Promise<void> {
  if (snap === null) return
  const now = await $.clock.now()
  let list
  try {
    list = await $.agent.list()
  } catch {
    return
  }
  if (snap === null) return
  const byId = new Map(snap.agents.map(a => [a.agentId, a]))
  const seen = new Set<string>()
  for (const a of list) {
    seen.add(a.id)
    const prev = byId.get(a.id)
    const state: AgentState = AGENT_STATE[a.status] ?? 'idle'
    const isEnd = state === 'completed' || state === 'failed' || state === 'killed'
    byId.set(a.id, {
      agentId: a.id,
      parentAgentId: a.parentId ?? prev?.parentAgentId ?? null,
      role: prev?.role ?? a.type,
      description: a.description,
      state,
      startedAt: prev?.startedAt ?? now,
      finishedAt: isEnd ? (prev?.finishedAt ?? now) : null,
    })
  }
  // 목록에서 사라진 Agent: 실행 중이었다면 끝난 것으로 본다. 재개하면 같은 ID로 다시 나타난다.
  for (const [id, a] of byId) {
    if (!seen.has(id) && (a.state === 'running' || a.state === 'pending' || a.state === 'waiting')) {
      byId.set(id, { ...a, state: 'completed', finishedAt: a.finishedAt ?? now })
    }
  }
  setSnap({ agents: [...byId.values()], agentsCollected: true })
}

async function readContext($: $): Promise<void> {
  try {
    const u = await $.session.usage()
    setSnap({ contextPercent: typeof u.context.percent === 'number' ? u.context.percent : null })
  } catch {
    // 모르면 null 그대로 둔다. 0으로 채우지 않는다.
  }
}

function startHeartbeat($: $): void {
  heartbeat?.cancel()
  heartbeat = $.clock.every(10_000, () => {
    if (link === null) return
    void (async () => {
      await refreshAgents($)
      await readContext($)
      await persist($)
    })()
  })
}

async function writeQuestion($: $, q: Question): Promise<void> {
  await queue.run(async () => {
    await $.store.set(K.question(q.questionId), q)
  })
}

async function settleQuestion($: $, qid: string, status: QuestionStatus): Promise<void> {
  const q = pendingQ.get(qid)
  if (q === undefined) return
  const now = await $.clock.now()
  pendingQ.delete(qid)
  liveCalls.delete(qid)
  await writeQuestion($, { ...q, status, resolvedAt: now })
  if (snap !== null) {
    addEvent($, status === 'resolved' ? '질문 해결' : '질문 중단', now)
    if (pendingQ.size === 0 && snap.runState === 'waiting_input') setSnap({ runState: 'running' })
    schedulePersist($)
  }
}

/**
 * 되살린 질문(호출이 이 프로세스에 없는 질문)을 해결로 정리한다. 새 턴은 질문 호출이 끝난 뒤에만
 * 시작되거나 끝나므로, turn.start·turn.complete가 오면 그 질문은 이미 답을 받았거나 건너뛴 것이다.
 */
async function settleOrphans($: $): Promise<void> {
  for (const qid of [...pendingQ.keys()]) {
    if (!liveCalls.has(qid)) await settleQuestion($, qid, 'resolved')
  }
}

function questionText(e: { questions: readonly { question?: unknown; options?: unknown }[] }): {
  text: string
  options: string[]
} {
  const texts: string[] = []
  const options: string[] = []
  for (const q of e.questions) {
    if (typeof q.question === 'string') texts.push(q.question)
    if (Array.isArray(q.options)) {
      for (const o of q.options as { label?: unknown }[]) if (typeof o.label === 'string') options.push(o.label)
    }
  }
  return { text: texts.join(' / ').slice(0, 400), options: options.slice(0, 12) }
}

async function ensureTool($: $): Promise<void> {
  if (toolRegistered) return
  await $.tool.register({
    name: TOOL_NAME,
    description:
      'Agent Dashboard에 Task 진행 상황을 보고한다. 연결된 작업의 Task ID와 새 상태를 넘긴다. ' +
      '목록에 없는 ID나 제목 유사도로 고른 Task는 보고하지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '작업 안내에 적힌 Task ID (예: T01)' },
        state: { type: 'string', enum: ['pending', 'in_progress', 'blocked', 'completed'] },
        evidence: { type: 'string', description: '결과물 경로나 링크(선택)' },
      },
      required: ['taskId', 'state'],
    },
  })
  toolRegistered = true
}

async function attach($: $, run: RunDefinition, prior: SessionSnapshot | undefined): Promise<void> {
  const now = await $.clock.now()
  link = run
  const base: SessionSnapshot = {
    schemaVersion: 1,
    runId: run.runId,
    sessionId,
    collectorEpoch: epoch,
    sequence: prior?.sequence ?? 0,
    runState: 'queued',
    connectivity: 'unknown',
    tasks: prior?.tasks ?? run.definitionSnapshot.tasks,
    agents: prior?.agents ?? [],
    agentsCollected: prior?.agentsCollected ?? false,
    usage: prior?.usage ?? emptyLedger(),
    contextPercent: prior?.contextPercent ?? null,
    updatedAt: now,
    heartbeatAt: null,
    cwd,
    events: prior?.events ?? [],
  }
  // 복원한 실행 중 기록을 곧바로 running으로 두지 않는다. 다음 턴이 시작돼야 running이 된다.
  // 답변 대기로 멈춘 채 Task가 모두 끝난 기록은 완료로 이어 받는다.
  const wasDone = prior?.runState === 'completed' || (prior?.runState === 'waiting_input' && canComplete(base.tasks, 0))
  snap = prior === undefined ? base : { ...base, runState: wasDone ? 'completed' : 'paused' }
  await $.store.set(K.link(sessionId), { runId: run.runId })
  await ensureTool($)
  await refreshAgents($)
  await readContext($)
  addEvent($, prior === undefined ? '세션 연결' : '세션 다시 연결', now)
  await persist($)
  startHeartbeat($)
}

/**
 * 이어받기: 같은 실행에 이전 세션이 남긴 미해결 질문을 중단으로 바꾸고, 그 세션의 연결 표시를 지운다.
 * 이어받기는 이전 세션이 연결 중이 아닐 때만 허용되므로(/adash-link --continue) 주인이 없는 기록만 고친다.
 * 몇 건을 중단했는지 돌려준다.
 */
async function takeOver($: $, run: RunDefinition, now: number): Promise<number> {
  let dismissed = 0
  await queue.run(async () => {
    for (const key of await $.store.keys()) {
      if (key.startsWith(K.question(''))) {
        const q = (await $.store.get(key)) as Question | undefined
        if (q?.status === 'pending' && q.runId === run.runId && q.sessionId !== sessionId) {
          await $.store.set(key, { ...q, status: 'dismissed', resolvedAt: now })
          dismissed += 1
        }
      } else if (key.startsWith(K.link('')) && key !== K.link(sessionId)) {
        const l = (await $.store.get(key)) as { runId?: string } | undefined
        if (l?.runId === run.runId) await $.store.delete(key)
      }
    }
  })
  return dismissed
}

async function detach($: $, why: string): Promise<void> {
  if (link === null || snap === null) return
  const now = await $.clock.now()
  addEvent($, why, now)
  setSnap({ connectivity: 'disconnected', updatedAt: now })
  const toWrite = snap
  const runId = link.runId
  link = null
  snap = null
  heartbeat?.cancel()
  heartbeat = null
  await queue.run(async () => {
    await $.store.set(K.session(runId, sessionId), toWrite)
    await $.store.delete(K.link(sessionId))
  })
  $.ui.status(undefined)
}

// ------------------------------------------------------------------ Dashboard

async function refresh($: $, force = false): Promise<void> {
  const now = await $.clock.now()
  const rec = await loadRecords($, now)
  const digest = fnv(JSON.stringify({ ...rec, builtAt: 0 }))
  // 값이 바뀌지 않았으면 10초에 한 번만 다시 그린다. (대기 시간 표시를 갱신하기 위해)
  if (!force && digest === lastDigest && now - (lastBuiltAt ?? 0) < 10_000) return
  lastDigest = digest
  lastBuiltAt = now
  await update($, records, () => rec)
  const v = await read($, view)
  maybePulse($, rec, v)
}

function maybePulse($: $, rec: Records, v: ViewState): void {
  const fresh = unacknowledged(rec.questions, v.acknowledged)
  let isNew = false
  for (const q of fresh) {
    const key = `${q.questionId}:${q.revision}`
    if (!announced.has(key)) {
      announced.add(key)
      isNew = true
    }
  }
  if (isNew && v.motionEnabled) startPulse($)
}

/** 새 질문 강조: 1초 간격으로 4초 이내 종료. 공용 타이머 하나만 쓴다. */
function startPulse($: $): void {
  pulseTimer?.cancel()
  let n = 1
  void update($, pulse, () => 1)
  pulseTimer = $.clock.every(1000, () => {
    n += 1
    if (n > 4) {
      pulseTimer?.cancel()
      pulseTimer = null
      void update($, pulse, () => 0)
    } else {
      void update($, pulse, () => n)
    }
  })
}

function stopPulse($: $): void {
  pulseTimer?.cancel()
  pulseTimer = null
  void update($, pulse, () => 0)
}

function startViewer($: $): void {
  viewerTimer?.cancel()
  viewerTimer = $.clock.every(2000, () => {
    // 화면이 최근에 그려진 때만 읽는다. 닫혀 있으면 I/O를 하지 않는다.
    if (lastRenderAt === 0) return
    void (async () => {
      const now = await $.clock.now()
      if (now - lastRenderAt < 8000) await refresh($)
    })()
  })
}

function schedulePrefs($: $): void {
  prefsTimer?.cancel()
  prefsTimer = $.clock.after(500, () => {
    prefsTimer = null
    void (async () => {
      const v = await read($, view)
      await queue.run(async () => {
        await $.store.set(K.viewer(VIEWER_ID), {
          statusFilter: v.statusFilter,
          search: v.search,
          includeDone: v.includeDone,
          includeArchived: v.includeArchived,
          groupByJob: v.groupByJob,
          expandAll: v.expandAll,
          expandedIds: v.expandedIds,
          archivedJobIds: v.archivedJobIds,
          acknowledged: v.acknowledged,
          motionEnabled: v.motionEnabled,
        })
      })
    })()
  })
}

function actions($: $, surfaceName: string): Actions {
  return {
    setView: fn => {
      void update($, view, fn).then(() => schedulePrefs($))
    },
    ack: q => {
      void (async () => {
        await update($, view, v => ({
          ...v,
          acknowledged: { ...v.acknowledged, [q.questionId]: q.revision },
        }))
        const v = await read($, view)
        const rec = await read($, records)
        // 확인은 움직임만 끈다. 답변 필요 상태와 경고색은 그대로다.
        if (unacknowledged(rec.questions, v.acknowledged).length === 0) stopPulse($)
        schedulePrefs($)
      })()
    },
    copy: (text, what) => {
      void (async () => {
        const r = await $.ui.copy({ text, surface: surfaceName as never })
        $.ui.toast(r.isCopied ? `${what}를 복사했습니다.` : `${what}를 복사하지 못했습니다.`)
      })()
    },
    refresh: () => {
      void refresh($, true)
    },
    toggleArchive: (jobId, title) => {
      void (async () => {
        const before = await read($, view)
        const isOut = before.archivedJobIds.includes(jobId)
        await update($, view, v => ({
          ...v,
          archivedJobIds: isOut ? v.archivedJobIds.filter(x => x !== jobId) : [...v.archivedJobIds, jobId],
          // 보고 있던 상세가 빠진 작업이면 목록으로 돌아간다.
          ...(!isOut && v.selectedRunId !== null && v.tab === 'detail' ? { tab: 'jobs' as const, selectedRunId: null } : {}),
        }))
        schedulePrefs($)
        $.ui.toast(
          isOut
            ? `"${title}"을(를) 대시보드에 다시 넣었습니다.`
            : `"${title}"을(를) 대시보드에서 뺐습니다. 기록은 남아 있고, 위의 [보관함] 버튼을 켜면 다시 보입니다.`,
        )
      })()
    },
    toggleExpanded: id => {
      void update($, view, v => ({
        ...v,
        expandedIds: v.expandedIds.includes(id) ? v.expandedIds.filter(x => x !== id) : [...v.expandedIds, id],
      })).then(() => schedulePrefs($))
    },
  }
}

function diagRows(): DiagRow[] {
  return [
    { feature: 'Mod 로딩·/adash 명령·Pane', status: '지원', note: '로컬 타입으로 이벤트·요소 확인. claude plugin validate·test 통과 범위.' },
    { feature: '프롬프트 위 요약 줄 (AbovePrompt)', status: '지원', note: '/adash 를 연 세션에서만 보입니다.' },
    { feature: 'Task 가져오기 (Markdown·Canvas 노드)', status: '지원', note: '지정한 파일·노드만 읽습니다. 단위 테스트로 확인.' },
    { feature: 'Token 수집 (turn.step 의 usage)', status: '지원', note: '요청별로 한 번만 합산. 턴 합계는 더하지 않습니다. 단위 테스트로 확인.' },
    { feature: '질문 수집 (AskUserQuestion tool.call)', status: '지원', note: '호출 ID로 중복 없이 기록. Native 질문은 그대로 전달.' },
    { feature: 'Task 변경 보고 도구 (mcp__dashboard__adash_task)', status: '미검증', note: '연결 때 등록. 모델이 실제로 호출하는지는 실사용으로 확인해야 합니다.' },
    { feature: '두 터미널 사이 저장소 공유 ($.store)', status: '미검증', note: '두 터미널에서 /adash-link 후 /adash 로 함께 보이는지 직접 확인하세요.' },
    { feature: '하위 Agent 수집 ($.agent.list, agent.spawn)', status: '미검증', note: '실제 하위 Agent를 띄워 확인하기 전까지 미검증.' },
    { feature: '권한 요청·알림 수집', status: '미지원', note: '대시보드는 권한을 승인하지 않습니다. 권한은 원래 화면에서 처리합니다.' },
    { feature: '터미널 직접 전환', status: '미지원', note: '세션 ID 복사로 대신합니다.' },
    { feature: 'Native 알림·소리', status: '미구현', note: '설계상 기본 OFF. 이번 범위에서 만들지 않았습니다.' },
    { feature: '새 터미널 실행·직접 답변·Windows↔WSL Bridge·agent-yoon', status: '미지원', note: '설계안 P2 범위입니다.' },
  ]
}

export const register: Register = on => {
  // ------------------------------------------------------------------ 이벤트

  on('session.start', async ($, e, next) => {
    sessionId = await $.session.id()
    epoch = await $.clock.now()
    cwd = e.cwd
    surface = e.surface
    try {
      version = (await $.session.version()).version
      const m = await $.session.machine()
      environmentId = envOf(m.sysname, m.release)
    } catch {
      // 환경을 모르면 기본값을 쓰되 진단에서 보이게 한다.
    }

    const cmds: [string, string, string?][] = [
      ['adash', 'Agent Dashboard를 연다 (모델 호출 없음)'],
      ['adash-import', 'Task Template(.md) 또는 Canvas 노드를 가져온다', '<파일> [노드ID] [--title "이름"] [--update]'],
      ['adash-link', '이 세션을 작업에 연결한다 (인자 없으면 목록)', '[작업ID] [--continue] [--allow-shared-home]'],
      ['adash-unlink', '이 세션의 작업 연결을 끊는다'],
      ['adash-title', '작업 제목을 바꾼다 (번호는 제목 앞 "02. "에서 뽑는다)', '<작업ID> <새 제목>'],
      ['adash-resolve', '남은 "답변 필요" 질문을 해결로 바꾼다', '<질문ID 뒤쪽 4자 이상>'],
      ['adash-sync', '원본과 가져온 정의의 차이를 본다', '<작업ID>'],
      ['adash-task', 'Task 상태를 직접 바꾼다', '<TaskID> <pending|in_progress|blocked|completed|cancelled> [근거]'],
      ['adash-diagnose', '빌드·지원 기능·수집 상태를 본다'],
    ]
    for (const [name, description, argumentHint] of cmds) {
      await $.command.register(argumentHint === undefined ? { name, description } : { name, description, argumentHint })
    }

    // 이 세션이 이미 연결돼 있었다면(재개·리로드) 저장된 연결을 복원한다.
    try {
      const saved = (await $.store.get(K.link(sessionId))) as { runId?: string } | undefined
      if (saved?.runId !== undefined) {
        const run = await readRun($, saved.runId)
        if (run !== undefined) {
          const prior = await readSession($, run.runId, sessionId)
          // 정상 종료(disconnected)한 세션을 다시 열었다면 그때 열려 있던 질문은 이제 없다.
          if (prior?.connectivity === 'disconnected') {
            for (const key of await $.store.keys()) {
              if (!key.startsWith(`${K.question('')}`)) continue
              const q = (await $.store.get(key)) as Question | undefined
              if (q?.status === 'pending' && q.sessionId === sessionId) {
                await $.store.set(key, { ...q, status: 'dismissed', resolvedAt: epoch })
              }
            }
          } else {
            // 다시 연결: 질문 뒤에 턴이 이어진 기록이 있으면 호출은 이미 끝났으므로 해결로 닫는다.
            // 기록이 없으면 아직 열려 있을 수 있어 되살리되, 이 프로세스에는 호출이 없으므로(liveCalls에 없음)
            // 다음 턴이 시작·종료될 때 정리한다.
            for (const key of await $.store.keys()) {
              if (!key.startsWith(`${K.question('')}`)) continue
              const q = (await $.store.get(key)) as Question | undefined
              if (q?.status !== 'pending' || q.sessionId !== sessionId) continue
              const doneAt = prior === undefined ? null : turnActivityAfter(prior.events, q.createdAt)
              if (doneAt !== null) await $.store.set(key, { ...q, status: 'resolved', resolvedAt: doneAt })
              else pendingQ.set(q.questionId, q)
            }
          }
          await attach($, run, prior)
          if (pendingQ.size > 0) setSnap({ runState: 'waiting_input' })
        }
      }
    } catch {
      // 복원 실패는 연결 없음으로 시작한다. 새로 /adash-link 하면 된다.
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    heartbeat?.cancel()
    viewerTimer?.cancel()
    pulseTimer?.cancel()
    try {
      await detach($, e.reason === 'clear' ? '세션 /clear: 연결 해제' : '세션 종료')
    } catch {
      // 종료 시 저장 실패가 종료를 막으면 안 된다.
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (link !== null && snap !== null) {
      const now = await $.clock.now()
      await settleOrphans($)
      // 끝난 실행도 새 턴이 시작되면 다시 일하는 것이다. 명시적 재개로 본다.
      setSnap({ runState: pendingQ.size > 0 ? 'waiting_input' : 'running' })
      addEvent($, '턴 시작', now)
      schedulePersist($)
    }
    return next(e)
  })

  // 요청(step)별 사용량을 원장에 한 번만 더한다. turn.complete 합계는 더하지 않는다.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    try {
      if (link !== null && snap !== null) {
        const now = await $.clock.now()
        const u = result.usage
        const eventId = `${sessionId}:${e.turnId}:${e.index}:${e.agentId ?? 'main'}`
        const usage =
          u === null
            ? null
            : {
                input: u.input_tokens,
                output: u.output_tokens,
                cacheRead: u.cache_read_input_tokens,
                cacheWrite: u.cache_creation_input_tokens,
              }
        // 응답이 없던 요청(중단)은 미수집으로 세지 않는다. 응답은 왔는데 사용량이 없던 때만 센다.
        if (result.stopReason !== null || usage !== null) {
          const before = snap.usage
          const after = applyUsage(before, { eventId, agentId: e.agentId ?? 'main', at: now, usage }, 120)
          if (after !== before) {
            setSnap({ usage: after })
            schedulePersist($)
          }
        }
      }
    } catch {
      // 수집 실패가 원래 모델 응답을 끊으면 안 된다.
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (link !== null && snap !== null) {
      const now = await $.clock.now()
      await settleOrphans($)
      // 한 응답의 끝이다. 실행 전체 완료로 단정하지 않는다.
      let state: RunState = 'paused'
      if (pendingQ.size > 0) state = 'waiting_input'
      else if (canComplete(tasksOf(), 0)) state = 'completed'
      setSnap({ runState: state })
      addEvent($, `턴 종료(${e.reason})`, now)
      await refreshAgents($)
      await readContext($)
      schedulePersist($)
    }
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    try {
      if (link !== null && snap !== null && spawned.deny === undefined && spawned.agentId !== undefined) {
        const now = await $.clock.now()
        const id = spawned.agentId
        const exists = snap.agents.some(a => a.agentId === id)
        // 재개는 기존 ID를 쓴다. 새 Agent로 중복해서 세지 않는다.
        if (!exists) {
          const rec: AgentRecord = {
            agentId: id,
            parentAgentId: e.parentAgentId ?? null,
            role: e.subagentType,
            description: e.description,
            state: 'running',
            startedAt: now,
            finishedAt: null,
          }
          setSnap({ agents: [...snap.agents, rec], agentsCollected: true })
          addEvent($, `하위 Agent 시작: ${e.subagentType}`, now)
          schedulePersist($)
        }
      }
    } catch {
      // 관측 실패는 무시한다.
    }
    return spawned
  })

  on('tool.call', { tool: 'AskUserQuestion' as never }, async ($, e, next) => {
    if (link === null || snap === null) return next(e as never)
    const ask = e as unknown as { tool_use_id: string; questions: { question?: unknown; options?: unknown }[] }
    const qid = ask.tool_use_id
    liveCalls.add(qid)
    try {
      if (!pendingQ.has(qid)) {
        const now = await $.clock.now()
        const { text, options } = questionText(ask)
        const q: Question = {
          questionId: qid,
          revision: 1,
          runId: link.runId,
          sessionId,
          kind: 'ask',
          text,
          options,
          sourceCallId: qid,
          status: 'pending',
          createdAt: now,
          resolvedAt: null,
        }
        pendingQ.set(qid, q)
        await writeQuestion($, q)
        setSnap({ runState: 'waiting_input' })
        addEvent($, '질문 발생', now)
        schedulePersist($)
      }
    } catch {
      // 기록 실패가 Native 질문을 막으면 안 된다.
    }
    let status: QuestionStatus = 'resolved'
    try {
      const ran = await next(e as never)
      if (ran.deny !== undefined) status = 'dismissed'
      return ran
    } catch (err) {
      status = 'dismissed'
      throw err
    } finally {
      try {
        await settleQuestion($, qid, status)
      } catch {
        // 해결 기록 실패는 다음 heartbeat 이후 사용자가 새로고침으로 볼 수 있다.
      }
    }
  })

  // 모델이 Task 상태를 보고하는 Mod 전용 도구. 명시적 ID와 정확히 일치할 때만 반영한다.
  on('tool.run', { tool: 'mcp__dashboard__adash_task' as never }, async ($, e) => {
    const input = e as unknown as { taskId?: unknown; state?: unknown; evidence?: unknown; agentId?: string }
    if (link === null || snap === null) return { deny: '이 세션은 어떤 작업에도 연결되어 있지 않습니다.' }
    const taskId = typeof input.taskId === 'string' ? input.taskId : ''
    const state = typeof input.state === 'string' ? input.state : ''
    const allowed = ['pending', 'in_progress', 'blocked', 'completed']
    if (!allowed.includes(state)) return { deny: `state는 ${allowed.join(', ')} 중 하나여야 합니다.` }
    const task = snap.tasks.find(t => t.taskId === taskId || t.sourceTaskId === taskId)
    if (task === undefined) {
      return { deny: `Task ID ${taskId}를 찾지 못했습니다. 안내에 적힌 ID만 쓸 수 있습니다.` }
    }
    if (task.state === 'cancelled') return { deny: `Task ${taskId}는 취소되어 바꿀 수 없습니다.` }
    const now = await $.clock.now()
    const evidence = typeof input.evidence === 'string' && input.evidence !== '' ? input.evidence : null
    const changed: TaskItem = {
      ...task,
      state: state as TaskState,
      assigneeAgentId: input.agentId ?? task.assigneeAgentId,
      evidenceRefs: evidence !== null && !task.evidenceRefs.includes(evidence) ? [...task.evidenceRefs, evidence] : task.evidenceRefs,
    }
    setSnap({ tasks: snap.tasks.map(t => (t.taskId === task.taskId ? changed : t)) })
    // 완료했던 실행에 다시 미완료 Task가 생기면 완료 상태를 풀어 준다.
    if (snap.runState === 'completed' && countTasks(snap.tasks).remaining > 0) setSnap({ runState: 'paused' })
    addEvent($, `Task ${taskId} → ${state}`, now)
    schedulePersist($)
    return { result: `Task ${taskId}를 ${state}로 기록했습니다. ${remainingText(countTasks(snap.tasks))}` }
  })

  // ------------------------------------------------------------------ 명령

  on('command.run', { command: 'adash' }, async $ => {
    const first = (await read($, view)).isViewer === false
    await update($, view, v => ({ ...v, isViewer: true }))
    if (first) {
      try {
        const saved = await readPrefs($, VIEWER_ID)
        if (saved !== undefined) {
          await update($, view, v => ({
            ...v,
            statusFilter: typeof saved.statusFilter === 'string' ? saved.statusFilter : v.statusFilter,
            search: typeof saved.search === 'string' ? saved.search : v.search,
            includeDone: saved.includeDone ?? v.includeDone,
            includeArchived: saved.includeArchived ?? v.includeArchived,
            groupByJob: saved.groupByJob ?? v.groupByJob,
            expandAll: saved.expandAll ?? v.expandAll,
            expandedIds: Array.isArray(saved.expandedIds) ? saved.expandedIds : v.expandedIds,
            archivedJobIds: Array.isArray(saved.archivedJobIds) ? saved.archivedJobIds : v.archivedJobIds,
            acknowledged: saved.acknowledged ?? v.acknowledged,
            motionEnabled: saved.motionEnabled ?? v.motionEnabled,
            loadedPrefs: true,
          }))
        }
      } catch {
        // 설정을 못 읽으면 기본값으로 연다.
      }
    }
    await refresh($, true)
    startViewer($)
    const opened = await $.ui.open({ id: PANE, title: 'Agent Dashboard', focus: true, closeOnEscape: true })
    return {
      text: opened.isPlaced
        ? 'Agent Dashboard를 열었습니다. (화면을 여는 데 모델 호출은 쓰지 않습니다)'
        : 'Agent Dashboard를 열 수 없는 화면입니다. 터미널을 더 넓히거나 /adash-diagnose 를 확인하세요.',
    }
  })

  on('command.run', { command: 'adash-import' }, async ($, e) => {
    const { pos, flags } = parseArgs(e.args)
    const rawPath = pos[0]
    if (rawPath === undefined) {
      return { text: '사용법: /adash-import <파일.md | 파일.canvas> [노드ID] [--title "이름"] [--update]' }
    }
    const base = cwd || (await $.session.cwd())
    const abs = (p: string): string => (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) ? p : `${base.replace(/\/$/, '')}/${p}`)
    const path = abs(rawPath)
    let text: string
    try {
      text = (await $.fs.read(path)) as string
    } catch (err) {
      return { text: `파일을 읽지 못했습니다: ${path}` }
    }
    const isCanvas = path.toLowerCase().endsWith('.canvas')
    let templateText = text
    let ref = { kind: 'markdown' as 'markdown' | 'canvas', path } as { kind: 'markdown' | 'canvas'; path: string; nodeId?: string }
    if (isCanvas) {
      const nodeId = pos[1]
      if (nodeId === undefined) {
        // 노드 하나만 읽는다. 후보만 알려 주고 폴더 전체를 훑지 않는다.
        let cand = ''
        try {
          const nodes = (JSON.parse(text) as { nodes?: { id?: string; text?: string }[] }).nodes ?? []
          cand = nodes
            .filter(n => typeof n.text === 'string' && /agent task template/i.test(n.text))
            .slice(0, 10)
            .map(n => `- ${n.id}`)
            .join('\n')
        } catch {
          // 아래 안내로 충분하다.
        }
        return { text: `Canvas는 노드 ID가 필요합니다: /adash-import ${rawPath} <노드ID>${cand ? `\n후보:\n${cand}` : ''}` }
      }
      const picked = pickCanvasNode(text, nodeId)
      if (picked.kind === 'error') return { text: picked.message }
      if (picked.kind === 'text') templateText = picked.text
      else {
        const dir = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))
        const filePath = abs(picked.file.startsWith('/') ? picked.file : `${dir}/${picked.file}`)
        try {
          templateText = (await $.fs.read(filePath)) as string
        } catch {
          return { text: `노드가 가리키는 파일을 읽지 못했습니다: ${filePath}` }
        }
      }
      ref = { kind: 'canvas', path, nodeId }
    }

    const parsed = parseTemplate(templateText)
    const titleOverride = typeof flags.title === 'string' ? flags.title : null
    if ((titleOverride ?? parsed.title) === '') {
      const name = path.split(/[\\/]/).pop() ?? 'task'
      const candidate = name.replace(/\.[^.]+$/, '')
      return {
        text: `Title이 없어 가져오지 않았습니다. 작업명 후보: "${candidate}"\n확정하려면: /adash-import ${rawPath}${ref.nodeId ? ` ${ref.nodeId}` : ''} --title "${candidate}"`,
      }
    }
    const now = await $.clock.now()
    const job = buildJob({ parsed, titleOverride, ref, revisionText: templateText, environmentId, now })
    const existing = await readJob($, job.jobId)
    const lines: string[] = []
    if (existing !== undefined) {
      if (existing.sourceRevision === job.sourceRevision && titleOverride === null) {
        return { text: `변경 없음: "${existing.title}" 은 이미 가져온 원본과 같습니다.` }
      }
      const diff = diffTasks(existing.tasks, job.tasks)
      if (flags.update !== true) {
        const parts = [
          `추가 ${diff.added.length}`,
          `삭제 ${diff.removed.length}`,
          `제목 변경 ${diff.retitled.length}`,
          `상태 변경 ${diff.restated.length}`,
        ]
        return {
          text: `"${existing.title}" 은 이미 있습니다. 원본과 차이: ${parts.join(' · ')}${hasDiff(diff) ? '' : ' (Task는 같음)'}\n기존 실행은 가져온 시점의 스냅샷을 그대로 씁니다. 반영하려면 같은 명령에 --update 를 붙이세요. 완료 체크는 보존됩니다.`,
        }
      }
      const merged: JobDefinition = { ...job, title: titleOverride ?? existing.title, tasks: applyDiff(existing.tasks, job.tasks) }
      await $.store.set(K.job(merged.jobId), merged)
      lines.push(`갱신했습니다: "${merged.title}" (${job.jobId}) Task ${merged.tasks.length}개`)
    } else {
      await $.store.set(K.job(job.jobId), job)
      lines.push(`가져왔습니다: "${job.title}" (${job.jobId})`)
      lines.push(`환경 ${job.environmentId} · Home ${job.home || '(없음)'} · Task ${job.tasks.length}개`)
    }
    if (job.homeError !== null) lines.push(`Home 오류: ${job.homeError} (고치기 전에는 실행하지 마세요)`)
    for (const w of job.warnings) lines.push(`주의: ${w}`)
    if (job.tasks.length === 0) lines.push('Task가 없습니다. Task 미정의로 표시됩니다.')
    lines.push(`연결하려면 작업할 터미널에서: /adash-link ${job.jobId}`)
    if ((await read($, view)).isViewer) void refresh($, true)
    return { text: lines.join('\n') }
  })

  on('command.run', { command: 'adash-link' }, async ($, e) => {
    const { pos, flags } = parseArgs(e.args)
    const now = await $.clock.now()
    const rec = await loadRecords($, now)
    if (pos[0] === undefined) {
      if (rec.jobs.length === 0) return { text: '가져온 작업이 없습니다. /adash-import 로 먼저 가져오세요.' }
      const views = latestRuns(rec, now)
      const lines = rec.jobs.map(j => {
        const v = views.find(x => x.job.jobId === j.jobId)
        return `${j.jobId}  ${j.title}  ${v === undefined ? '실행 없음' : remainingText(v.counts)}`
      })
      return { text: `연결할 작업을 고르세요: /adash-link <작업ID>\n${lines.join('\n')}` }
    }
    if (link !== null) return { text: `이 세션은 이미 "${link.definitionSnapshot.title}" 에 연결되어 있습니다. 먼저 /adash-unlink 하세요.` }
    const job = rec.jobs.find(j => j.jobId === pos[0])
    if (job === undefined) return { text: `작업 ${pos[0]}를 찾지 못했습니다.` }

    const prevRuns = rec.runs.filter(r => r.jobId === job.jobId).sort((a, b) => b.createdAt - a.createdAt)
    const latest = prevRuns[0]
    const isContinue = flags.continue === true
    if (isContinue && latest === undefined) return { text: '이어갈 이전 실행이 없습니다. --continue 없이 연결하세요.' }
    if (isContinue && latest !== undefined) {
      const lv = viewOfRun(latest, rec, now)
      if (lv.snap !== undefined && lv.snap.sessionId !== sessionId && lv.connectivity === 'connected') {
        return { text: '그 실행은 다른 세션이 연결 중입니다. 이어갈 수 없습니다.' }
      }
    }
    // 같은 Home에서 쓰기 작업이 겹치면 기본으로 막는다. 경고만 하고 덮어쓰게 두지 않는다.
    const conflicts = homeConflicts(rec, job.home, job.environmentId, isContinue ? (latest?.runId ?? null) : null, now)
    if (conflicts.length > 0 && flags['allow-shared-home'] !== true) {
      const names = conflicts.map(c => `"${c.job.title}"`).join(', ')
      return {
        text: `같은 Home(${job.home})에서 이미 ${names} 가 진행 중이라 연결을 막았습니다.\n별도 폴더(worktree)로 나누거나, 겹쳐도 되는 작업이면 --allow-shared-home 을 붙여 명시적으로 허용하세요.`,
      }
    }

    let run: RunDefinition
    let prior: SessionSnapshot | undefined
    if (isContinue && latest !== undefined) {
      run = latest
      prior = viewOfRun(latest, rec, now).snap
    } else {
      run = {
        schemaVersion: 1,
        runId: `r-${fnv(`${job.jobId}:${now}:${sessionId}`)}`,
        jobId: job.jobId,
        definitionSnapshot: job,
        createdAt: now,
        ownerSessionId: sessionId,
        terminalRef: { cwd, surface },
      }
      await $.store.set(K.run(run.runId), run)
    }
    await attach($, run, prior)
    let taken = 0
    if (isContinue) {
      taken = await takeOver($, run, now)
      if (taken > 0) {
        addEvent($, `이전 세션의 질문 ${taken}건을 중단하고 이어받음`, now)
        schedulePersist($)
      }
    }

    // 모델에게 Task ID와 보고 방법을 알린다. 시작은 사용자의 지시를 기다리게 한다.
    try {
      const taskLines = run.definitionSnapshot.tasks
        .map(t => `- [${t.sourceTaskId ?? t.taskId}] ${t.title} (${t.state})`)
        .join('\n')
      await $.session.append({
        message: {
          type: 'user',
          content: [
            {
              type: 'text',
              text:
                `[Agent Dashboard] 이 세션은 작업 "${run.definitionSnapshot.title}" 에 연결되었습니다.\n` +
                `Task 목록(ID 기준):\n${taskLines || '(Task 미정의)'}\n` +
                `진행 상황은 ${TOOL_FULL} 도구(먼저 ToolSearch로 불러오기)로 Task ID와 상태(pending, in_progress, blocked, completed)를 보고하세요. ` +
                '목록에 없는 ID는 보고할 수 없고, 제목이 비슷하다는 이유로 다른 Task를 완료 처리하지 마세요. ' +
                '사용자가 작업을 지시하기 전에는 시작하지 마세요.',
            },
          ],
        },
      })
    } catch {
      // 안내 추가에 실패해도 연결은 유효하다. 보고 도구 이름은 /adash-diagnose 에서 확인할 수 있다.
    }
    if ((await read($, view)).isViewer) void refresh($, true)
    return {
      text:
        `연결했습니다: "${run.definitionSnapshot.title}" (실행 ${run.runId}${isContinue ? ', 이어가기' : ''}) · ${remainingText(countTasks(tasksOf()))}` +
        (taken > 0 ? `\n이전 세션이 남긴 미해결 질문 ${taken}건을 중단 처리했습니다.` : '') +
        (job.homeError !== null ? `\nHome 오류: ${job.homeError}` : ''),
    }
  })

  // 이미 만든 작업의 제목을 바꾼다. 작업 정의와 그 작업의 모든 실행 기록(화면이 읽는 스냅샷)을 함께 고친다.
  on('command.run', { command: 'adash-title' }, async ($, e) => {
    const m = /^\s*(\S+)\s+([\s\S]+?)\s*$/.exec(e.args)
    if (m === null) return { text: '사용법: /adash-title <작업ID> <새 제목>\n예: /adash-title j-ec8f46d9 01. WBS 현행화' }
    const jobId = m[1] as string
    let title = (m[2] as string).replace(/\s+/g, ' ')
    if (/^(["']).*\1$/.test(title)) title = title.slice(1, -1).trim()
    if (!jobId.startsWith('j-')) return { text: `작업 ID는 j-로 시작합니다: "${jobId}". /adash-link 로 목록을 볼 수 있습니다.` }
    if (title === '') return { text: '새 제목이 비어 있습니다.' }
    if (title.length > 200) return { text: '제목이 너무 깁니다(200자 이하).' }
    const job = await readJob($, jobId)
    if (job === undefined) return { text: `작업 ${jobId}를 찾지 못했습니다. /adash-link 로 목록을 확인하세요.` }
    if (job.title === title) return { text: `이미 같은 제목입니다: "${title}"` }
    const now = await $.clock.now()
    const history = [...(job.titleHistory ?? []), { title: job.title, changedAt: now }].slice(-20)
    let runs = 0
    await queue.run(async () => {
      await $.store.set(K.job(jobId), { ...job, title, titleHistory: history })
      for (const key of await $.store.keys()) {
        if (!key.startsWith(`${PREFIX}run:`) || !key.endsWith(':definition')) continue
        const r = (await $.store.get(key)) as RunDefinition | undefined
        if (r?.jobId !== jobId) continue
        await $.store.set(key, { ...r, definitionSnapshot: { ...r.definitionSnapshot, title, titleHistory: history } })
        runs += 1
      }
    })
    if (link !== null && link.jobId === jobId) {
      link = { ...link, definitionSnapshot: { ...link.definitionSnapshot, title, titleHistory: history } }
    }
    if ((await read($, view)).isViewer) void refresh($, true)
    return {
      text: `제목을 바꿨습니다 (${jobId}, 실행 기록 ${runs}개): "${job.title}" → "${title}"\n되돌리려면: /adash-title ${jobId} ${job.title}`,
    }
  })

  // 고장난 질문이 남았을 때 쓰는 수동 정리. 저장소의 미해결 질문을 ID 끝자리로 찾아 해결로 바꾼다.
  on('command.run', { command: 'adash-resolve' }, async ($, e) => {
    const key = parseArgs(e.args).pos[0]
    if (key === undefined || key.length < 4) {
      return { text: '질문 ID(뒤쪽 4자 이상)를 적어 주세요. 답변함의 "질문 …" 뒤 글자입니다. 예: /adash-resolve e4Ly1MXA' }
    }
    const hits: Question[] = []
    for (const k of await $.store.keys()) {
      if (!k.startsWith(K.question(''))) continue
      const q = (await $.store.get(k)) as Question | undefined
      if (q?.status === 'pending' && q.questionId.endsWith(key)) hits.push(q)
    }
    if (hits.length === 0) return { text: `"${key}"로 끝나는 미해결 질문이 없습니다.` }
    if (hits.length > 1) {
      return { text: `여러 질문이 맞습니다. 더 긴 ID를 적어 주세요:\n${hits.map(h => h.questionId).join('\n')}` }
    }
    const q = hits[0] as Question
    const now = await $.clock.now()
    if (q.sessionId === sessionId && pendingQ.has(q.questionId)) {
      await settleQuestion($, q.questionId, 'resolved')
    } else {
      await writeQuestion($, { ...q, status: 'resolved', resolvedAt: now })
    }
    if ((await read($, view)).isViewer) void refresh($, true)
    return { text: `해결로 바꿨습니다: ${q.questionId}` }
  })

  on('command.run', { command: 'adash-unlink' }, async $ => {
    if (link === null) return { text: '연결된 작업이 없습니다.' }
    const title = link.definitionSnapshot.title
    await detach($, '사용자가 연결 해제')
    await $.store.delete(K.link(sessionId))
    return { text: `"${title}" 연결을 끊었습니다. 기록은 그대로 남아 있습니다.` }
  })

  on('command.run', { command: 'adash-sync' }, async ($, e) => {
    const { pos } = parseArgs(e.args)
    const jobId = pos[0]
    if (jobId === undefined) return { text: '사용법: /adash-sync <작업ID>' }
    const job = await readJob($, jobId)
    if (job === undefined) return { text: `작업 ${jobId}를 찾지 못했습니다.` }
    let text: string
    try {
      text = (await $.fs.read(job.sourceRef.path)) as string
    } catch {
      return { text: `원본을 읽지 못했습니다: ${job.sourceRef.path}` }
    }
    let tpl = text
    if (job.sourceRef.kind === 'canvas' && job.sourceRef.nodeId !== undefined) {
      const picked = pickCanvasNode(text, job.sourceRef.nodeId)
      if (picked.kind !== 'text') return { text: '원본 Canvas 노드에서 텍스트를 읽지 못했습니다.' }
      tpl = picked.text
    }
    const next = parseTemplate(tpl)
    const diff = diffTasks(job.tasks, next.tasks)
    if (!hasDiff(diff)) return { text: `차이 없음: Task ${job.tasks.length}개가 원본과 같습니다.` }
    const out: string[] = [`"${job.title}" 원본과 차이 (실행에는 영향 없음, 읽기만 했습니다)`]
    for (const t of diff.added) out.push(`+ 추가 [${t.sourceTaskId ?? t.taskId}] ${t.title}`)
    for (const t of diff.removed) out.push(`- 삭제 [${t.sourceTaskId ?? t.taskId}] ${t.title}`)
    for (const t of diff.retitled) out.push(`~ 제목 [${t.taskId}] ${t.from} → ${t.to}`)
    for (const t of diff.restated) out.push(`~ 상태 [${t.taskId}] ${t.from} → ${t.to}`)
    out.push(`반영하려면: /adash-import ${job.sourceRef.path}${job.sourceRef.nodeId ? ` ${job.sourceRef.nodeId}` : ''} --update`)
    return { text: out.join('\n') }
  })

  on('command.run', { command: 'adash-task' }, async ($, e) => {
    const { pos } = parseArgs(e.args)
    const [id, state, ...rest] = pos
    const states: TaskState[] = ['pending', 'in_progress', 'blocked', 'completed', 'cancelled']
    if (link === null || snap === null) return { text: '연결된 작업이 없습니다. 먼저 /adash-link 하세요.' }
    if (id === undefined || state === undefined || !states.includes(state as TaskState)) {
      return { text: `사용법: /adash-task <TaskID> <${states.join('|')}> [근거]` }
    }
    const task = snap.tasks.find(t => t.taskId === id || t.sourceTaskId === id)
    if (task === undefined) return { text: `Task ${id}를 찾지 못했습니다.` }
    const now = await $.clock.now()
    const evidence = rest.join(' ')
    setSnap({
      tasks: snap.tasks.map(t =>
        t.taskId === task.taskId
          ? { ...t, state: state as TaskState, evidenceRefs: evidence !== '' && !t.evidenceRefs.includes(evidence) ? [...t.evidenceRefs, evidence] : t.evidenceRefs }
          : t,
      ),
    })
    if (snap.runState === 'completed' && countTasks(snap.tasks).remaining > 0) setSnap({ runState: 'paused' })
    addEvent($, `사용자가 Task ${id} → ${state}`, now)
    await persist($)
    return { text: `Task ${id}를 ${state}로 바꿨습니다. ${remainingText(countTasks(snap.tasks))}` }
  })

  on('command.run', { command: 'adash-diagnose' }, async $ => {
    const now = await $.clock.now()
    const rec = await loadRecords($, now)
    const lines = [
      `Claude Code ${version} · 화면 ${surface ?? '없음'} · 환경 ${environmentId}`,
      `이 세션: ${link === null ? '연결 없음' : `"${link.definitionSnapshot.title}" (${link.runId})`}`,
      `저장 기록 ${rec.keyCount}개 · 읽지 못한 기록 ${rec.skipped}개 · 저장 실패 ${queue.failures()}회`,
      '',
      ...diagRows().map(r => `[${r.status}] ${r.feature} — ${r.note}`),
    ]
    return { text: lines.join('\n') }
  })

  // ------------------------------------------------------------------ 그리기

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e) as unknown as Elements['terminal']
    const rec = await read($, records)
    const v = await read($, view)
    const p = await read($, pulse)
    lastRenderAt = await $.clock.now()
    const diag: DiagInfo = {
      version,
      surface: e.surface,
      environmentId,
      linked: link === null ? '없음' : `"${link.definitionSnapshot.title}"`,
      rows: diagRows(),
      writeFailures: queue.failures(),
    }
    return PaneBody({
      els,
      records: rec,
      view: v,
      pulse: p,
      columns: e.props.bodyColumns,
      rows: e.viewport?.rows ?? 30,
      act: actions($, e.surface),
      diag,
    }) as never
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v = await read($, view)
    if (!v.isViewer || e.props.hasSurvey) return next(e)
    const els = $.ui.resolve(e) as unknown as Elements['terminal']
    const rec = await read($, records)
    const p = await read($, pulse)
    lastRenderAt = await $.clock.now()
    return SummaryBand({
      els,
      records: rec,
      view: v,
      pulse: p,
      open: () => {
        void $.ui.open({ id: PANE, title: 'Agent Dashboard', focus: true, closeOnEscape: true })
      },
    }) as never
  })
}
