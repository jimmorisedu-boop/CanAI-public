/** Small deterministic UTF-8 ZIP writer (stored entries; JPEG data is already compressed). */
export function packageZip(entries:Array<{name:string;bytes:Buffer}>):Buffer {
  if(entries.length>32||new Set(entries.map(e=>e.name.toLowerCase())).size!==entries.length)throw Error('Invalid ZIP entry set')
  const table=Array.from({length:256},(_,value)=>{for(let n=0;n<8;n++)value=value&1?0xedb88320^(value>>>1):value>>>1;return value>>>0})
  const blocks:Buffer[]=[],central:Buffer[]= [];let offset=0
  for(const entry of entries){
    if(!entry.name||entry.name.startsWith('/')||entry.name.includes('\\')||entry.name.split('/').some(p=>!p||p==='.'||p==='..')||entry.bytes.length>48*1024*1024)throw Error('Invalid ZIP path or size')
    const name=Buffer.from(entry.name,'utf8');if(name.length>1024)throw Error('ZIP filename too long')
    let crc=0xffffffff;for(const byte of entry.bytes)crc=table[(crc^byte)&255]!^(crc>>>8);crc=(crc^0xffffffff)>>>0
    const header=Buffer.alloc(30);header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt16LE(0x800,6);header.writeUInt16LE(33,12);header.writeUInt32LE(crc,14);header.writeUInt32LE(entry.bytes.length,18);header.writeUInt32LE(entry.bytes.length,22);header.writeUInt16LE(name.length,26)
    blocks.push(header,name,entry.bytes)
    const dir=Buffer.alloc(46);dir.writeUInt32LE(0x02014b50);dir.writeUInt16LE(0x314,4);dir.writeUInt16LE(20,6);dir.writeUInt16LE(0x800,8);dir.writeUInt16LE(33,14);dir.writeUInt32LE(crc,16);dir.writeUInt32LE(entry.bytes.length,20);dir.writeUInt32LE(entry.bytes.length,24);dir.writeUInt16LE(name.length,28);dir.writeUInt32LE((0o100644*65536)>>>0,38);dir.writeUInt32LE(offset,42);central.push(dir,name)
    offset+=header.length+name.length+entry.bytes.length
  }
  const index=Buffer.concat(central),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);end.writeUInt32LE(index.length,12);end.writeUInt32LE(offset,16)
  const result=Buffer.concat([...blocks,index,end]);if(result.length>48*1024*1024)throw Error('Content package exceeds 48 MB');return result
}
