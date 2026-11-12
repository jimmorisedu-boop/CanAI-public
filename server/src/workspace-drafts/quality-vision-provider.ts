import sharp from 'sharp'
import type {CatalogModel} from '../../../packages/model-catalog/catalog.js'
import {resolveCatalogPreset} from '../../../packages/model-catalog/catalog.js'
import {uploadToFal,generateVisionForPackageQuality,resumeVisionForPackageQuality} from '../fal.js'
export interface QualityProviderResult {text:string;usage:{inputTokens:number;outputTokens:number;costMicros:number}}
export interface QualityVisionProvider {
  prepare(images:Buffer[]):Promise<string[]>
  submit(model:CatalogModel,prompt:string,images:string[],onEnqueued:(id:string,endpoint:string)=>Promise<void>):Promise<QualityProviderResult>
  resume(model:CatalogModel,id:string):Promise<QualityProviderResult>
}
const normalize=(result:Awaited<ReturnType<typeof generateVisionForPackageQuality>>):QualityProviderResult=>({text:result.text,usage:{inputTokens:result.usage.inputTokens,outputTokens:result.usage.outputTokens,costMicros:Math.ceil(result.usage.costUsd*1_000_000)}})
export const packageQualityProvider:QualityVisionProvider={
  async prepare(images){const urls=[];for(const bytes of images){const thumb=await sharp(bytes,{limitInputPixels:60_000_000}).rotate().resize(768,768,{fit:'inside',withoutEnlargement:true}).flatten({background:'#ffffff'}).jpeg({quality:90}).toBuffer();urls.push(await uploadToFal(thumb,'image/jpeg'))}return urls},
  async submit(model,prompt,images,onEnqueued){return normalize(await generateVisionForPackageQuality(resolveCatalogPreset(model),prompt,images,onEnqueued))},
  async resume(model,id){return normalize(await resumeVisionForPackageQuality(resolveCatalogPreset(model),id))},
}
