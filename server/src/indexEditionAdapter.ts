import type http from 'node:http'
import type express from 'express'

export interface EditionHttpBridge {
  close(): Promise<void>
}

export async function startEditionPreMedia(): Promise<void> {}

export async function startEditionPostOnboarding(): Promise<void> {}

export async function startEditionPostWorkspace(): Promise<void> {}

export async function startEditionPostRestoreJobs(): Promise<void> {}

export function isAllowedEditionOrigin(_req: express.Request, _origin: string): boolean {
  return false
}

export function handleEditionRequestGate(_req: express.Request, _res: express.Response): boolean {
  return false
}

export function attachEditionHttp(_server: http.Server, _hasDist: boolean): EditionHttpBridge {
  return { close: async () => {} }
}

export function stopEditionEarly(): void {}

export async function shutdownEditionServices(_httpBridge: EditionHttpBridge): Promise<void> {}

export function startEditionAfterPublish(): void {}
