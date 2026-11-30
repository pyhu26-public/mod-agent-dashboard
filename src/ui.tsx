// 화면 그리기. 읽기와 그리기만 한다: 파일 쓰기·모델 호출·프로세스 시작을 하지 않는다. (설계안 5·6장, 11장)
// 폭이 넓으면 표, 좁으면 2~3줄짜리 항목으로 바꾼다. 색이 없어도 `! 답변` `> 실행` `✓ 완료` 글자로 구분된다.

import type { Elements, RenderChildren } from 'claude-code'

import type {
  AgentRecord,
  Question,
  Records,
  TaskItem,
  TaskState,
  ViewState,
} from '../types'
import {
  STATUS_FILTERS,
  agentsText,
  badgeOf,
  clip,
  countTasks,
  displayWidth,
  formatTokens,
  formatWait,
  latestRuns,
  matchesFilter,
  pad,
  remainingText,
  shortHome,
  sortRuns,
  sparkline,
  sumTotals,
  summarize,
  taskGlyphs,
  unacknowledged,
  usageText,
  viewOfRun,
} from './domain'
import type { RunView, Totals } from './domain'

type Els = Elements['terminal']

export type Actions = {
  setView: (fn: (v: ViewState) => ViewState) => void
  ack: (q: Question) => void
  copy: (text: string, what: string) => void
  refresh: () => void
  toggleExpanded: (id: string) => void
}

export type DiagRow = { feature: string; status: '지원' | '미지원' | '미검증' | '미구현'; note: string }

export type DiagInfo = {
  version: string
  surface: string
  environmentId: string
  linked: string
  rows: DiagRow[]
  writeFailures: number
}

export type PaneArgs = {
  els: Els
  records: Records
  view: ViewState
  pulse: number
  columns: number
  rows: number
  act: Actions
  diag: DiagInfo
}

/** 폭이 이만큼 이상이면 표로 그린다. */
export const WIDE = 92

const TASK_LABEL: Record<TaskState, string> = {
  pending: '대기',
  in_progress: '실행 중',
  blocked: '막힘',
  completed: '완료',
  cancelled: '취소',
}

const CONN_LABEL = {
  connected: '연결됨',
  stale: '연결 지연',
  disconnected: '연결 끊김',
  unknown: '연결 확인 중',
} as const

const KIND_LABEL = { ask: '질문', permission: '권한 요청', notification: '알림' } as const

function badgeColor(key: string): string | undefined {
  if (key === 'answer') return 'warning'
  if (key === 'failed') return 'error'
  if (key === 'done') return 'success'
  if (key === 'running') return 'suggestion'
  if (key === 'stale') return 'warning'
  return undefined
}

function questionSummary(v: RunView, now: number): string {
  const q = v.pending[0]
  if (q === undefined) return ''
  const more = v.pending.length > 1 ? ` 외 ${v.pending.length - 1}건` : ''
  return `${clip(q.text, 60)}${more} · ${formatWait(now - q.createdAt)}`
}

// ------------------------------------------------------------------ 공통 요약

/** `작업 [3]  진행 [3]  답변 [2/2]  Task [12/19]` + 구분선. 답변은 [질문 수/답변이 필요한 작업 수], Task는 [잔여/전체]. */
function SummaryHeader(a: PaneArgs, t: Totals): RenderChildren {
  const { Box, Text } = a.els
  return (
    <Box flexDirection="column">
      <Box gap={2}>
        <Text bold>{`작업 [${t.jobs}]`}</Text>
        <Text bold>{`진행 [${t.liveRuns}]`}</Text>
        <Text bold color={t.questions > 0 ? 'warning' : undefined}>
          {`답변 [${t.questions}/${t.answerRuns}]`}
        </Text>
        <Text bold>{`Task [${t.tasksValid === 0 ? '미정의' : `${t.tasksRemaining}/${t.tasksValid}`}]`}</Text>
      </Box>
      <Text dimColor>{'─'.repeat(Math.max(10, a.columns - 2))}</Text>
      {a.records.skipped > 0 && (
        <Text color="warning">
          수집 오류: 읽지 못한 기록 {a.records.skipped}개를 건너뛰었습니다. 진단 탭에서 확인하세요.
        </Text>
      )}
    </Box>
  )
}

