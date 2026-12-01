// 저장소 키 규칙과 읽기·쓰기. 설계안 12장.
// 여러 세션이 하나의 전체 목록 JSON을 get→수정→set 하지 않는다.
// 키를 나누고 쓰기 소유자를 하나로 둔다: 세션 snapshot·질문은 그 Worker만 쓴다.

import type { EngineInterface } from 'claude-code'

import type {
  JobDefinition,
  Question,
  Records,
  RunDefinition,
  SessionSnapshot,
  ViewerPrefs,
} from '../types'
import { supersedeQuestions } from './domain'

type Store = Pick<EngineInterface, 'store'>

export const PREFIX = 'ad:v1:'

export const K = {
  job: (jobId: string): string => `${PREFIX}job:${jobId}:definition`,
  run: (runId: string): string => `${PREFIX}run:${runId}:definition`,
  session: (runId: string, sessionId: string): string =>
    `${PREFIX}run:${runId}:session:${sessionId}`,
  question: (questionId: string): string => `${PREFIX}question:${questionId}`,
  viewer: (viewerId: string): string => `${PREFIX}viewer:${viewerId}:preferences`,
  link: (sessionId: string): string => `${PREFIX}link:${sessionId}`,
} as const

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

const isJob = (v: unknown): v is JobDefinition =>
  isObj(v) && v.schemaVersion === 1 && typeof v.jobId === 'string' && Array.isArray(v.tasks)

const isRun = (v: unknown): v is RunDefinition =>
  isObj(v) && v.schemaVersion === 1 && typeof v.runId === 'string' && isJob(v.definitionSnapshot)

const isSnap = (v: unknown): v is SessionSnapshot =>
  isObj(v) &&
  v.schemaVersion === 1 &&
  typeof v.runId === 'string' &&
  typeof v.sessionId === 'string' &&
  Array.isArray(v.tasks) &&
  isObj(v.usage)

const isQuestion = (v: unknown): v is Question =>
  isObj(v) && typeof v.questionId === 'string' && typeof v.runId === 'string'

/** 저장소 전체를 키별로 읽어 모은다. 모양이 틀린 레코드는 세어 두고 건너뛴다. */
export async function loadRecords($: Store, now: number): Promise<Records> {
  const keys = (await $.store.keys()).filter(k => k.startsWith(PREFIX))
  const rec: Records = {
    jobs: [],
    runs: [],
    sessions: [],
    questions: [],
    builtAt: now,
    skipped: 0,
    keyCount: keys.length,
  }
  for (const key of keys) {
    const rest = key.slice(PREFIX.length)
    let value: unknown
    try {
      value = await $.store.get(key)
    } catch {
      rec.skipped += 1
      continue
    }
    if (value === undefined) continue
    if (rest.startsWith('job:') && rest.endsWith(':definition')) {
      if (isJob(value)) rec.jobs.push(value)
      else rec.skipped += 1
    } else if (rest.startsWith('run:') && rest.endsWith(':definition')) {
      if (isRun(value)) rec.runs.push(value)
      else rec.skipped += 1
    } else if (rest.startsWith('run:') && rest.includes(':session:')) {
      if (isSnap(value)) rec.sessions.push(value)
      else rec.skipped += 1
    } else if (rest.startsWith('question:')) {
      if (isQuestion(value)) rec.questions.push(value)
      else rec.skipped += 1
    }
    // viewer·link 키는 집계 대상이 아니다.
  }
  // 다른 세션이 이어받은 작업의 옛 질문은 답변 필요로 세지 않는다. (읽을 때만 바꾼다)
  return supersedeQuestions(rec)
}

export async function readJob($: Store, jobId: string): Promise<JobDefinition | undefined> {
  const v = await $.store.get(K.job(jobId))
  return isJob(v) ? v : undefined
}

export async function readRun($: Store, runId: string): Promise<RunDefinition | undefined> {
  const v = await $.store.get(K.run(runId))
  return isRun(v) ? v : undefined
}

export async function readSession(
  $: Store,
  runId: string,
  sessionId: string,
): Promise<SessionSnapshot | undefined> {
  const v = await $.store.get(K.session(runId, sessionId))
  return isSnap(v) ? v : undefined
}

export async function readPrefs(
  $: Store,
  viewerId: string,
): Promise<Partial<ViewerPrefs> | undefined> {
  const v = await $.store.get(K.viewer(viewerId))
  return isObj(v) ? (v as Partial<ViewerPrefs>) : undefined
}

/**
 * 같은 모듈 안의 저장을 순서대로 하나씩 실행하는 큐.
 * heartbeat 저장이 방금 한 Task 변경 저장을 덮어쓰지 않게 한다.
 */
export function makeWriteQueue(): {
  run: (job: () => Promise<void>) => Promise<void>
  failures: () => number
} {
  let tail: Promise<void> = Promise.resolve()
  let failures = 0
  return {
    run: job => {
      tail = tail
        .then(job)
        .catch(() => {
          failures += 1
        })
      return tail
    },
    failures: () => failures,
  }
}
