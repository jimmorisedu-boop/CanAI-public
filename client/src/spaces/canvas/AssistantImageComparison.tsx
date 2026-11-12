import React from 'react'
import { useT } from '../../i18n/context'

export function AssistantImageComparison({before,after}:{before?:Record<string,unknown>|null;after:Record<string,unknown>}) {
  const t=useT()
  const safe=(value:unknown)=>typeof value==='string'&&value.startsWith('/media/')&&!value.includes('..')?value:undefined
  return <div aria-label={t('Image versions')} style={{display:'grid',gridTemplateColumns:'repeat(2,minmax(0,1fr))',gap:12}}>
    {[['Before',before],['After',after]].map(([label,value])=>{const src=safe((value as Record<string,unknown>|null)?.src);return <figure key={label as string} style={{margin:0,minWidth:0}}>
      <figcaption>{t(label as string)}</figcaption>{src?<img src={src} alt={t(label==='Before'?'Original image':'Proposed image')} style={{width:'100%',maxHeight:260,objectFit:'contain'}}/>:<p>{t('No image version')}</p>}
    </figure>})}
  </div>
}
