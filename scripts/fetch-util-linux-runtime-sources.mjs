import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
const pins=JSON.parse(await readFile(new URL('./util-linux-runtime-sources.json',import.meta.url),'utf8'));
const names=['util-linux_2.42.4-1.dsc','util-linux_2.42.4.orig.tar.xz','util-linux_2.42.4-1.debian.tar.xz'];
if(pins.version!=='2.42.4-1'||pins.origin!=='https://deb.debian.org/debian/pool/main/u/util-linux/'||pins.signer!=='8069606DEB246B28B2B8F9B4478B634428A36B72'||pins.files.length!==3)throw Error('Unexpected util-linux source');
for(const [i,f]of pins.files.entries())if(f.name!==names[i]||!/^[a-f0-9]{64}$/.test(f.sha256)||!Number.isSafeInteger(f.maxBytes)||f.maxBytes<1||f.maxBytes>12000000)throw Error('Invalid util-linux source pin');
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const destination=resolve(process.argv[2]);await mkdir(destination,{recursive:true});
  for(const f of pins.files){
    const response=await fetch(pins.origin+f.name,{redirect:'error',headers:{'Accept-Encoding':'identity'},signal:AbortSignal.timeout(90000)});
    if(!response.ok||response.headers.get('content-encoding')&&!['identity'].includes(response.headers.get('content-encoding')))throw Error('util-linux source transport failed');
    const chunks=[];let bytes=0;
    for await(const chunk of response.body){bytes+=chunk.length;if(bytes>f.maxBytes)throw Error('util-linux source exceeded byte limit');chunks.push(chunk);}
    const data=Buffer.concat(chunks);
    if(bytes!==f.maxBytes||createHash('sha256').update(data).digest('hex')!==f.sha256)throw Error('util-linux source changed');
    await writeFile(join(destination,f.name),data,{flag:'wx'});
  }
  await writeFile(join(destination,'source-manifest.json'),JSON.stringify(pins,null,2)+'\n',{flag:'wx'});
}
