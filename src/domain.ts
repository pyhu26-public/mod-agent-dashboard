// 순수 계산 코드. 저장소·화면·모델 호출을 하지 않는다. (설계안 7, 13장)

import type {
  AgentRecord,
  Connectivity,
  JobDefinition,
  Question,
  Records,
  RunDefinition,
  RunState,
  SessionSnapshot,
  TaskItem,
  TaskState,
  UsageLedger,
  UsageTotals,
} from '../types'

/** heartbeat가 이 시간(ms)을 넘기면 우선 stale로 본다. (설계안 16장) */
export const STALE_MS = 45_000

export const emptyTotals = (): UsageTotals => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

export const emptyLedger = (): UsageLedger => ({
  totals: null,
  byAgent: {},
  minutes: {},
  seen: [],
  observedSteps: 0,
  missingSteps: 0,
  firstObservedAt: null,
})

// ---------------------------------------------------------------- Task 집계

export type TaskCounts = {
  /** 취소되지 않은 원본 Task 수. */
  valid: number
  remaining: number
  done: number
  cancelled: number
}

export function countTasks(tasks: readonly TaskItem[]): TaskCounts {
  let remaining = 0
  let done = 0
  let cancelled = 0
  for (const t of tasks) {
    if (t.state === 'cancelled') cancelled += 1
    else if (t.state === 'completed') done += 1
    else remaining += 1
  }
  return { valid: remaining + done, remaining, done, cancelled }
}

/** `잔여 3/10 · 완료 7`. 유효 Task가 0개면 완료율을 계산하지 않는다. */
export function remainingText(c: TaskCounts): string {
  if (c.valid === 0) return 'Task 미정의'
  return `잔여 ${c.remaining}/${c.valid} · 완료 ${c.done}`
}

/** 표 안에서 쓰는 짧은 형태. `3/10` */
export function remainingShort(c: TaskCounts): string {
  return c.valid === 0 ? '미정의' : `${c.remaining}/${c.valid}`
}

// ---------------------------------------------------------------- 행 기호
// 행에 쓰는 기호는 전부 여기에 모은다. 모두 표시 폭 1칸이어야 한다(East Asian Width가 Na 또는 N).
// ●■▶ 같은 Ambiguous 문자와 이모지는 터미널에 따라 2칸이 되어 열이 어긋나므로 쓰지 않는다.
// 글꼴에서 기호가 깨지면 SYMBOL_SET을 'ascii'로 바꾼다.

export const SYMBOL_SET: 'unicode' | 'ascii' = 'unicode'

/** 상태 배지 key(badgeOf)별 한 칸 기호. 대기와 쉼은 하나로 합쳤다. */
export const STATUS_SYMBOLS = {
  unicode: { answer: '?', failed: '✗', stale: '◌', running: '⏵', queued: '▫', paused: '▫', done: '✓', cancelled: '-' },
  ascii: { answer: '?', failed: 'x', stale: '?', running: '>', queued: '.', paused: '.', done: '✓', cancelled: '-' },
} as const

/**
 * Task 하나를 표시 기호 하나로. 취소한 Task는 그리지 않는다(분모에서도 빠진다).
 * 'emoji'는 2칸, 'symbol'(▪▸▫!)과 'ascii'(#+.!)는 1칸이다. 이모지가 깨지는 환경에서는 TASK_SET을 바꾼다.
 * 열 맞춤은 표시 폭 기준으로 계산하므로 어느 세트든 줄이 어긋나지 않는다.
 */
export const TASK_SET: 'emoji' | 'symbol' | 'ascii' = 'emoji'

export const TASK_MARKS: Record<'emoji' | 'symbol' | 'ascii', Record<TaskState, string>> = {
  emoji: { completed: '✅', in_progress: '🟨', pending: '🔳', blocked: '🟥', cancelled: '' },
  symbol: { completed: '▪', in_progress: '▸', pending: '▫', blocked: '!', cancelled: '' },
  ascii: { completed: '#', in_progress: '+', pending: '.', blocked: '!', cancelled: '' },
}

export const TASK_GLYPH: Record<TaskState, string> = TASK_MARKS[TASK_SET]

