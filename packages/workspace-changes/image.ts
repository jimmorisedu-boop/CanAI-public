export interface WorkspaceImageEditQuote {
  version: 1
  itemId: string
  modelId: string
  modelName: string
  catalogRevision: number
  params: Record<string, unknown>
  estimateMicros: number
}

export interface WorkspaceImageReview {
  reviewId: string
  revision: number
  modelName: string
  path: string
  prompt: string
  estimateMicros: number
  sourceSrc: string
}

export interface WorkspaceImageSeriesQuote {
  materialRevision?: WorkspaceImageRevision
  version: 1
  items: WorkspaceImageEditQuote[]
  estimateMicros: number
}
export interface WorkspaceImageSeriesReview {
  materialRevision?: boolean
  reviewId: string
  revision: number
  estimateMicros: number
  items: Array<{ itemId: string; modelName: string; path: string; prompt: string; estimateMicros: number; sourceSrc: string; caption?:{itemId:string;path:string;text:string} }>
}

export interface WorkspaceImageRevision {
  sourceTaskId: string
  itemId: string
  path: string
  caption?: { itemId: string; path: string }
}
