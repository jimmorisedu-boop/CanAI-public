import type { ContentPackageFormat } from '../../../packages/workspace-changes/contentPackage.js'

const ordinal=/(?<!\p{L})(?:перв(?:ый|ая|ое|ую|ого|ой|ому|ом|ые|ых|ым|ыми)|втор(?:ой|ая|ое|ую|ого|ому|ом|ые|ых|ым|ыми)|трет(?:ий|ья|ье|ью|ьего|ьей|ьему|ьем|ьи|ьих|ьим|ьими|им)|четв[её]рт(?:ый|ая|ое|ую|ого|ой|ому|ом|ые|ых|ым|ыми)|пят(?:ый|ая|ое|ую|ого|ой|ому|ом|ые|ых|ым|ыми)|шест(?:ой|ая|ое|ую|ого|ому|ом|ые|ых|ым|ыми)|first|second|third|fourth|fifth|sixth)(?!\p{L})/giu
const words=[/^(?:перв|first)/iu,/^(?:втор|second)/iu,/^(?:трет|third)/iu,/^(?:четв|fourth)/iu,/^(?:пят|fifth)/iu,/^(?:шест|sixth)/iu]
const protectedClause=/(?:не\s+(?:меня|измен|трог|прав)|не\s+нужн|сохрани|сохранить|оставь|оставить|без\s+изменени|не\s*изменяя|do\s+not|don't|unchanged|preserve|\bkeep\b)/iu

/** Conservative host selection. Protected clauses never grant another variant. */
export function packageRevisionSelections(text:string){
  const result:Array<{materialIndex:number;formats:ContentPackageFormat[]}>=[],excluded:typeof result=[]
  for(const clause of text.replace(/[«“"][^»”"]*[»”"]/gu,'').split(/[!?;\n]+|\.(?:\s+|$)|,\s*(?:(?:а|но|and|but)\s+)?(?=(?:перв|втор|трет|четв|пят|шест|осталь|first|second|third|fourth|fifth|sixth|other))/iu)){
    const formats:ContentPackageFormat[]=[]
    if(clause.includes('1:1')||/квадрат|square/iu.test(clause))formats.push('1:1')
    if(clause.includes('9:16')||/вертикаль|portrait|vertical/iu.test(clause))formats.push('9:16')
    const indices=[...clause.matchAll(ordinal)].map(match=>words.findIndex(p=>p.test(match[0])))
    const numeric=clause.match(/(?:материал\p{L}*|картин\p{L}*|изображени\p{L}*|materials?|images?)\s*(?:№\s*)?([1-6](?![:\d])(?:\s*(?:,|и|and|&)\s*[1-6](?![:\d]))*)/iu)
    if(numeric)indices.push(...[...numeric[1]!.matchAll(/[1-6]/gu)].map(m=>Number(m[0])-1))
    const list=protectedClause.test(clause)?excluded:result
    if(list===excluded&&indices.length&&formats.length&&/(?:и|and)\s+(?:квадрат|вертикаль|square|portrait|vertical)/iu.test(clause)){
      for(const materialIndex of new Set(indices))excluded.push({materialIndex,formats:[]})
      excluded.push({materialIndex:-1,formats});continue
    }
    for(const materialIndex of new Set(indices))list.push({materialIndex,formats})
    if(!indices.length&&formats.length)list.push({materialIndex:-1,formats})
  }
  const shared=[...new Set(result.filter(r=>r.materialIndex===-1).flatMap(r=>r.formats))],all=[...new Set(result.flatMap(r=>r.formats))]
  if(!shared.length&&all.length===1)shared.push(all[0]!)
  return {selections:result.filter(r=>r.materialIndex>=0).map(row=>({...row,formats:row.formats.length?row.formats:shared})),formats:shared,excluded}
}