function Tabs(a: PaneArgs, inboxCount: number): RenderChildren {
  const { Box, Button } = a.els
  const tabs: [string, string][] = [
    ['jobs', '작업별 현황'],
    ['tasks', '전체 Task'],
    ['inbox', inboxCount > 0 ? `답변함 (${inboxCount})` : '답변함'],
    ['diag', '진단'],
  ]
  if (a.view.selectedRunId !== null) tabs.splice(3, 0, ['detail', '상세'])
  return (
    <Box flexWrap="wrap" gap={1}>
      {tabs.map(([id, label]) => (
        <Button
          key={`tab-${id}`}
          label={label}
          variant={a.view.tab === id ? 'primary' : 'secondary'}
          onPress={() => a.act.setView(v => ({ ...v, tab: id as ViewState['tab'], page: 0 }))}
        />
      ))}
    </Box>
  )
}

function Filters(a: PaneArgs): RenderChildren {
  const { Box, Button, Input, Select } = a.els
  const v = a.view
  return (
    <Box flexDirection="column">
      <Box flexWrap="wrap" gap={1}>
        <Select
          key="status"
          label="상태"
          value={v.statusFilter}
          options={STATUS_FILTERS.map(f => ({ value: f.value, label: f.label }))}
          onSelect={val => a.act.setView(s => ({ ...s, statusFilter: val, page: 0 }))}
        />
        <Input
          key="search"
          label="검색"
          placeholder="제목·Home"
          value={v.search}
          onInput={val => a.act.setView(s => ({ ...s, search: val, page: 0 }))}
          onSubmit={val => a.act.setView(s => ({ ...s, search: val, page: 0 }))}
        />
      </Box>
      <Box flexWrap="wrap" gap={1}>
        <Button
          key="done"
          label={`완료 포함 ${v.includeDone ? '[켬]' : '[끔]'}`}
          onPress={() => a.act.setView(s => ({ ...s, includeDone: !s.includeDone, page: 0 }))}
        />
        <Button
          key="archived"
          label={`보관함 ${v.includeArchived ? '[보임]' : '[숨김]'}`}
          onPress={() => a.act.setView(s => ({ ...s, includeArchived: !s.includeArchived, page: 0 }))}
        />
        <Button
          key="motion"
          label={`강조 효과 ${v.motionEnabled ? '[켬]' : '[끔]'}`}
          onPress={() => a.act.setView(s => ({ ...s, motionEnabled: !s.motionEnabled }))}
        />
        <Button key="refresh" label="새로고침" onPress={a.act.refresh} />
      </Box>
    </Box>
  )
}

function Pager(a: PaneArgs, total: number, size: number): RenderChildren {
  const { Box, Button, Text } = a.els
  const pages = Math.max(1, Math.ceil(total / size))
  if (pages <= 1) return null
  const page = Math.min(a.view.page, pages - 1)
  return (
    <Box gap={1}>
      <Button
        key="prev"
        label="이전"
        onPress={() => a.act.setView(s => ({ ...s, page: Math.max(0, page - 1) }))}
      />
      <Text dimColor>
        {page + 1} / {pages}쪽 ({total}건)
      </Text>
      <Button
        key="next"
        label="다음"
        onPress={() => a.act.setView(s => ({ ...s, page: Math.min(pages - 1, page + 1) }))}
      />
    </Box>
  )
}

// ------------------------------------------------------------------ 작업별 현황

/** 행 하나에 그리는 Task 이모지 최대 개수. 넘으면 ` +N`으로 줄인다. */
const GLYPH_MAX = 10
/** 각 칸의 폭. 줄을 맞추려고 바깥쪽에서 채운다. */
const W_STATUS = 8 // [! 답변]
const W_HOME = 18 // […/project/temp]
const W_AGENT = 5 // [12]
const W_TOKEN = 8 // [737K+] [미수집]

/** 행의 [Home] [Agent] [Token] 칸과 Task 이모지 줄. 못 읽은 값은 0이 아니라 미수집(?)으로 둔다. */
function sessionCells(v: RunView): { home: string; agent: string; token: string; glyphs: string } {
  const led = v.snap?.usage
  const token =
    led === undefined || led.totals === null
      ? '[미수집]'
      : `[${formatTokens(sumTotals(led.totals))}${led.missingSteps > 0 ? '+' : ''}]`
  const g = taskGlyphs(v.tasks, GLYPH_MAX)
  return {
    home: `[${shortHome(v.job.home)}]`,
    agent: `[${v.agents.collected ? v.agents.total : '?'}]`,
    token,
    glyphs: v.counts.valid === 0 ? '미정의' : g.text + (g.more > 0 ? ` +${g.more}` : ''),
  }
}

