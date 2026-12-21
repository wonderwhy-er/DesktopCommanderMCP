import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { createTestEnv } from './helpers/test-env.js';
import { startServerLikeRemote } from './helpers/mcp-server.js';
import { runIfMain } from './helpers/run-if-main.js';

const pageNumbers = result => result.content.flatMap(block =>
  block.type === 'text' ? [...block.text.matchAll(/<!-- Page: (\d+) -->/g)].map(m => Number(m[1])) : []);
const text = result => result.content.filter(b => b.type === 'text').map(b => b.text).join('\n');

async function runTests() {
  const { env, home, cleanup } = createTestEnv();
  let server;
  try {
    const w=1200, h=1200, pixels=Buffer.alloc(w*h*3);
    let state=12345678;
    for(let i=0;i<pixels.length;i++){state=(Math.imul(state,1664525)+1013904223)|0;pixels[i]=state>>>24;}
    const jpg=await sharp(pixels,{raw:{width:w,height:h,channels:3}}).jpeg({quality:95,chromaSubsampling:'4:4:4'}).toBuffer();
    const pdf=await PDFDocument.create();
    const img=await pdf.embedJpg(jpg);
    const total=18;
    for(let i=1;i<=total;i++){
      const p=pdf.addPage([600,650]);
      p.drawText('Synthetic page '+i,{x:20,y:620,size:14});
      p.drawImage(img,{x:20,y:20,width:560,height:560});
    }
    const filename=path.join(home,'image-heavy.pdf');
    const original=Buffer.from(await pdf.save());
    await fs.writeFile(filename,original);
    server=await startServerLikeRemote(env);
    const read=args=>server.client.callTool({name:'read_file',arguments:{path:filename,...args}},undefined,{timeout:90_000});
    // PDF dependencies load lazily after the handshake. Warm them without
    // sending the large request until the real PDF reader is ready.
    let ready;
    for (let i=0;i<80;i++) {
      ready=await read({offset:0,length:0});
      if (!ready.isError) break;
      assert.match(text(ready),/still loading/);
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    assert.notEqual(ready?.isError,true,'PDF support did not initialize');
    const first=await read({offset:0,length:total});
    assert.notEqual(first.isError,true,text(first).slice(0,200));
    const firstPages=pageNumbers(first);
    assert(firstPages.length>0 && firstPages.length<total,'large request must return a non-empty prefix');
    assert.deepEqual(firstPages,Array.from({length:firstPages.length},(_,i)=>i+1));
    assert.equal(first.content.filter(b=>b.type==='image').length,firstPages.length);
    const firstBytes=Buffer.byteLength(JSON.stringify(first),'utf8');
    assert(firstBytes<STDIO_DEFAULT_MAX_BUFFER_SIZE);
    console.log(`First response: ${firstPages.length}/${total} pages, ${firstBytes} serialized bytes`);
    let pages=[...firstPages], response=first;
    while(pages.length<total){
      const offset=pages.length;
      assert.match(text(response),new RegExp('offset: '+offset+', length: '+(total-offset)+'\\.'));
      response=await read({offset,length:total-offset});
      assert.notEqual(response.isError,true);
      const next=pageNumbers(response);
      assert(next.length>0,'continuation must advance');
      assert.deepEqual(next,Array.from({length:next.length},(_,i)=>offset+i+1));
      assert.equal(response.content.filter(b=>b.type==='image').length,next.length);
      assert(Buffer.byteLength(JSON.stringify(response),'utf8')<STDIO_DEFAULT_MAX_BUFFER_SIZE);
      pages.push(...next);
    }
    assert.deepEqual(pages,Array.from({length:total},(_,i)=>i+1));
    const one=await read({offset:-2,length:1});
    assert.deepEqual(pageNumbers(one),[total-1,total]);
    const empty=await read({offset:total,length:1});
    assert.deepEqual(pageNumbers(empty),[]);
    const onlyText=await read({offset:0,length:total,options:{pdfImages:false}});
    assert.deepEqual(pageNumbers(onlyText),Array.from({length:total},(_,i)=>i+1));
    assert.equal(onlyText.content.filter(b=>b.type==='image').length,0);
    assert.match(text(onlyText),/images omitted by request/i);
    const tail=await read({offset:-total,length:1});
    assert.deepEqual(pageNumbers(tail),firstPages,'negative offset must paginate the same requested tail');
    assert.match(text(tail),new RegExp('offset: '+firstPages.length+', length: '+(total-firstPages.length)));
    const limited=await read({offset:1,length:total-2});
    const limitedPages=pageNumbers(limited);
    assert.deepEqual(limitedPages,Array.from({length:limitedPages.length},(_,i)=>i+2));
    assert.match(text(limited),new RegExp('offset: '+(1+limitedPages.length)+', length: '+(total-2-limitedPages.length)));
    const ui=await read({offset:0,length:1,origin:'ui'});
    assert.deepEqual(pageNumbers(ui),[1]);
    assert.equal(ui.structuredContent.fileType,'unsupported');
    const pageImage=ui.content.find(b=>b.type==='image');
    assert.equal(pageImage.data,first.content.find(b=>b.type==='image').data,'pagination must not change accepted image payloads');

    // A single page containing many image occurrences cannot be split at a
    // page boundary. It must not be silently skipped or lose some of its images.
    const dense=await PDFDocument.create();
    const denseImg=await dense.embedJpg(jpg);
    const densePage=dense.addPage([600,650]);
    densePage.drawText('Single dense page',{x:20,y:620,size:14});
    for(let i=0;i<total;i++) {
      densePage.drawImage(denseImg,{x:20+(i%6)*85,y:20+Math.floor(i/6)*85,width:80,height:80});
    }
    const densePath=path.join(home,'dense-page.pdf');
    await fs.writeFile(densePath,await dense.save());
    const rejected=await read({path:densePath,offset:0,length:1});
    assert.equal(rejected.isError,true,'an oversized first page must not return an empty success');
    assert.match(text(rejected),/PDF page 1 exceeds.*pdfImages: false/);
    const recovered=await read({path:densePath,offset:0,length:1,options:{pdfImages:false}});
    assert.deepEqual(pageNumbers(recovered),[1]);
    assert.match(text(recovered),/Single dense page/);
    assert.match(text(recovered),/images omitted by request/i);
    assert.equal(recovered.content.filter(b=>b.type==='image').length,0);
    assert.equal((await read({options:{pdfImages:'false'}})).isError,true);
    assert.deepEqual(pageNumbers(await read({offset:0,length:1})),[1],'connection must remain usable');
    assert((await fs.readFile(filename)).equals(original),'source PDF was modified');
    console.log('PASS oversized PDF prefix, continuation, page/image association, bounded tail/range, UI, single-page refusal, text-only recovery and connection reuse');
    return true;
  } finally { await server?.close(); cleanup(); }
}
runIfMain(import.meta.url,runTests);
export default runTests;
