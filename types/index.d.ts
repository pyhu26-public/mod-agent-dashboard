// Agent Dashboard: 데이터 모델과 $.state 계약. 설계안 12장의 레코드를 따른다.

export type RunState =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type Connectivity = 'connected' | 'stale' | 'disconnected' | 'unknown'

export type TaskState =
  | 'pending'
  | 'in_progress'
  | 'blocked'
  | 'completed'
  | 'cancelled'

export type TaskItem = {
  taskId: string
  /** 원본에 적힌 명시적 ID. 없으면 null이고 taskId는 가져올 때 붙인 내부 ID. */
  sourceTaskId: string | null
  title: string
  state: TaskState
  assigneeAgentId: string | null
  approvalRequired: boolean
  evidenceRefs: string[]
}

export type SourceRef = {
  kind: 'markdown' | 'canvas'
  path: string
  nodeId?: string
}

export type JobDefinition = {
  schemaVersion: 1
  jobId: string
  title: string
  sourceRef: SourceRef
  sourceRevision: string
  home: string
  /** Home 검증 실패 이유. 통과하면 null. */
  homeError: string | null
  environmentId: string
  prompt: string
  refs: string[]
  tasks: TaskItem[]
  warnings: string[]
  importedAt: number
  /** /adash-title로 바꾸기 전 제목들(오래된 것부터). 되돌리려면 이전 제목으로 다시 바꾼다. */
  titleHistory?: { title: string; changedAt: number }[]
}

export type RunDefinition = {
  schemaVersion: 1
  runId: string
  jobId: string
  /** 가져온 시점의 원본 스냅샷. 이후 원본이 바뀌어도 실행에는 반영하지 않는다. */
  definitionSnapshot: JobDefinition
  createdAt: number
  ownerSessionId: string
  terminalRef: { cwd: string; surface: string | null }
}

export type AgentState =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'killed'

export type AgentRecord = {
  agentId: string
  parentAgentId: string | null
  role: string
  description: string
  state: AgentState
  startedAt: number
  finishedAt: number | null
}

export type UsageTotals = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type UsageLedger = {
  /** 한 번도 관측하지 못했으면 null. 실제 0과 구분한다. */
  totals: UsageTotals | null
  byAgent: Record<string, UsageTotals>
  /** 분 단위(epoch minute) 관측량. */
  minutes: Record<string, number>
  /** 중복 제거용 요청 식별자. 최근 것만 남긴다. */
  seen: string[]
  observedSteps: number
  /** 응답은 왔지만 사용량이 없던 요청 수. 있으면 합계는 일부 미수집. */
  missingSteps: number
  firstObservedAt: number | null
}

export type SessionSnapshot = {
  schemaVersion: 1
  runId: string
  sessionId: string
  collectorEpoch: number
  sequence: number
  runState: RunState
  connectivity: Connectivity
  tasks: TaskItem[]
  agents: AgentRecord[]
  /** 하위 Agent 목록을 한 번이라도 읽었는지. false면 "하위 미수집". */
  agentsCollected: boolean
  usage: UsageLedger
  /** 컨텍스트 점유율(0~100). 모르면 null. 누적 Token과 별개다. */
  contextPercent: number | null
  updatedAt: number
  heartbeatAt: number | null
  cwd: string
  events: { at: number; text: string }[]
}

export type QuestionKind = 'ask' | 'permission' | 'notification'
export type QuestionStatus = 'pending' | 'resolved' | 'dismissed'

export type Question = {
  questionId: string
  revision: number
  runId: string
  sessionId: string
  kind: QuestionKind
  text: string
  options: string[]
  sourceCallId: string
  status: QuestionStatus
  createdAt: number
  resolvedAt: number | null
}

/** 디스크(저장소)에서 읽어 모은 원본 레코드. 그리는 쪽은 이것만 읽는다. */
export type Records = {
  jobs: JobDefinition[]
  runs: RunDefinition[]
  sessions: SessionSnapshot[]
  questions: Question[]
  builtAt: number
  /** 읽다가 실패하거나 모양이 틀려 건너뛴 레코드 수. */
  skipped: number
  keyCount: number
}

export type TabId = 'jobs' | 'tasks' | 'inbox' | 'detail' | 'diag'

export type ViewerPrefs = {
  statusFilter: string
  search: string
  includeDone: boolean
  includeArchived: boolean
  groupByJob: boolean
  expandAll: boolean
  expandedIds: string[]
  archivedJobIds: string[]
  /** questionId -> 확인한 revision. 확인은 움직임만 끈다. 해결과 다르다. */
  acknowledged: Record<string, number>
  motionEnabled: boolean
}

export type ViewState = ViewerPrefs & {
  /** 이 세션에서 /adash를 연 적이 있는가. 상단 요약 줄을 보일지 정한다. */
  isViewer: boolean
  tab: TabId
  selectedRunId: string | null
  page: number
  /** 이 세션에서 관측 대상이 된 연결 정보를 상태 줄에 쓴다. */
  loadedPrefs: boolean
}

export type OwnStatus = {
  runId: string
  jobId: string
  title: string
} | null

declare module 'claude-code' {
  interface PluginState {
    dashboard: {
      records: Shaped<Records>
      view: Shaped<ViewState>
      /** 새 질문 강조의 현재 단계. 0이면 움직임 없음, 1~4가 진행 중. */
      pulse: number
    }
  }
}