/**
 * 세션 한 줄: `[! 답변] [제목] […/project/temp] [2] [737K] ✅✅✅🟩🟩`
 * 순서는 [상태] [제목] [경로] [Agent 수] [Token] Task 이모지.
 * Agent는 Main과 하위 Agent를 더한 전체 수, Token은 관측한 입력·출력·캐시 합, `+`는 일부 미수집.
 */
function JobRow(a: PaneArgs, v: RunView, isWide: boolean, titleWidth: number, hasFresh: boolean): RenderChildren {
  const { Box, Button, Text } = a.els
  const b = badgeOf(v)
  const color = badgeColor(b.key)
  const isAnswer = b.key === 'answer'
  // 새 질문이 있을 때만 배지 밝기를 1초 간격으로 바꾼다. 글자는 항상 읽힌다.
  const isPulsing = isAnswer && hasFresh && a.pulse > 0 && a.view.motionEnabled && a.pulse % 2 === 1
  const now = a.records.builtAt
  const select = (): void =>
    a.act.setView(s => ({ ...s, selectedRunId: v.run.runId, tab: 'detail', page: 0 }))
  const badge = `[${b.mark} ${b.label}]`
  const conn = v.connectivity === 'connected' || v.runState === 'completed' ? '' : ` (${CONN_LABEL[v.connectivity]})`
  const c = sessionCells(v)

  const body = isWide ? (
    <Button key={`row-${v.run.runId}`} plain onPress={select}>
      <Text color={color} bold={isAnswer} inverse={isPulsing}>
        {pad(badge, W_STATUS)}
      </Text>
      <Text bold> {`[${pad(v.job.title + conn, titleWidth)}]`}</Text>
      <Text dimColor> {pad(c.home, W_HOME)}</Text>
      <Text> {pad(c.agent, W_AGENT)}</Text>
      <Text> {pad(c.token, W_TOKEN)}</Text>
      <Text> {c.glyphs}</Text>
    </Button>
  ) : (
    <Box flexDirection="column">
      <Button key={`row-${v.run.runId}`} plain onPress={select}>
        <Text color={color} bold={isAnswer} inverse={isPulsing}>
          {badge}
        </Text>
        <Text bold> {`[${v.job.title}${conn}]`}</Text>
      </Button>
      <Text dimColor>
        {'  '}
        {c.home} {c.agent} {c.token} {c.glyphs}
      </Text>
    </Box>
  )

  if (!isAnswer) {
    return (
      <Box key={`wrap-${v.run.runId}`} flexDirection="column" paddingX={1}>
        {body}
      </Box>
    )
  }
  // 답변 필요: 고정 테두리 + 질문 요약 + 대기 시간. 확인해도 해결 전까지 유지된다.
  return (
    <Box key={`wrap-${v.run.runId}`} flexDirection="column" borderStyle="round" borderColor="warning" paddingX={0}>
      {body}
      <Text color="warning">
        {'  '}
        {questionSummary(v, now)}
      </Text>
    </Box>
  )
}

