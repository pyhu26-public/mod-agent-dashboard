// Agent Task Template(Markdown·Canvas) 읽기. 설계안 8장.
// 지정한 노드·파일만 읽는다. Prompt의 코드 블록 안 체크박스는 Task로 세지 않는다.

import type { JobDefinition, SourceRef, TaskItem, TaskState } from '../types'
import { fnv } from './domain'

export type ParsedTemplate = {
  title: string
  home: string
  prompt: string
  refs: string[]
  tasks: TaskItem[]
  warnings: string[]
}

const SECTION = /^##\s+(.+?)\s*$/
const FENCE = /^\s*(```|~~~)/
const TASK_LINE = /^\s*[-*]\s+\[([ xX\-/])\]\s+(?:\[([A-Za-z0-9_.-]+)\]\s+)?(.+?)\s*$/

function sectionKey(name: string): 'title' | 'home' | 'prompt' | 'ref' | 'task' | null {
  const n = name.trim().toLowerCase()
  if (n === 'title') return 'title'
  if (n === 'home path' || n === 'home') return 'home'
  if (n === 'prompt') return 'prompt'
  if (n === 'ref' || n === 'refs') return 'ref'
  if (n === 'task' || n === 'tasks') return 'task'
  return null
}

function stateOfMark(mark: string): TaskState {
  if (mark === 'x' || mark === 'X') return 'completed'
  if (mark === '-') return 'cancelled'
  if (mark === '/') return 'in_progress'
  return 'pending'
}

const unwrap = (s: string): string => s.trim().replace(/^[`"']+|[`"']+$/g, '')

export function parseTemplate(markdown: string): ParsedTemplate {
  const sections: Record<string, string[]> = {
    title: [],
    home: [],
    prompt: [],
    ref: [],
    task: [],
  }
  let current: keyof typeof sections | null = null
  let inFence = false
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (FENCE.test(line)) {
      inFence = !inFence
      if (current !== null) (sections[current] as string[]).push(line)
      continue
    }
    const m = !inFence ? SECTION.exec(line) : null
    if (m !== null) {
      current = sectionKey(m[1] as string)
      continue
    }
    if (current !== null) (sections[current] as string[]).push(line)
  }

  const warnings: string[] = []
  const tasks: TaskItem[] = []
  const used = new Set<string>()
  let auto = 0
  let fence = false
  for (const line of sections.task as string[]) {
    if (FENCE.test(line)) {
      fence = !fence
      continue
    }
    if (fence) continue
    const m = TASK_LINE.exec(line)
    if (m === null) continue
    const explicit = m[2] ?? null
    let taskId: string
    if (explicit !== null && !used.has(explicit)) {
      taskId = explicit
    } else {
      if (explicit !== null) warnings.push(`중복된 Task ID ${explicit}: 내부 ID를 새로 붙였습니다.`)
      do {
        auto += 1
        taskId = `auto-${String(auto).padStart(2, '0')}`
      } while (used.has(taskId))
    }
    used.add(taskId)
    tasks.push({
      taskId,
      sourceTaskId: explicit !== null && taskId === explicit ? explicit : null,
      title: m[3] as string,
      state: stateOfMark(m[1] as string),
      assigneeAgentId: null,
      approvalRequired: false,
      evidenceRefs: [],
    })
  }

  const firstLine = (lines: string[]): string =>
    unwrap(lines.map(l => l.trim()).find(l => l !== '') ?? '')
  const refs: string[] = []
  for (const l of sections.ref as string[]) {
    const m = /^\s*[-*]\s+(.+?)\s*$/.exec(l)
    if (m !== null) refs.push(unwrap(m[1] as string))
  }
  const promptLines = [...(sections.prompt as string[])]
  while (promptLines.length > 0 && (promptLines[0] as string).trim() === '') promptLines.shift()
  while (promptLines.length > 0 && (promptLines[promptLines.length - 1] as string).trim() === '') promptLines.pop()

  return {
    title: firstLine(sections.title as string[]),
    home: firstLine(sections.home as string[]),
    prompt: promptLines.join('\n'),
    refs,
    tasks,
    warnings,
  }
}

export type CanvasNode = { id: string; type?: string; text?: string; file?: string }

/** Canvas JSON에서 지정한 노드 하나만 꺼낸다. 파일 노드는 file 경로만 알려준다. */
export function pickCanvasNode(
  json: string,
  nodeId: string,
): { kind: 'text'; text: string } | { kind: 'file'; file: string } | { kind: 'error'; message: string } {
  let data: unknown
  try {
    data = JSON.parse(json)
  } catch {
    return { kind: 'error', message: 'Canvas 파일이 올바른 JSON이 아닙니다.' }
  }
  const nodes = (data as { nodes?: unknown }).nodes
  if (!Array.isArray(nodes)) return { kind: 'error', message: 'Canvas에 nodes 목록이 없습니다.' }
  const node = (nodes as CanvasNode[]).find(n => n !== null && typeof n === 'object' && n.id === nodeId)
  if (node === undefined) return { kind: 'error', message: `노드 ${nodeId}를 찾지 못했습니다.` }
  if (typeof node.text === 'string') return { kind: 'text', text: node.text }
  if (typeof node.file === 'string') return { kind: 'file', file: node.file }
  return { kind: 'error', message: `노드 ${nodeId}에 읽을 text나 file이 없습니다.` }
}

