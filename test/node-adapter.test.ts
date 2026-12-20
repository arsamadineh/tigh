import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { createNodeHandler, type NodeHandlerOptions } from '../src/adapters/node';
import type { Engine } from '../src/engine-interface';

async function fixture(options: NodeHandlerOptions, run: (url: string, seen: Array<{ip:string;body:unknown}>) => Promise<void>) {
  const seen: Array<{ip:string;body:unknown}> = [];
  const engine = { handle: async (_method:unknown,_path:unknown,request:any) => {
    seen.push({ip:request.ip,body:request.body});
    return {status:200,headers:{'content-type':'application/json'},body:Buffer.from(JSON.stringify({value:'x'.repeat(3000)}))};
  }} as unknown as Engine;
  const server=http.createServer(createNodeHandler(engine,options));
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try { await run(`http://127.0.0.1:${(server.address() as any).port}`,seen); }
  finally { server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve())); }
}

test('adapter rejects oversized declared and chunked bodies before reaching the engine', async () => {
  await fixture({maxBodyBytes:1024},async(url,seen)=>{
    assert.equal((await fetch(url,{method:'POST',body:'x'.repeat(2048)})).status,413);
    const status=await new Promise<number>((resolve,reject)=>{
      const req=http.request(url,{method:'POST',headers:{'transfer-encoding':'chunked'}},res=>{res.resume();resolve(res.statusCode!);});
      req.on('error',reject);req.write('x'.repeat(700));req.end('x'.repeat(700));
    });
    assert.equal(status,413);assert.equal(seen.length,0);
    assert.equal((await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:'{invalid'})).status,400);
    assert.equal(seen.length,0);
    assert.equal((await fetch(url,{method:'POST',body:'valid'})).status,200);
    assert.equal(seen.length,1);
  });
});

test('forwarded IP headers require a trusted socket and use the last untrusted hop', async () => {
  await fixture({},async(url,seen)=>{await fetch(url,{headers:{'x-forwarded-for':'198.51.100.10','cf-connecting-ip':'198.51.100.11'}});assert.equal(seen[0]!.ip,'127.0.0.1');});
  await fixture({trustedProxies:['127.0.0.0/8']},async(url,seen)=>{
    await fetch(url,{headers:{'x-forwarded-for':'198.51.100.10, 203.0.113.12'}});assert.equal(seen[0]!.ip,'203.0.113.12');
    await fetch(url,{headers:{'x-forwarded-for':'invalid'}});assert.equal(seen[1]!.ip,'127.0.0.1');
  });
});

test('JSON compression negotiates gzip without changing the decoded response or ignoring q=0', async () => {
  await fixture({compressJson:true},async(url)=>{
    const compressed=await fetch(url,{headers:{'accept-encoding':'gzip'}});
    assert.equal(compressed.headers.get('content-encoding'),'gzip');assert.equal((await compressed.json() as any).value.length,3000);
    const plain=await fetch(url,{headers:{'accept-encoding':'gzip;q=0, identity'}});
    assert.equal(plain.headers.get('content-encoding'),null);assert.equal((await plain.json() as any).value.length,3000);
  });
});