function JobsTab(a: PaneArgs, views: RunView[]): RenderChildren {
  const { Box, Text } = a.els
  const isWide = a.columns >= WIDE
  const v = a.view
  const filtered = sortRuns(views).filter(r =>
    matchesFilter(r, {
      statusFilter: v.statusFilter,
      search: v.search,
      includeDone: v.includeDone,
      includeArchived: v.includeArchived,
      archivedJobIds: v.archivedJobIds,
    }),
  )
  const size = isWide ? Math.max(4, a.rows - 18) : Math.max(2, Math.floor((a.rows - 18) / 4))
  const page = Math.min(v.page, Math.max(0, Math.ceil(filtered.length / size) - 1))
  const slice = filtered.slice(page * size, page * size + size)
  // 제목 칸 = 전체 폭 - (상태·경로·Agent·Token 칸, 칸 사이 공백 5, 제목 괄호 2, 테두리 2) - Task 이모지 칸
  const maxValid = slice.reduce((m, r) => Math.max(m, r.counts.valid), 0)
  const glyphCols = Math.max(6, Math.min(maxValid, GLYPH_MAX) * 2 + (maxValid > GLYPH_MAX ? 4 : 0))
  const titleWidth = Math.max(12, a.columns - (W_STATUS + W_HOME + W_AGENT + W_TOKEN + 5 + 2 + 2) - glyphCols)
  const fresh = new Set(unacknowledged(a.records.questions, v.acknowledged).map(q => q.runId))
  return (
    <Box flexDirection="column">
      {slice.length === 0 && (
        <Text dimColor>
          {views.length === 0
            ? '등록된 작업이 없습니다. /adash-import <파일> 로 가져오세요.'
            : '조건에 맞는 작업이 없습니다. 필터를 바꿔 보세요.'}
        </Text>
      )}
      {slice.map(r => JobRow(a, r, isWide, titleWidth, fresh.has(r.run.runId)))}
      {Pager(a, filtered.length, size)}
    </Box>
  )
}

// ------------------------------------------------------------------ 전체 Task

type TaskRowData = { view: RunView; task: TaskItem; index: number }

function assigneeName(v: RunView, t: TaskItem): string {
  if (t.assigneeAgentId === null) return '미지정'
  const ag: AgentRecord | undefined = v.snap?.agents.find(x => x.agentId === t.assigneeAgentId)
  return ag?.role ?? '미지정'
}

function taskLabel(v: RunView, t: TaskItem): string {
  if (t.approvalRequired && t.state !== 'completed' && t.state !== 'cancelled' && v.pending.length > 0) {
    return '승인 필요'
  }
  return TASK_LABEL[t.state]
}

function TaskLine(a: PaneArgs, d: TaskRowData, isWide: boolean, titleW: number, showJob: boolean): RenderChildren {
  const { Box, Text } = a.els
  const label = taskLabel(d.view, d.task)
  const isDone = d.task.state === 'completed' || d.task.state === 'cancelled'
  const nth = a.records.runs
    .filter(r => r.jobId === d.view.job.jobId)
    .sort((x, y) => x.createdAt - y.createdAt)
    .findIndex(r => r.runId === d.view.run.runId)
  const runLabel = `${nth + 1}차`
  const id = d.task.sourceTaskId ?? d.task.taskId
  if (isWide) {
    return (
      <Text key={`t-${d.view.run.runId}-${d.task.taskId}`} dimColor={isDone}>
        {showJob ? `${pad(d.view.job.title, 22)} ` : ''}
        {pad(`[${id}] ${d.task.title}`, titleW)} {pad(label, 9)} {pad(assigneeName(d.view, d.task), 10)} {runLabel}
      </Text>
    )
  }
  return (
    <Box key={`t-${d.view.run.runId}-${d.task.taskId}`} flexDirection="column">
      <Text dimColor={isDone}>
        {isDone ? '✓' : '·'} [{id}] {d.task.title}
      </Text>
      <Text dimColor>
        {'    '}
        {showJob ? `${d.view.job.title} · ` : ''}
        {label} · {assigneeName(d.view, d.task)} · {runLabel}
      </Text>
    </Box>
  )
}

