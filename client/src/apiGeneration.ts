import type {
  CatalogDefaults,
  CatalogModel,
  GenerationQuoteResponse,
  GenRef,
  Job,
  JobKind,
  JobResult,
} from './types'
import {
  JOB_FAILED,
  JOB_LOST,
  JOB_NO_CONNECTION,
  JOB_TIMED_OUT,
  MAX_CONSECUTIVE_ERRORS,
  POLL_MS,
  jobDeadlineMs,
} from './spaces/canvas/jobPolling'
import type {
  CanvasActionPreparationInput,
  CanvasActionPreparationStart,
  CanvasActionPreparationStatus,
} from './apiTypes'
import { ApiError, post, request, sleep, waitJobs } from './apiTransport'
import { editionGenerate, editionResolveScenarioReferenceRefs } from './apiEditionAdapter'

export const generationApi = {
  /**
   * Сообщает серверу, что результаты пошли в дело.
   *
   * ⚠️ Вызывается ПОСЛЕ действия и своей ошибкой ничего не ломает: файлы уже
   * у человека, и красная плашка из-за метрики была бы хуже недосчитанной
   * метрики.
   */
  reportGenerationOutcome: (jobIds: string[], kind: 'exported' | 'published' | 'archived' | 'discarded') => {
    void jobIds
    void kind
    return Promise.resolve({ marked: 0 })
  },

  models: () => request<{ models: CatalogModel[]; defaults?: CatalogDefaults; defaultIssues?: string[] }>('/api/models'),

  /**
   * Resolve Host-owned scenario image refs into usable local generation refs.
   * The caller sends only the opaque refs returned in a completed assistant
   * scenario; the Host re-checks task, folder binding, approval and order
   * before returning any media source.
   */
  resolveScenarioReferenceRefs: editionResolveScenarioReferenceRefs,

  // target — доска, на которую встанет результат. Она нужна не открытому
  // клиенту (он и так опрашивает задачу), а серверу: если приложение закрыли
  // до конца генерации, результат поставит он сам.
  generate: editionGenerate,

  quoteGeneration: (
    kind: JobKind,
    prompt: string,
    refs: GenRef[],
    model: string,
    params: Record<string, unknown> | undefined,
    target: import('./spaces/canvas/generationLaunches').GenerationCanvasTarget,
    idempotencyKey: string,
  ) => post<GenerationQuoteResponse>('/api/generation-quotes', {
    kind, prompt, refs, model, params, target, idempotencyKey,
  }),

  prepareCanvasAction: (input: CanvasActionPreparationInput) =>
    post<CanvasActionPreparationStart>('/api/canvas/actions/prepare', input, 10 * 60_000),

  getCanvasAction: (id: string) =>
    request<CanvasActionPreparationStatus>(`/api/canvas/actions/prepare/${encodeURIComponent(id)}`),

  cancelCanvasAction: (id: string) =>
    post<{ ok: boolean; status?: string }>(
      `/api/canvas/actions/prepare/${encodeURIComponent(id)}/cancel`,
      {},
    ),

  job: (id: string) => request<Job>(`/api/jobs/${id}`),

  waitJobs,

  cancelJob: (id: string) => post<{ ok: boolean }>(`/api/jobs/${id}/cancel`, {}),

  // запустить генерацию и дождаться результата (для движка нод и макросов)
  async generateAndWait(
    kind: JobKind,
    prompt: string,
    refs: GenRef[],
    model?: string,
    params?: Record<string, unknown>,
    onProgress?: (text: string) => void,
    isCancelled?: () => boolean,
    pollMs = POLL_MS,
    onJobId?: (id: string) => void,
  ): Promise<JobResult> {
    const { jobId } = await this.generate(kind, prompt, refs, model, params)
    onJobId?.(jobId)
    const deadline = Date.now() + jobDeadlineMs(kind)
    let consecutiveErrors = 0
    while (Date.now() < deadline) {
      await sleep(pollMs)
      if (isCancelled?.()) {
        // снимаем задачу и на сервере — деньги за неначатую генерацию не спишутся
        void this.cancelJob(jobId).catch(() => {})
        throw new Error('cancelled')
      }
      try {
        const job = await this.job(jobId)
        consecutiveErrors = 0
        if (job.progressText) onProgress?.(job.progressText)
        if (job.status === 'done' && job.result) return job.result
        if (job.status === 'error') throw new Error(job.error ?? JOB_FAILED)
        if ((job.status as string) === 'cancelled') throw new Error('cancelled')
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) throw new Error(JOB_LOST)
        if (!(err instanceof ApiError)) throw err
        consecutiveErrors++
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          void this.cancelJob(jobId).catch(() => {})
          throw new Error(JOB_NO_CONNECTION)
        }
      }
    }
    void this.cancelJob(jobId).catch(() => {})
    throw new Error(JOB_TIMED_OUT)
  },
}
