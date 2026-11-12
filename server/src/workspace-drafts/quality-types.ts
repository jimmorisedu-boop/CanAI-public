import type {CatalogModel} from '../../../packages/model-catalog/catalog.js'
import type {PackageLocalQuality,PackageVisualResult} from '../../../packages/workspace-drafts/quality.js'
export interface QualityMaterial {itemId:string;imageItemId:string;name:string;format:string;path:string;sourceChecksum:string;sourceSrc:string;checksum:string;caption:string;variant:Record<string,unknown>}
export interface QualityOperation extends QualityMaterial {key:string;status:'queued'|'submitting'|'submitted'|'succeeded'|'error'|'uncertain';providerRequestId?:string;endpoint?:string;result?:PackageVisualResult;rawResult?:string;error?:string;usage?:{inputTokens:number;outputTokens:number;costMicros:number}}
export interface QualityRequest {quoteId:string;fingerprint:string;requirements:string;model:CatalogModel;modelHash:string;estimateMicros:number;at:number;status:'queued'|'running'|'done'|'error'|'uncertain'|'outdated';items:QualityOperation[];reused:number;error?:string}
export interface PackageQualityRecord {local?:PackageLocalQuality;requirements?:string;requests:Record<string,QualityRequest>;reports:Record<string,QualityOperation>}
export const qualityRequestPending=(r:QualityRequest)=>r.status==='queued'||r.status==='running'||r.items.some(i=>['submitting','submitted','uncertain'].includes(i.status)||r.status!=='outdated'&&i.status==='queued')