/** Task 하나가 차지하는 칸 수. */
export const TASK_MARK_W: number = displayWidth(TASK_GLYPH.completed)

export function statusSymbol(key: string): string {
  const table: Record<string, string> = STATUS_SYMBOLS[SYMBOL_SET]
  return table[key] ?? '?'
}

/** `▪▪▪▸▫▫`. max개를 넘으면 앞의 max개만 그리고 나머지 개수를 돌려준다. */
export function taskGlyphs(tasks: readonly TaskItem[], max: number): { text: string; more: number } {
  const shown = tasks.filter(t => t.state !== 'cancelled')
  return {
    text: shown
      .slice(0, max)
      .map(t => TASK_GLYPH[t.state])
      .join(''),
    more: Math.max(0, shown.length - max),
  }
}

/**
 * 제목이 번호로 시작하면 번호만 돌려준다. 없으면 null.
 * `02. 제목` `2 - 제목` `[02] 제목` `3) 제목` -> `02` `2` `02` `3`.
 * `2024년 계획` `3D 모델링` `1.2 개요`처럼 번호가 아닌 숫자는 건드리지 않는다.
 */
export function jobNumber(title: string): string | null {
  const t = title.trim()
  const m = /^\[(\d+)\]/.exec(t) ?? /^(\d+)\s*[.\-–—:)](?!\d)/.exec(t)
  return m?.[1] ?? null
}

/** `/home/a/project/temp` -> `temp`, `C:\work\app\` -> `app`. 폴더가 하나도 없으면 원래 값. */
export function folderName(home: string): string {
  const parts = home.split(/[\\/]+/).filter(p => p !== '')
  return parts[parts.length - 1] ?? home
}

/** 행의 한 칸 기호 · 번호(없으면 제목) · 경로 · 진행 표시. 값은 글자로만 만든다. */
export type RowCells = { key: string; symbol: string; label: string; path: string; tasks: readonly TaskItem[]; valid: number }

export function rowCells(v: RunView): RowCells {
  const b = badgeOf(v)
  return {
    key: b.key,
    symbol: statusSymbol(b.key),
    label: jobNumber(v.job.title) ?? v.job.title,
    path: folderName(v.job.home),
    tasks: v.tasks,
    valid: v.counts.valid,
  }
}

/** 상태 기호 1칸 + 공백 1칸 + 번호 칸 + 공백 + 경로 칸 + 공백. 진행 표시는 이 폭 뒤에서 시작한다. */
export function rowPrefixWidth(w: { numW: number; pathW: number }): number {
  return 1 + 1 + w.numW + 1 + w.pathW + 1
}

/** progAvail은 진행 표시에 쓸 수 있는 최대 칸 수, progW는 그 쪽 행들이 실제로 쓰는 칸 수(뒤의 ✕ 버튼 열을 맞춘다). */
export type RowLayout = { numW: number; pathW: number; progAvail: number; progW: number }

const MIN_PATH = 4
const MIN_PROGRESS = 6

/**
 * 한 화면(쪽)의 열 폭. 한 작업은 항상 한 줄이다: `기호 번호 폴더 진행`.
 * 번호(없으면 제목)·폴더 칸은 그 쪽에서 가장 긴 값에 맞추고, 같은 쪽의 모든 행이 같은 폭을 쓰므로
 * 진행 표시가 위아래로 같은 열에서 시작한다. avail은 행에 쓸 수 있는 전체 칸 수(테두리 제외).
 * 칸이 모자라면 폴더를 먼저 줄이고(최소 4칸), 그다음 진행 표시를 줄인다(넘치면 ` +N`).
 * 상태 기호는 줄이지 않고, 번호·제목 칸은 그래도 모자랄 때 마지막으로만 줄인다.
 */
