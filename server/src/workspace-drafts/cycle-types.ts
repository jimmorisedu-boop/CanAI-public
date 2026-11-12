import type {CatalogModel} from '../../../packages/model-catalog/catalog.js'
import type {PackageCycleQuote,PackageCycleView} from '../../../packages/workspace-drafts/cycle.js'
import type {QualityMaterial} from './quality-types.js'
import type {WorkspaceCanvasChange} from '../../../packages/workspace-changes/canvas.js'
export interface PackageCyclePin extends PackageCycleQuote {version:1;model:CatalogModel;modelHash:string}
export interface CycleRepairPlan {caption:string;variants:Array<{format:string;fit:'contain'|'cover';position:'centre'|'north'|'south'|'east'|'west';background:string}>}
export interface CycleRepair {id:string;fingerprint:string;itemId:string;materials:QualityMaterial[];feedback:string;instructions?:Array<{path:string;text:string;checksum:string}>;status:'queued'|'submitting'|'submitted'|'answered'|'rendered'|'done'|'uncertain';providerRequestId?:string;raw?:string;plan?:CycleRepairPlan;render?:{before:Record<string,string>;after:Record<string,string>;rows:WorkspaceCanvasChange[];done:string[]};error?:string}
export interface PackageCycleState extends PackageCycleView {version:1;pin:PackageCyclePin;lastFingerprint?:string;reservations:Record<string,number>;qualityRequests:string[];repairOperations:CycleRepair[];controls:Record<string,'pause'|'resume'|'stop'>}
export const cycleRunning=(task:{packageCycle?:PackageCycleState})=>Boolean(task.packageCycle&&!['ready','stopped'].includes(task.packageCycle.status))
