export type ContentPackageFormat = '1:1' | '9:16'
export type ContentPackagePosition = 'centre' | 'north' | 'south' | 'east' | 'west'
export interface PackageMaterialChoice {
  itemId:string;materialIndex:number;name:string;formats:string[];paths:string[]
  selected:boolean;applied:boolean;canUndo:boolean;canRedo:boolean
}
export interface ContentPackageEditTarget {
  materialIndex: number
  format: ContentPackageFormat
  imageItemId: string
  captionItemId: string
}
export interface ContentPackageVariant {
  format: ContentPackageFormat
  fit: 'contain' | 'cover'
  position: ContentPackagePosition
  background: string
}
export interface PackageDraftRefinement { taskId:string; itemId:string; revision:number }
export interface ContentPackageEditPin {
  refinement?:PackageDraftRefinement & {proposal:Array<{caption:string;variant:ContentPackageVariant}>;previous?:Array<{itemId:string;snapshot:Record<string,unknown>}>}
  baseTaskId: string
  versionTaskId: string
  materialIndex: number
  format: ContentPackageFormat
  imageItemId: string
  captionItemId: string
  files: Record<string,string>
  canvas: Record<string,string>
  /** Exact variants admitted together; absent on saved single-variant revisions. */
  targets?: ContentPackageEditTarget[]
}
export interface ContentPackageQuote {
  version: 1
  formats: ContentPackageFormat[]
  items: Array<{itemId:string;captionId?:string}>
  imageCalls: 0
  edit?: ContentPackageEditPin
}
export interface ContentPackageReview {
  reviewId: string
  revision: number
  directory: string
  archivePath: string
  fit: 'contain' | 'cover'
  background: string
  formats: Array<{id:ContentPackageFormat;width:number;height:number}>
  items: Array<{itemId:string;name:string;sourceSrc:string;caption:string;paths:string[];variant?:ContentPackageVariant}>
  files: string[]
  edit?: Pick<ContentPackageEditPin,'baseTaskId'|'materialIndex'|'format'|'imageItemId'|'captionItemId'|'targets'> & {position:ContentPackagePosition}
}