export function rowLayout(cells: readonly RowCells[], avail: number, maxPath = 22): RowLayout {
  const longest = (f: (c: RowCells) => string): number => cells.reduce((m, c) => Math.max(m, displayWidth(f(c))), 0)
  const label = Math.max(2, longest(c => c.label))
  const path = Math.min(maxPath, Math.max(1, longest(c => c.path)))
  const progress = cells.reduce((m, c) => Math.max(m, displayWidth(progressText(c, Number.POSITIVE_INFINITY))), 0)
  const free = Math.max(0, avail - 4) // 상태 기호 1칸 + 칸 사이 공백 3칸을 뺀 폭
  if (label + path + progress <= free) return { numW: label, pathW: path, progAvail: free - label - path, progW: progress }
  const pathW = Math.max(Math.min(path, MIN_PATH), free - label - progress)
  const progAvail = Math.max(MIN_PROGRESS, free - label - pathW)
  const numW = label + pathW + progAvail > free ? Math.max(2, free - pathW - progAvail) : label
  return { numW, pathW, progAvail, progW: Math.min(progAvail, progress) }
}

/** 한 줄 글자. 번호·경로는 표시 폭(한글 2칸) 기준으로 자르고 채운다. */
export function rowLine(c: RowCells, w: { numW: number; pathW: number }, progress: string): string {
  return `${c.symbol} ${pad(c.label, w.numW)} ${pad(c.path, w.pathW)} ${progress}`
}

/**
 * 진행 표시 글자. avail칸(표시 폭) 안에 들어가게 하고, 넘치면 Task 개수를 줄여 ` +N`을 붙인다.
 * Task 하나는 TASK_MARK_W칸으로 센다. Task가 없으면 `미정의`.
 */
export function progressText(c: RowCells, avail: number): string {
  if (c.valid === 0) return '미정의'
  const visible = c.tasks.filter(t => t.state !== 'cancelled').length
  let max = visible
  if (visible * TASK_MARK_W > avail) {
    max = 0
    for (let n = visible - 1; n >= 0; n -= 1) {
      const suffix = ` +${visible - n}`.length
      if (n * TASK_MARK_W + suffix <= avail) {
        max = n
        break
      }
    }
  }
  const g = taskGlyphs(c.tasks, max)
  return g.text + (g.more > 0 ? ` +${g.more}` : '')
}

// ---------------------------------------------------------------- Agent 집계

export type AgentCounts = {
  running: number
  total: number
  collected: boolean
}

/** Main 1명 + 고유 하위 Agent. 같은 ID는 한 번만 센다. */
export function countAgents(
  snap: SessionSnapshot | undefined,
  isMainRunning: boolean,
): AgentCounts {
  if (snap === undefined) return { running: 0, total: 1, collected: false }
  const unique = new Map<string, AgentRecord>()
  for (const a of snap.agents) unique.set(a.agentId, a)
  let running = isMainRunning ? 1 : 0
  for (const a of unique.values()) if (a.state === 'running') running += 1
  return { running, total: 1 + unique.size, collected: snap.agentsCollected }
}

export function agentsText(c: AgentCounts): string {
  return c.collected
    ? `실행 ${c.running} / 전체 ${c.total}`
    : 'Main 1 · 하위 미수집'
}

// ---------------------------------------------------------------- Token 집계

export function sumTotals(t: UsageTotals): number {
  return t.input + t.output + t.cacheRead + t.cacheWrite
}

export type UsageInput = {
  eventId: string
  agentId: string
  at: number
  /** 응답은 왔지만 사용량이 없으면 null. */
  usage: UsageTotals | null
}

