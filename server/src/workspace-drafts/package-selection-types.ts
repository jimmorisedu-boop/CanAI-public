import type { WorkspaceCanvasChange } from '../../../packages/workspace-changes/canvas.js'

export interface PackageMaterialGroup {
  itemId:string
  materialIndex:number
  name:string
  formats:string[]
  paths:string[]
}
export interface PackageSelectionRequest {
  kind:'select'|'version'|'apply'|'undo'|'redo'
  versionId?:string
  proposal?:Pick<PackageSelectionState,'preparedFiles'|'rows'|'versions'|'chosen'>
  itemId?:string
  include?:boolean
  desired:number[]
  phase:'prepared'|'files'|'canvas'|'done'
  at:number
  error?:string
  beforeFiles:Record<string,string>
  afterFiles:Record<string,string>
  beforeActive:number[]
  files:Array<{path:string;before:string;after:string;operationId:string;done?:boolean;changeId?:string}>
}
export interface PackageMaterialVersion {id:string;number:number;taskId:string;files:Record<string,string>;rows:WorkspaceCanvasChange[]}
export interface PackageSelectionState {
  versions?:Record<string,PackageMaterialVersion[]>
  chosen?:Record<string,string>
  version:1
  revision:number
  selected:number[]
  active:number[]
  groups:PackageMaterialGroup[]
  baseFiles:Record<string,string>
  preparedFiles:Record<string,string>
  scratchFiles:Record<string,string>
  rows:WorkspaceCanvasChange[]
  pending?:string
  requests:Record<string,PackageSelectionRequest>
}
