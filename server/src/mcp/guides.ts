import fs from 'node:fs/promises'
import path from 'node:path'
import { serverRootDir } from '../config.js'

export const GUIDE_TOPICS = [
  'core',
  'briefs-media',
  'storyboard-seedance',
  'layout-visual-qc',
  'ffmpeg-macros',
  'motion-external-engines',
  'sequence-export',
  'full',
] as const

export type GuideTopic = (typeof GUIDE_TOPICS)[number]

const TOPIC_SECTION_MAP: Record<Exclude<GuideTopic, 'full'>, readonly number[]> = {
  core: [1, 2],
  'briefs-media': [3],
  'storyboard-seedance': [4, 7],
  'layout-visual-qc': [2, 5],
  'ffmpeg-macros': [6],
  'motion-external-engines': [8],
  'sequence-export': [9],
}

export function mcpSkillFilePath(): string {
  return path.resolve(serverRootDir, '..', 'packages', 'mcp-skill', 'SKILL.md')
}

export function isGuideTopic(value: unknown): value is GuideTopic {
  return typeof value === 'string' && (GUIDE_TOPICS as readonly string[]).includes(value)
}

function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n?/gu, '\n')
  if (!normalized.startsWith('---\n')) return normalized.trim()
  const endIdx = normalized.indexOf('\n---\n', 4)
  if (endIdx < 0) return normalized.trim()
  return normalized.slice(endIdx + 5).trim()
}

function splitSkillSections(body: string): {
  header: string
  sections: Map<number, string>
} {
  const lines = body.split('\n')
  const headerLines: string[] = []
  const sections = new Map<number, string[]>()
  let activeNum: number | null = null

  for (const line of lines) {
    const match = /^## (\d+)\.\s+/u.exec(line)
    if (match) {
      activeNum = Number(match[1])
      sections.set(activeNum, [line])
      continue
    }
    if (activeNum === null) {
      headerLines.push(line)
    } else {
      sections.get(activeNum)!.push(line)
    }
  }

  return {
    header: headerLines.join('\n').trim(),
    sections: new Map(
      [...sections.entries()].map(([num, secLines]) => [num, secLines.join('\n').trim()]),
    ),
  }
}

export async function readGuideTopic(topic: GuideTopic): Promise<{
  topic: GuideTopic
  uri: string
  markdown: string
}> {
  const raw = await fs.readFile(mcpSkillFilePath(), 'utf8')
  if (topic === 'full') {
    return { topic, uri: 'canai://guide', markdown: raw }
  }

  const body = stripFrontmatter(raw)
  const { header, sections } = splitSkillSections(body)
  const targetNums = TOPIC_SECTION_MAP[topic]
  const picked = targetNums
    .map((num) => sections.get(num))
    .filter((sec): sec is string => Boolean(sec))

  if (picked.length === 0) {
    return { topic, uri: `canai://guide/${topic}`, markdown: raw }
  }

  const parts = topic === 'core' && header ? [header, ...picked] : picked
  return {
    topic,
    uri: `canai://guide/${topic}`,
    markdown: parts.join('\n\n'),
  }
}