/** 요청별 원장에 한 번만 더한다. 같은 eventId가 다시 오면 아무것도 바꾸지 않는다. */
export function applyUsage(
  ledger: UsageLedger,
  input: UsageInput,
  keepSeen = 400,
): UsageLedger {
  if (ledger.seen.includes(input.eventId)) return ledger
  const seen = [...ledger.seen, input.eventId].slice(-keepSeen)
  if (input.usage === null) {
    return { ...ledger, seen, missingSteps: ledger.missingSteps + 1 }
  }
  const u = input.usage
  const base = ledger.totals ?? emptyTotals()
  const totals: UsageTotals = {
    input: base.input + u.input,
    output: base.output + u.output,
    cacheRead: base.cacheRead + u.cacheRead,
    cacheWrite: base.cacheWrite + u.cacheWrite,
  }
  const prev = ledger.byAgent[input.agentId] ?? emptyTotals()
  const byAgent = {
    ...ledger.byAgent,
    [input.agentId]: {
      input: prev.input + u.input,
      output: prev.output + u.output,
      cacheRead: prev.cacheRead + u.cacheRead,
      cacheWrite: prev.cacheWrite + u.cacheWrite,
    },
  }
  const minute = String(Math.floor(input.at / 60_000))
  const minutes = { ...ledger.minutes, [minute]: (ledger.minutes[minute] ?? 0) + sumTotals(u) }
  const keys = Object.keys(minutes).sort()
  for (const old of keys.slice(0, Math.max(0, keys.length - 180))) delete minutes[old]
  return {
    totals,
    byAgent,
    minutes,
    seen,
    observedSteps: ledger.observedSteps + 1,
    missingSteps: ledger.missingSteps,
    firstObservedAt: ledger.firstObservedAt ?? input.at,
  }
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** `관측 124K` / `관측 124K · 일부 미수집` / `미수집`. 미수집은 0이 아니다. */
export function usageText(ledger: UsageLedger | undefined): string {
  if (ledger === undefined || ledger.totals === null) return '미수집'
  const base = `관측 ${formatTokens(sumTotals(ledger.totals))}`
  return ledger.missingSteps > 0 ? `${base} · 일부 미수집` : base
}

const BARS = '▁▂▃▄▅▆▇█'

/** 분 단위 관측량 sparkline. 첫 관측 이전은 공백이다. 0으로 단정하지 않는다. */
export function sparkline(
  ledger: UsageLedger | undefined,
  now: number,
  width = 15,
): string {
  if (ledger === undefined || ledger.firstObservedAt === null) return ''
  const nowMin = Math.floor(now / 60_000)
  const firstMin = Math.floor(ledger.firstObservedAt / 60_000)
  const values: (number | null)[] = []
  for (let m = nowMin - width + 1; m <= nowMin; m += 1) {
    values.push(m < firstMin ? null : (ledger.minutes[String(m)] ?? 0))
  }
  const max = Math.max(1, ...values.map(v => v ?? 0))
  return values
    .map(v => {
      if (v === null) return ' '
      if (v === 0) return BARS[0] as string
      return BARS[Math.min(BARS.length - 1, Math.ceil((v / max) * (BARS.length - 1)))] as string
    })
    .join('')
}

// ------------------------------------------------------------- 상태·연결 판단

export function effectiveConnectivity(
  snap: SessionSnapshot | undefined,
  now: number,
): Connectivity {
  if (snap === undefined) return 'unknown'
  if (snap.connectivity === 'disconnected') return 'disconnected'
  if (snap.heartbeatAt === null) return 'unknown'
  return now - snap.heartbeatAt > STALE_MS ? 'stale' : 'connected'
}

export type RunView = {
  run: RunDefinition
  job: JobDefinition
  snap: SessionSnapshot | undefined
  /** 현재 이 실행 소속의 미해결 질문. */
  pending: Question[]
  runState: RunState
  connectivity: Connectivity
  tasks: TaskItem[]
  counts: TaskCounts
  agents: AgentCounts
  /** 답변 대기 중인 가장 오래된 질문의 시작 시각. 없으면 null. */
  oldestPendingAt: number | null
  updatedAt: number
}

/** 실행 대표 세션: 가장 최근에 갱신한 세션 하나. */
export function representativeSession(
  runId: string,
  sessions: readonly SessionSnapshot[],
): SessionSnapshot | undefined {
  let best: SessionSnapshot | undefined
  for (const s of sessions) {
    if (s.runId !== runId) continue
    if (best === undefined || s.updatedAt > best.updatedAt) best = s
  }
  return best
}

export function viewOfRun(
  run: RunDefinition,
  records: Records,
  now: number,
): RunView {
  const snap = representativeSession(run.runId, records.sessions)
  const pending = records.questions
    .filter(q => q.runId === run.runId && q.status === 'pending')
    .sort((a, b) => a.createdAt - b.createdAt)
  const connectivity = effectiveConnectivity(snap, now)
  const tasks = snap?.tasks ?? run.definitionSnapshot.tasks
  let runState: RunState = snap?.runState ?? 'queued'
  // 질문이 남아 있으면 세션이 아직 끝나지 않았다는 뜻이다. 완료로 보이지 않게 한다.
  if (pending.length > 0 && runState !== 'failed' && runState !== 'cancelled') {
    runState = 'waiting_input'
  } else if (runState === 'waiting_input') {
    // 열린 질문이 없는데 기록만 답변 대기로 남은 경우. 멈춘 질문이 완료 판정을 막지 않게 한다.
    runState = canComplete(tasks, 0) ? 'completed' : 'paused'
  }
  return {
    run,
    job: run.definitionSnapshot,
    snap,
    pending,
    runState,
    connectivity,
    tasks,
    counts: countTasks(tasks),
    agents: countAgents(snap, runState === 'running'),
    oldestPendingAt: pending[0]?.createdAt ?? null,
    updatedAt: snap?.updatedAt ?? run.createdAt,
  }
}

/**
 * 질문이 생긴 뒤(since 이후) 세션이 새 턴을 시작했거나 끝낸 시각. 없으면 null.
 * 질문 호출은 사용자가 답하거나 건너뛰어야 끝나고, 턴은 그 뒤에야 이어지므로 이 기록이 있으면 호출은 끝난 것이다.
 */
export function turnActivityAfter(events: readonly { at: number; text: string }[], since: number): number | null {
  for (const ev of events) {
    if (ev.at > since && (ev.text === '턴 시작' || ev.text.startsWith('턴 종료'))) return ev.at
  }
  return null
}

/**
 * 같은 작업(run)에 더 늦게 시작한 다른 세션이 붙어 있으면, 옛 세션이 남긴 미해결 질문은
 * 이어받으면서 사라진 것으로 보고 `dismissed`(중단)로 바꿔 돌려준다.
 * 저장소는 건드리지 않고 읽은 값만 바꾼다. 질문 주인 세션이 가장 늦게 시작했다면 그대로 둔다.
 */
export function supersedeQuestions(rec: Records): Records {
  const epochOf = new Map<string, number>()
  const ownerOf = new Map<string, SessionSnapshot>()
  const newest = new Map<string, SessionSnapshot>()
  for (const s of rec.sessions) {
    epochOf.set(`${s.runId}:${s.sessionId}`, s.collectorEpoch)
    ownerOf.set(`${s.runId}:${s.sessionId}`, s)
    const cur = newest.get(s.runId)
    if (cur === undefined || s.collectorEpoch > cur.collectorEpoch) newest.set(s.runId, s)
  }
  rec.questions = rec.questions.map(q => {
    if (q.status !== 'pending') return q
    // 질문 뒤에 주인 세션이 새 턴을 진행했다면 질문 호출은 이미 끝난 것이다. 해결로 본다.
    const owner = ownerOf.get(`${q.runId}:${q.sessionId}`)
    const doneAt = owner === undefined ? null : turnActivityAfter(owner.events, q.createdAt)
    if (doneAt !== null) return { ...q, status: 'resolved' as const, resolvedAt: doneAt }
    const latest = newest.get(q.runId)
    if (latest === undefined || latest.sessionId === q.sessionId) return q
    const ownerEpoch = epochOf.get(`${q.runId}:${q.sessionId}`) ?? q.createdAt
    if (latest.collectorEpoch <= ownerEpoch) return q
    return { ...q, status: 'dismissed' as const, resolvedAt: latest.collectorEpoch }
  })
  return rec
}

/** 작업별 최신 실행. 과거 실행은 이력에서 본다. */
export function latestRuns(records: Records, now: number): RunView[] {
  const latest = new Map<string, RunDefinition>()
  for (const r of records.runs) {
    const cur = latest.get(r.jobId)
    if (cur === undefined || r.createdAt > cur.createdAt) latest.set(r.jobId, r)
  }
  return [...latest.values()].map(r => viewOfRun(r, records, now))
}

/** 값이 작을수록 위. 미해결 답변 → 오류 → 연결 지연 → 실행 중 → 대기 → 완료. */
export function rank(v: RunView): number {
  if (v.pending.length > 0) return 0
  if (v.runState === 'failed') return 1
  const isLive = v.runState !== 'completed' && v.runState !== 'cancelled'
  if (isLive && (v.connectivity === 'stale' || v.connectivity === 'disconnected')) return 2
  if (v.runState === 'running') return 3
  if (v.runState === 'queued' || v.runState === 'paused') return 4
  if (v.runState === 'completed') return 5
  return 6
}

export function sortRuns(list: readonly RunView[]): RunView[] {
  return [...list].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra !== rb) return ra - rb
    if (ra === 0) return (a.oldestPendingAt ?? 0) - (b.oldestPendingAt ?? 0)
    return b.updatedAt - a.updatedAt
  })
}

