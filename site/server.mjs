import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { base } from './ui.mjs';
const directory=fileURLToPath(new URL('./out/',import.meta.url));
export async function serve(port=0){
  const mime={'.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.json':'application/json','.woff2':'font/woff2','.md':'text/markdown','.txt':'text/plain','.html':'text/html','.jpg':'image/jpeg','.png':'image/png','.xml':'application/xml'};
  const server=createServer(async(req,res)=>{
    if(req.url==='/'){res.writeHead(302,{Location:base});return res.end()}
    try{
      const path=decodeURIComponent(new URL(req.url,'http://localhost').pathname);
      if(!['HEAD','GET'].includes(req.method)||!path.startsWith(base))throw Error();
      const file=resolve(directory,path.slice(base.length)+(path.endsWith('/')?'index.html':''));
      if(!file.startsWith(resolve(directory)+sep))throw Error();
      const body=await readFile(file);
      res.setHeader('Content-Type',mime[extname(file)]||'application/octet-stream');
      res.end(req.method==='HEAD'?undefined:body);
    }catch{res.writeHead(404);res.end('Not found')}
  });
  await new Promise((ok,fail)=>server.once('error',fail).listen(port,'127.0.0.1',ok));
  return {server,url:'http://127.0.0.1:'+server.address().port+base};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {url}=await serve(Number(process.env.PORT)||4173);
  console.log('Serving '+url);
}
