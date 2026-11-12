export interface PackageQualityIssue {severity:'error'|'warning';observation:string;feedback:string}
export interface PackageVisualResult {status:'pass'|'issues';summary:string;issues:PackageQualityIssue[]}
export interface PackageLocalQuality {fingerprint:string;at:number;passed:boolean;checks:Array<{name:string;passed:boolean;message?:string}>}
export interface PackageQualityView {
  canCheck:boolean
  requirements:string
  local?:PackageLocalQuality&{current:boolean}
  reports:Array<{itemId:string;name:string;format:string;key:string;result?:PackageVisualResult;error?:string;status:string;providerRequestId?:string}>
  pendingRequestId?:string
  pendingError?:string
  requests:number
  visualModelCalls:number
  history:Array<{requestId:string;at:number;status:string;modelName:string;checks:number;submitted:number;reused:number;error?:string}>
}
export interface PackageQualityQuote {quoteId:string;modelId:string;modelName:string;estimatedCostUsd:number;newCalls:number;reused:number;images:number;requirements:string}