export type StatusBadge = { mark: string; label: string; key: string }

/** 색이 없어도 구분되는 텍스트 표식. */
export function badgeOf(v: RunView): StatusBadge {
  if (v.pending.length > 0) return { mark: '!', label: '답변', key: 'answer' }
  switch (v.runState) {
    case 'failed':
      return { mark: 'x', label: '오류', key: 'failed' }
    case 'completed':
      return { mark: '✓', label: '완료', key: 'done' }
    case 'cancelled':
      return { mark: '-', label: '취소', key: 'cancelled' }
    case 'queued':
      return { mark: '.', label: '대기', key: 'queued' }
    case 'paused':
      return { mark: '=', label: '쉼', key: 'paused' }
    default:
      break
  }
  if (v.connectivity === 'stale') return { mark: '?', label: '지연', key: 'stale' }
  if (v.connectivity === 'disconnected') return { mark: '?', label: '끊김', key: 'stale' }
  return { mark: '>', label: '실행', key: 'running' }
}

export const STATUS_FILTERS: readonly { value: string; label: string }[] = [
  { value: 'all', label: '전체 상태' },
  { value: 'answer', label: '답변 필요' },
  { value: 'running', label: '실행 중' },
  { value: 'stale', label: '연결 지연·끊김' },
  { value: 'paused', label: '쉼·대기' },
  { value: 'done', label: '완료' },
]