/**
 * Home 검증. 절대경로가 불명확하면 오류다. Windows·WSL 경로를 추측해서 바꾸지 않는다.
 * 환경별로 맞는 형태만 통과시킨다. (설계안 8.1-7, 15장)
 */
export function validateHome(home: string, environmentId: string): string | null {
  if (home === '') return 'Home path가 비어 있습니다.'
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(home)
  const isPosix = home.startsWith('/')
  if (!isWinDrive && !isPosix) {
    return `절대경로가 아닙니다: ${home}`
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(home)) return '경로에 ..을 쓸 수 없습니다.'
  if (environmentId === 'windows' && !isWinDrive) {
    return 'Windows 환경에서는 드라이브 경로(C:\\...)만 사용할 수 있습니다.'
  }
  if (environmentId !== 'windows' && isWinDrive) {
    return `${environmentId} 환경에서 Windows 경로는 명시적 매핑 없이 쓸 수 없습니다. /mnt/c/... 처럼 직접 적어 주세요.`
  }
  return null
}

export function jobIdOf(ref: SourceRef): string {
  return `j-${fnv(`${ref.path}#${ref.nodeId ?? ''}`)}`
}

export type BuildArgs = {
  parsed: ParsedTemplate
  titleOverride: string | null
  ref: SourceRef
  revisionText: string
  environmentId: string
  now: number
}

export function buildJob(a: BuildArgs): JobDefinition {
  const title = (a.titleOverride ?? a.parsed.title).trim()
  return {
    schemaVersion: 1,
    jobId: jobIdOf(a.ref),
    title,
    sourceRef: a.ref,
    sourceRevision: fnv(a.revisionText),
    home: a.parsed.home,
    homeError: validateHome(a.parsed.home, a.environmentId),
    environmentId: a.environmentId,
    prompt: a.parsed.prompt,
    refs: a.parsed.refs,
    tasks: a.parsed.tasks,
    warnings: a.parsed.warnings,
    importedAt: a.now,
  }
}

export type TaskDiff = {
  added: TaskItem[]
  removed: TaskItem[]
  retitled: { taskId: string; from: string; to: string }[]
  restated: { taskId: string; from: TaskState; to: TaskState }[]
}

export const hasDiff = (d: TaskDiff): boolean =>
  d.added.length + d.removed.length + d.retitled.length + d.restated.length > 0

/** 원본과 가져온 정의의 차이. ID 기준으로 비교하므로 순서 이동은 변경으로 세지 않는다. */
export function diffTasks(
  oldTasks: readonly TaskItem[],
  newTasks: readonly TaskItem[],
): TaskDiff {
  const oldById = new Map(oldTasks.map(t => [t.taskId, t]))
  const newById = new Map(newTasks.map(t => [t.taskId, t]))
  const diff: TaskDiff = { added: [], removed: [], retitled: [], restated: [] }
  for (const t of newTasks) {
    const o = oldById.get(t.taskId)
    if (o === undefined) diff.added.push(t)
    else {
      if (o.title !== t.title) diff.retitled.push({ taskId: t.taskId, from: o.title, to: t.title })
      if (o.state !== t.state) diff.restated.push({ taskId: t.taskId, from: o.state, to: t.state })
    }
  }
  for (const t of oldTasks) if (!newById.has(t.taskId)) diff.removed.push(t)
  return diff
}

/** 승인한 변경 반영. 이미 완료한 체크는 보존한다. */
export function applyDiff(
  oldTasks: readonly TaskItem[],
  newTasks: readonly TaskItem[],
): TaskItem[] {
  const oldById = new Map(oldTasks.map(t => [t.taskId, t]))
  return newTasks.map(t => {
    const o = oldById.get(t.taskId)
    if (o !== undefined && o.state === 'completed' && t.state !== 'cancelled') {
      return { ...t, state: 'completed' as const, evidenceRefs: o.evidenceRefs }
    }
    return o === undefined ? t : { ...t, evidenceRefs: o.evidenceRefs }
  })
}

type Flags = Record<string, string | true>

/** 따옴표를 묶어 읽는 간단한 인자 분리. `--title "통합 테스트"` */
export function parseArgs(text: string | undefined): { pos: string[]; flags: Flags } {
  const input = text ?? ''
  const tokens: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(input)) !== null) tokens.push(m[1] ?? m[2] ?? (m[3] as string))
  const pos: string[] = []
  const flags: Flags = {}
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i] as string
    if (t.startsWith('--')) {
      const name = t.slice(2)
      const next = tokens[i + 1]
      if (name === 'title' && next !== undefined) {
        flags[name] = next
        i += 1
      } else flags[name] = true
    } else pos.push(t)
  }
  return { pos, flags }
}
