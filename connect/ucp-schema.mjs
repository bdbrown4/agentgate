// Data only. Each host implements its own negotiation, validation, transport and application callbacks.
import {readFile, writeFile} from 'node:fs/promises';
import {catalogSchemas} from '../sdks/typescript/dist/ucp/catalog.js';
import {commerceOperations, outputSchema, privateFields} from '../sdks/typescript/dist/ucp/commerce.js';
import {profile, UCP_VERSION} from '../sdks/typescript/dist/ucp/profiles.js';

const stub = () => { throw new Error('Reading schemas may never run merchant code'); };
const checkout = {create:stub, get:stub, update:stub, complete:stub, cancel:stub};
const commerce = {authorize:stub, executeOnce:stub, approveCompletion:stub, checkout, order:{get:stub}};
const operations = Object.entries({search_catalog:'search',lookup_catalog:'lookup',get_product:'product'})
  .map(([name,suffix])=>({name,capability:name==='search_catalog'?'catalog.search':'catalog.lookup',
    method:'POST',mutation:false,path:'/catalog/'+suffix,body:'catalog',schema:catalogSchemas[name]}));
operations.push(...commerceOperations({...commerce,cart:checkout}).map(({run, ...route})=>route));
const data = {
  version:UCP_VERSION,
  profile:profile(operations.map(op=>op.capability)).ucp,
  operations,
  noCart:commerceOperations(commerce).find(op=>op.name==='create_checkout').schema,
  outputs:Object.fromEntries(['cart','checkout','order','handoff'].map(key=>
    [key,outputSchema(key==='handoff'?'cart':key,key==='handoff')])),
  privateFields:[...privateFields],
};
const json = JSON.stringify(data, null, 2)+'\n';
for (const base of ['dotnet/AgentGate.Connect','go/gateway','python/src/agentgate_connect','rust/src/gateway']) {
  const url = new URL('../sdks/'+base+'/ucp.schema.json',import.meta.url);
  if(process.argv.includes('--check')){
    if((await readFile(url,'utf8')).replaceAll('\r\n','\n')!==json) throw Error('Stale schema in '+base);
  } else await writeFile(url,json);
}
console.log('UCP '+data.version+', '+operations.length+' operations in all four native packages');