export function matchesFilter(
  v: RunView,
  opts: {
    statusFilter: string
    search: string
    includeDone: boolean
    includeArchived: boolean
    archivedJobIds: readonly string[]
  },
): boolean {
  const badge = badgeOf(v)
  if (!opts.includeArchived && opts.archivedJobIds.includes(v.job.jobId)) return false
  if (!opts.includeDone && (badge.key === 'done' || badge.key === 'cancelled')) {
    // 완료된 것도 사용자가 완료 필터를 직접 골랐다면 보여준다.
    if (opts.statusFilter !== 'done') return false
  }
  if (opts.statusFilter !== 'all') {
    const f = opts.statusFilter
    const ok =
      f === badge.key ||
      (f === 'paused' && (badge.key === 'queued' || badge.key === 'paused'))
    if (!ok) return false
  }
  const q = opts.search.trim().toLowerCase()
  if (q === '') return true
  return (
    v.job.title.toLowerCase().includes(q) ||
    v.job.home.toLowerCase().includes(q) ||
    v.job.environmentId.toLowerCase().includes(q)
  )
}

export type Totals = {
  jobs: number
  liveRuns: number
  answerRuns: number
  questions: number
  tasksRemaining: number
  tasksValid: number
  agentsRunning: number
  agentsTotal: number
  tokens: number | null
  tokensPartial: boolean
}

export function summarize(views: readonly RunView[]): Totals {
  const t: Totals = {
    jobs: views.length,
    liveRuns: 0,
    answerRuns: 0,
    questions: 0,
    tasksRemaining: 0,
    tasksValid: 0,
    agentsRunning: 0,
    agentsTotal: 0,
    tokens: null,
    tokensPartial: false,
  }
  for (const v of views) {
    if (v.runState === 'running' || v.runState === 'waiting_input') t.liveRuns += 1
    if (v.pending.length > 0) {
      t.answerRuns += 1
      t.questions += v.pending.length
    }
    t.tasksRemaining += v.counts.remaining
    t.tasksValid += v.counts.valid
    t.agentsRunning += v.agents.running
    t.agentsTotal += v.agents.total
    const led = v.snap?.usage
    if (led === undefined || led.totals === null) {
      t.tokensPartial = true
    } else {
      t.tokens = (t.tokens ?? 0) + sumTotals(led.totals)
      if (led.missingSteps > 0) t.tokensPartial = true
    }
  }
  return t
}