function TasksTab(a: PaneArgs, views: RunView[]): RenderChildren {
  const { Box, Button, Text } = a.els
  const isWide = a.columns >= WIDE
  const v = a.view
  const visible = sortRuns(views).filter(r =>
    matchesFilter(r, {
      statusFilter: v.statusFilter,
      search: v.search,
      includeDone: true,
      includeArchived: v.includeArchived,
      archivedJobIds: v.archivedJobIds,
    }),
  )
  const isShown = (t: TaskItem, runId: string): boolean =>
    v.includeDone || v.expandAll || v.expandedIds.includes(`done:${runId}`) || (t.state !== 'completed' && t.state !== 'cancelled')

  const controls = (
    <Box flexWrap="wrap" gap={1}>
      <Button
        key="group"
        label={v.groupByJob ? '평면 목록으로' : '작업별로 묶기'}
        onPress={() => a.act.setView(s => ({ ...s, groupByJob: !s.groupByJob, page: 0 }))}
      />
      <Button
        key="expandAll"
        label={v.expandAll ? '모두 접기' : '모두 펼치기'}
        onPress={() => a.act.setView(s => ({ ...s, expandAll: !s.expandAll }))}
      />
      <Text dimColor>{v.includeDone || v.expandAll ? '완료 포함' : '기본: 미완료만'}</Text>
    </Box>
  )

  if (v.groupByJob) {
    const size = Math.max(8, a.rows - 20)
    let used = 0
    const blocks: RenderChildren[] = []
    for (const r of visible) {
      const shownTasks = r.tasks.filter(t => isShown(t, r.run.runId))
      const doneHidden = r.tasks.filter(t => (t.state === 'completed' || t.state === 'cancelled') && !isShown(t, r.run.runId)).length
      const isOpen = v.expandedIds.includes(`done:${r.run.runId}`)
      blocks.push(
        <Box key={`g-${r.run.runId}`} flexDirection="column">
          <Box gap={1}>
            <Text bold>{r.job.title}</Text>
            <Text dimColor>{remainingText(r.counts)}</Text>
            {(doneHidden > 0 || isOpen) && (
              <Button
                key={`fold-${r.run.runId}`}
                label={isOpen ? '완료 접기' : `완료한 ${doneHidden}개 펼치기`}
                onPress={() => a.act.toggleExpanded(`done:${r.run.runId}`)}
              />
            )}
          </Box>
          {r.counts.valid === 0 && <Text dimColor>  Task 미정의</Text>}
          {shownTasks.map((t, i) => TaskLine(a, { view: r, task: t, index: i }, isWide, Math.max(20, a.columns - 28), false))}
        </Box>,
      )
      used += 1 + shownTasks.length
    }
    return (
      <Box flexDirection="column">
        {controls}
        {blocks.length === 0 && <Text dimColor>표시할 작업이 없습니다.</Text>}
        {blocks}
        {used > size && <Text dimColor>목록이 길면 창을 스크롤하거나 검색·필터로 줄이세요.</Text>}
      </Box>
    )
  }

  const rows: TaskRowData[] = []
  for (const r of visible) {
    r.tasks.forEach((t, i) => {
      if (isShown(t, r.run.runId)) rows.push({ view: r, task: t, index: i })
    })
  }
  const size = isWide ? Math.max(6, a.rows - 18) : Math.max(3, Math.floor((a.rows - 18) / 2))
  const page = Math.min(v.page, Math.max(0, Math.ceil(rows.length / size) - 1))
  const titleW = Math.max(20, a.columns - 22 - 9 - 10 - 4 - 4)
  return (
    <Box flexDirection="column">
      {controls}
      {isWide && (
        <Text dimColor>
          {pad('소속 작업', 22)} {pad('Task', titleW)} {pad('상태', 9)} {pad('담당', 10)} 실행
        </Text>
      )}
      {rows.length === 0 && <Text dimColor>표시할 Task가 없습니다.</Text>}
      {rows.slice(page * size, page * size + size).map(d => TaskLine(a, d, isWide, titleW, true))}
      {Pager(a, rows.length, size)}
    </Box>
  )
}

// ------------------------------------------------------------------ 답변함

function QuestionBox(a: PaneArgs, q: Question, title: string, canOpen: boolean): RenderChildren {
  const { Box, Button, Text } = a.els
  const now = a.records.builtAt
  const isAcked = (a.view.acknowledged[q.questionId] ?? 0) >= q.revision
  const isPulsing = !isAcked && a.pulse > 0 && a.view.motionEnabled && a.pulse % 2 === 1
  return (
    <Box key={`q-${q.questionId}`} flexDirection="column" borderStyle="round" borderColor="warning">
      <Box gap={1}>
        <Text color="warning" bold inverse={isPulsing}>
          ! 답변 필요
        </Text>
        <Text bold>{title}</Text>
        <Text dimColor>
          {KIND_LABEL[q.kind]} · {formatWait(now - q.createdAt)}
          {isAcked ? ' · 확인함' : ' · 새 질문'}
        </Text>
      </Box>
      <Text>{clip(q.text, Math.max(30, a.columns - 6))}</Text>
      {q.options.length > 0 && <Text dimColor>선택지: {clip(q.options.join(' / '), Math.max(30, a.columns - 12))}</Text>}
      <Text dimColor>세션 {q.sessionId.slice(0, 8)} · 답변은 원래 터미널에서 합니다.</Text>
      <Box gap={1}>
        {!isAcked && <Button key={`ack-${q.questionId}`} label="확인" onPress={() => a.act.ack(q)} />}
        {canOpen && (
          <Button
            key={`open-${q.questionId}`}
            label="상세"
            onPress={() => a.act.setView(s => ({ ...s, selectedRunId: q.runId, tab: 'detail', page: 0 }))}
          />
        )}
      </Box>
    </Box>
  )
}