// ---------------------------------------------------------- 실행 완료 판단

/**
 * 실행을 완료로 확정해도 되는가. turn.complete 한 번으로는 완료가 아니다.
 * 유효 Task가 있고 모두 끝났으며, 미해결 질문이 없을 때만 true.
 */
export function canComplete(tasks: readonly TaskItem[], pendingQuestions: number): boolean {
  const c = countTasks(tasks)
  return c.valid > 0 && c.remaining === 0 && pendingQuestions === 0
}

// ---------------------------------------------------------- 질문·확인

/** 아직 확인하지 않은 질문(새 ID 또는 내용이 바뀐 revision)만 재알림 대상이다. */
export function unacknowledged(
  questions: readonly Question[],
  acknowledged: Readonly<Record<string, number>>,
): Question[] {
  return questions.filter(
    q => q.status === 'pending' && (acknowledged[q.questionId] ?? 0) < q.revision,
  )
}

export function formatWait(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `대기 ${s}초`
  const m = Math.floor(s / 60)
  if (m < 60) return `대기 ${m}분`
  return `대기 ${Math.floor(m / 60)}시간 ${m % 60}분`
}

// ---------------------------------------------------------- 문자열 폭 맞춤

function charWidth(code: number): number {
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    // 이모지: 터미널에서 2칸을 차지한다. (✅ ⬜ ❌ 와 🟩 🟥 같은 색 네모)
    (code >= 0x1f300 && code <= 0x1faff) ||
    code === 0x2705 ||
    code === 0x274c ||
    code === 0x2b1b ||
    code === 0x2b1c
  ) {
    return 2
  }
  return 1
}

/** 터미널 칸 수. 한글·한자는 2칸. */
export function displayWidth(s: string): number {
  let w = 0
  for (const ch of s) w += charWidth(ch.codePointAt(0) ?? 0)
  return w
}

export function clip(s: string, width: number): string {
  if (displayWidth(s) <= width) return s
  let out = ''
  let w = 0
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0) ?? 0)
    if (w + cw > width - 1) break
    out += ch
    w += cw
  }
  return `${out}…`
}

export function pad(s: string, width: number): string {
  const c = clip(s, width)
  return c + ' '.repeat(Math.max(0, width - displayWidth(c)))
}

/** `/home/a/project/temp` -> `…/project/temp`. 전체 경로는 상세에서 본다. */
export function shortHome(home: string, keep = 2): string {
  const parts = home.split(/[\\/]+/).filter(p => p !== '')
  if (parts.length <= keep) return home
  return `…/${parts.slice(-keep).join('/')}`
}

// ---------------------------------------------------------- 같은 Home 충돌

/** 같은 Home에서 아직 끝나지 않은 다른 실행을 찾는다. 쓰기 작업 동시 시작을 막는 데 쓴다. */
export function homeConflicts(
  records: Records,
  home: string,
  environmentId: string,
  exceptRunId: string | null,
  now: number,
): RunView[] {
  const norm = (p: string): string => p.replace(/[\\/]+$/, '').toLowerCase()
  return records.runs
    .filter(r => r.runId !== exceptRunId)
    .map(r => viewOfRun(r, records, now))
    .filter(
      v =>
        norm(v.job.home) === norm(home) &&
        v.job.environmentId === environmentId &&
        v.runState !== 'completed' &&
        v.runState !== 'cancelled' &&
        v.runState !== 'failed' &&
        v.connectivity !== 'disconnected' &&
        v.connectivity !== 'unknown',
    )
}

/** 빠른 비암호화 해시(FNV-1a, 32비트). 원본 식별자용이며 보안용이 아니다. */
export function fnv(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}