function InboxTab(a: PaneArgs): RenderChildren {
  const { Box, Text } = a.els
  const pending = a.records.questions
    .filter(q => q.status === 'pending')
    .sort((x, y) => x.createdAt - y.createdAt)
  const resolved = a.records.questions
    .filter(q => q.status !== 'pending')
    .sort((x, y) => (y.resolvedAt ?? 0) - (x.resolvedAt ?? 0))
    .slice(0, 5)
  const titleOf = (runId: string): string =>
    a.records.runs.find(r => r.runId === runId)?.definitionSnapshot.title ?? runId
  return (
    <Box flexDirection="column">
      <Text dimColor>확인은 움직임만 끕니다. 질문 소유 세션이 해결을 확정해야 답변 필요가 사라집니다.</Text>
      {pending.length === 0 && <Text>답변이 필요한 질문이 없습니다.</Text>}
      {pending.map(q => QuestionBox(a, q, titleOf(q.runId), true))}
      {resolved.length > 0 && <Text dimColor>최근 해결·중단 {resolved.length}건</Text>}
      {resolved.map(q => (
        <Text key={`r-${q.questionId}`} dimColor>
          {q.status === 'resolved' ? '✓ 해결' : '- 중단'} {titleOf(q.runId)} · {clip(q.text, Math.max(20, a.columns - 24))}
        </Text>
      ))}
    </Box>
  )
}

// ------------------------------------------------------------------ 상세

function DetailTab(a: PaneArgs): RenderChildren {
  const { Box, Button, Progress, Text } = a.els
  const run = a.records.runs.find(r => r.runId === a.view.selectedRunId)
  if (run === undefined) {
    return (
      <Box flexDirection="column">
        <Text dimColor>선택한 실행을 찾지 못했습니다.</Text>
        <Button key="back" label="← 목록" onPress={() => a.act.setView(s => ({ ...s, tab: 'jobs', selectedRunId: null }))} />
      </Box>
    )
  }
  const now = a.records.builtAt
  const v = viewOfRun(run, a.records, now)
  const b = badgeOf(v)
  const snap = v.snap
  const job = v.job
  const showDone = a.view.includeDone || a.view.expandAll || a.view.expandedIds.includes(`done:${run.runId}`)
  const open = v.tasks.filter(t => t.state !== 'completed' && t.state !== 'cancelled')
  const closed = v.tasks.filter(t => t.state === 'completed' || t.state === 'cancelled')
  const led = snap?.usage
  const isArchived = a.view.archivedJobIds.includes(job.jobId)
  const history = a.records.runs
    .filter(r => r.jobId === job.jobId)
    .sort((x, y) => y.createdAt - x.createdAt)
  const agents: AgentRecord[] = snap?.agents ?? []
  return (
    <Box flexDirection="column">
      <Box gap={1} flexWrap="wrap">
        <Button key="back" label="← 목록" onPress={() => a.act.setView(s => ({ ...s, tab: 'jobs', selectedRunId: null }))} />
        <Button
          key="archive"
          label={isArchived ? '보관 해제' : '보관'}
          onPress={() =>
            a.act.setView(s => ({
              ...s,
              archivedJobIds: isArchived ? s.archivedJobIds.filter(x => x !== job.jobId) : [...s.archivedJobIds, job.jobId],
            }))
          }
        />
      </Box>
      <Box gap={1}>
        <Text color={badgeColor(b.key)} bold>
          {b.mark} {b.key === 'answer' ? '답변 필요' : b.label}
        </Text>
        <Text bold>{job.title}</Text>
        <Text dimColor>{CONN_LABEL[v.connectivity]}</Text>
      </Box>

      <Text bold>환경·세션</Text>
      <Text>
        환경 {job.environmentId} · Home {job.home || '(없음)'}
      </Text>
      {job.homeError !== null && <Text color="error">Home 오류: {job.homeError}</Text>}
      <Box gap={1} flexWrap="wrap">
        <Button key="copy-home" label="Home 복사" onPress={() => a.act.copy(job.home, 'Home 경로')} />
        {snap !== undefined && (
          <Button key="copy-sid" label="세션 ID 복사" onPress={() => a.act.copy(snap.sessionId, '세션 ID')} />
        )}
      </Box>
      <Text dimColor>
        {snap === undefined
          ? '세션 연결 전입니다. 작업할 터미널에서 /adash-link 를 실행하세요.'
          : `세션 ${snap.sessionId} · 터미널 ${snap.cwd} · 직접 전환은 지원하지 않아 해당 터미널로 직접 이동해야 합니다.`}
      </Text>

      {v.pending.length > 0 && <Text bold>미해결 질문</Text>}
      {v.pending.map(q => QuestionBox(a, q, job.title, false))}

      <Text bold>Task · {remainingText(v.counts)}</Text>
      {v.counts.cancelled > 0 && <Text dimColor>취소 {v.counts.cancelled}개는 분모에서 제외했습니다.</Text>}
      {v.counts.valid === 0 && <Text dimColor>Task 미정의: 완료율을 계산하지 않습니다.</Text>}
      {open.map(t => (
        <Text key={`d-${t.taskId}`}>
          · [{t.sourceTaskId ?? t.taskId}] {t.title} <Text dimColor>({taskLabel(v, t)} · {assigneeName(v, t)})</Text>
        </Text>
      ))}
      {closed.length > 0 && (
        <Button
          key="fold"
          label={showDone ? '완료 접기' : `완료한 ${closed.length}개 펼치기`}
          onPress={() => a.act.toggleExpanded(`done:${run.runId}`)}
        />
      )}
      {showDone &&
        closed.map(t => (
          <Text key={`dc-${t.taskId}`} dimColor>
            {t.state === 'completed' ? '✓' : '-'} [{t.sourceTaskId ?? t.taskId}] {t.title}
            {t.evidenceRefs.length > 0 ? ` · 근거 ${t.evidenceRefs.join(', ')}` : ''}
          </Text>
        ))}

      <Text bold>Agent · {agentsText(v.agents)}</Text>
      <Text>
        Main <Text dimColor>{v.runState === 'running' ? '실행' : '쉼'}</Text>
      </Text>
      {agents.map(ag => (
        <Text key={`a-${ag.agentId}`}>
          {ag.state === 'running' ? '>' : '·'} {ag.role} <Text dimColor>{ag.state} · {clip(ag.description, 40)}</Text>
        </Text>
      ))}

      <Text bold>Token (관측 처리 Token, 비용 아님)</Text>
      {led === undefined || led.totals === null ? (
        <Text dimColor>미수집</Text>
      ) : (
        <Box flexDirection="column">
          <Text>
            {usageText(led)} · 입력 {formatTokens(led.totals.input)} · 출력 {formatTokens(led.totals.output)} · 캐시 읽기{' '}
            {formatTokens(led.totals.cacheRead)} · 캐시 쓰기 {formatTokens(led.totals.cacheWrite)}
          </Text>
          <Text>최근 15분 [{sparkline(led, now)}]</Text>
        </Box>
      )}
      <Text dimColor>예산 미설정. 가짜 사용률 막대는 만들지 않습니다.</Text>
      {snap?.contextPercent !== null && snap?.contextPercent !== undefined ? (
        <Progress label="컨텍스트" value={Math.min(1, snap.contextPercent / 100)} valueText={`${Math.round(snap.contextPercent)}%`} />
      ) : (
        <Text dimColor>컨텍스트 점유율 미수집</Text>
      )}

      <Text bold>원본 Prompt·Ref</Text>
      <Text dimColor>
        출처 {job.sourceRef.kind === 'canvas' ? `Canvas ${job.sourceRef.path} #${job.sourceRef.nodeId ?? ''}` : job.sourceRef.path}
      </Text>
      <Text>{clip(job.prompt.replace(/\s+/g, ' '), Math.max(40, a.columns * 3))}</Text>
      {job.refs.map(r => (
        <Text key={`ref-${r}`} dimColor>
          ref {r}
        </Text>
      ))}

      <Text bold>최근 이벤트</Text>
      {(snap?.events ?? []).slice(-8).map(ev => (
        <Text key={`ev-${ev.at}-${ev.text}`} dimColor>
          {formatWait(now - ev.at).replace('대기', '')} 전 · {ev.text}
        </Text>
      ))}
      {(snap?.events ?? []).length === 0 && <Text dimColor>없음</Text>}

      <Text bold>실행 이력 ({history.length})</Text>
      {history.map((r, i) => {
        const hv = viewOfRun(r, a.records, now)
        return (
          <Text key={`h-${r.runId}`} dimColor={r.runId !== run.runId}>
            {history.length - i}차 {r.runId} · {badgeOf(hv).label} · {remainingText(hv.counts)}
          </Text>
        )
      })}
    </Box>
  )
}

// ------------------------------------------------------------------ 진단

function DiagTab(a: PaneArgs): RenderChildren {
  const { Box, Text } = a.els
  const d = a.diag
  const color = (s: DiagRow['status']): string | undefined => (s === '지원' ? 'success' : s === '미지원' ? 'error' : 'warning')
  return (
    <Box flexDirection="column">
      <Text bold>진단</Text>
      <Text>
        Claude Code {d.version} · 화면 {d.surface} · 환경 {d.environmentId}
      </Text>
      <Text>이 세션 연결: {d.linked}</Text>
      <Text>
        저장 기록 {a.records.keyCount}개 · 읽지 못한 기록 {a.records.skipped}개 · 저장 실패 {d.writeFailures}회
      </Text>
      <Text bold>기능별 지원 상태</Text>
      {d.rows.map(r => (
        <Box key={`diag-${r.feature}`} flexDirection="column">
          <Text>
            <Text color={color(r.status)} bold>
              {pad(r.status, 7)}
            </Text>
            {r.feature}
          </Text>
          <Text dimColor>
            {'        '}
            {r.note}
          </Text>
        </Box>
      ))}
    </Box>
  )
}

// ------------------------------------------------------------------ 최상위

export function PaneBody(a: PaneArgs): RenderChildren {
  const { Box } = a.els
  const views = latestRuns(a.records, a.records.builtAt)
  const visibleForTotals = views.filter(r => !a.view.archivedJobIds.includes(r.job.jobId) || a.view.includeArchived)
  const totals = summarize(visibleForTotals)
  const inbox = a.records.questions.filter(q => q.status === 'pending').length
  const tab = a.view.tab
  const showFilters = tab === 'jobs' || tab === 'tasks'
  return (
    <Box flexDirection="column" gap={1}>
      {SummaryHeader(a, totals)}
      {Tabs(a, inbox)}
      {showFilters && Filters(a)}
      {tab === 'jobs' && JobsTab(a, views)}
      {tab === 'tasks' && TasksTab(a, views)}
      {tab === 'inbox' && InboxTab(a)}
      {tab === 'detail' && DetailTab(a)}
      {tab === 'diag' && DiagTab(a)}
    </Box>
  )
}

/** 프롬프트 위 한 줄 요약. */
export function SummaryBand(a: {
  els: Els
  records: Records
  view: ViewState
  pulse: number
  open: () => void
}): RenderChildren {
  const { Box, Button, Text } = a.els
  const views = latestRuns(a.records, a.records.builtAt).filter(
    r => !a.view.archivedJobIds.includes(r.job.jobId),
  )
  const t = summarize(views)
  const fresh = unacknowledged(a.records.questions, a.view.acknowledged).length > 0
  const isPulsing = fresh && a.pulse > 0 && a.view.motionEnabled && a.pulse % 2 === 1
  return (
    <Box gap={1}>
      <Text bold>Dashboard</Text>
      <Text>
        작업 {t.jobs} · 진행 {t.liveRuns} ·
      </Text>
      {t.questions > 0 ? (
        <Text color="warning" bold inverse={isPulsing}>
          ! 답변 필요 {t.questions}건/{t.answerRuns}작업
        </Text>
      ) : (
        <Text dimColor>답변 필요 없음</Text>
      )}
      <Text>
        · 잔여 Task {t.tasksValid === 0 ? '미정의' : `${t.tasksRemaining}/${t.tasksValid}`}
      </Text>
      <Button key="open" label="열기" onPress={a.open} />
    </Box>
  )
}

export { displayWidth, countTasks }
