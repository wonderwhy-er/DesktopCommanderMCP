import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { createTestEnv } from './helpers/test-env.js';
import { startServerLikeRemote } from './helpers/mcp-server.js';
import { runIfMain } from './helpers/run-if-main.js';

async function runTests() {
    const { env, home, cleanup } = createTestEnv();
    let server;
    try {
        const small = await sharp({create:{width:16,height:16,channels:3,background:'red'}}).png().toBuffer();
        // Deterministic high entropy, so the real PNG crosses the inline budget.
        const w = 2600, h = 2000, pixels = Buffer.alloc(w*h*4);
        let state = 12345678;
        for (let i=0;i<pixels.length;i++) {
            state = (Math.imul(state,1664525)+1013904223)|0;
            pixels[i]=state>>>24;
        }
        const large = await sharp(pixels,{raw:{width:w,height:h,channels:4}}).png().toBuffer();
        assert(large.length > 8*1024*1024 && large.length < 32*1024*1024);
        const a = path.join(home,'small.png'), b = path.join(home,'large.png');
        await fs.writeFile(a,small); await fs.writeFile(b,large);
        const huge = path.join(home,'too-large.png');
        const fd = await fs.open(huge,'w');
        try { await fd.truncate(33*1024*1024); } finally { await fd.close(); }
        const unsupported = path.join(home,'large.bmp');
        await fs.writeFile(unsupported,Buffer.alloc(8*1024*1024));
        const corrupt = path.join(home,'bad.png');
        await fs.writeFile(corrupt,Buffer.alloc(8*1024*1024));
        server=await startServerLikeRemote(env);
        const call=(name,args)=>server.client.callTool({name,arguments:args},undefined,{timeout:30_000});
        const read=args=>call('read_file',args);
        const first=await read({path:a});
        assert.equal(first.content.find(x=>x.type==='image').data,small.toString('base64'));
        const r=await read({path:b});
        assert.notEqual(r.isError,true,JSON.stringify(r.content?.[0]));
        assert.match(r.content.find(x=>x.type==='text').text,/preview.*original/i);
        const img=r.content.find(x=>x.type==='image');
        assert(img && Buffer.byteLength(JSON.stringify(r),'utf8') < 6*1024*1024);
        const meta=await sharp(Buffer.from(img.data,'base64')).metadata();
        assert(meta.width<=2048 && meta.height<=2048 && meta.hasAlpha);
        assert.equal(meta.format,img.mimeType.split('/')[1]);
        const ui=await read({path:b,origin:'ui'});
        assert.notEqual(ui.isError,true);
        assert.equal(ui.structuredContent.imagePreview,true);
        assert.equal(ui.content.length,1);
        assert.equal(ui.content[0].type,'text');
        const u=await sharp(Buffer.from(ui.content[0].text,'base64')).metadata();
        assert(u.width<=2048 && u.hasAlpha);
        assert.equal(u.format,ui.structuredContent.mimeType.split('/')[1]);
        for (const args of [
            {path:b,options:{imageRepresentation:'original'}},
            {path:huge},{path:unsupported},{path:corrupt},
        ]) {
            const rejected=await read(args);
            assert.equal(rejected.isError,true);
            assert.match(rejected.content[0].text,/smaller|resize/i);
            assert((await read({path:a})).content.some(x=>x.type==='image'));
        }
        const smallGifPath=path.join(home,'small.gif');
        const smallGif=await sharp(small).gif().toBuffer();
        await fs.writeFile(smallGifPath,smallGif);
        assert.equal((await read({path:smallGifPath})).content.find(x=>x.type==='image').data,smallGif.toString('base64'));
        const regionError=async path=>{
            const rejected=await read({path,options:{imageRegion:{left:0,top:0,width:8,height:8}}});
            assert.equal(rejected.isError,true);
            assert.match(rejected.content[0].text,/Image region requires a non-animated PNG, JPEG, or WebP image/);
        };
        await regionError(smallGifPath);
        await regionError(unsupported);
        const region={left:1800,top:1200,width:128,height:96};
        const crop=await read({path:b,options:{imageRegion:region}});
        assert.notEqual(crop.isError,true,crop.content[0]?.text);
        assert.match(crop.content[0].text,/unscaled PNG crop/);
        const cropBytes=Buffer.from(crop.content.find(x=>x.type==='image').data,'base64');
        const expected=await sharp(large).extract(region).raw().toBuffer();
        assert((await sharp(cropBytes).raw().toBuffer()).equals(expected),'crop pixels differ');
        const rotated=path.join(home,'rotated.jpg');
        await fs.writeFile(rotated,await sharp({create:{width:100,height:200,channels:3,background:'red'}}).jpeg().withMetadata({orientation:6}).toBuffer());
        const rotatedCrop=await read({path:rotated,options:{imageRegion:{left:140,top:10,width:40,height:30}}});
        assert.notEqual(rotatedCrop.isError,true,rotatedCrop.content[0]?.text);
        const rotatedMeta=await sharp(Buffer.from(rotatedCrop.content.find(x=>x.type==='image').data,'base64')).metadata();
        assert.equal(rotatedMeta.width,40);assert.equal(rotatedMeta.height,30);
        for (const invalid of [{left:-1,top:0,width:1,height:1},{left:2600,top:0,width:10,height:10},{left:0,top:0,width:2049,height:1}]) {
            assert.equal((await read({path:b,options:{imageRegion:invalid}})).isError,true);
        }
        // APNG must not silently lose frames: a synthetic animation marker in
        // the PNG chunk list is rejected before the static decoder is called.
        const apng=path.join(home,'animated.png');
        const animationHeader=Buffer.alloc(20); animationHeader.writeUInt32BE(8,0); animationHeader.write('acTL',4);
        await fs.writeFile(apng,Buffer.concat([large.subarray(0,33),animationHeader,large.subarray(33)]));
        assert.equal((await read({path:apng})).isError,true);
        await regionError(apng);
        assert((await read({path:a})).content.some(x=>x.type==='image'));
        const frames=Buffer.alloc(40*60*3);
        frames.fill(20,0,40*30*3); frames.fill(200,40*30*3);
        const animation=await sharp(frames,{raw:{width:40,height:60,channels:3,pageHeight:30}}).webp({delay:[100,100]}).toBuffer();
        assert.equal((await sharp(animation).metadata()).pages,2,'fixture must really have two frames');
        const animatedPath=path.join(home,'animated.webp');
        await fs.writeFile(animatedPath,animation);
        const originalAnimation=await read({path:animatedPath});
        assert.equal(originalAnimation.content.find(x=>x.type==='image').data,animation.toString('base64'));
        await regionError(animatedPath);
        const exactSmall=await read({path:a,options:{imageRepresentation:'original'}});
        assert.equal(exactSmall.content.find(x=>x.type==='image').data,small.toString('base64'));
        assert.equal((await read({path:a,options:{imageRepresentation:'original',imageRegion:region}})).isError,true);
        assert((await fs.readFile(b)).equals(large),'original was modified');
        console.log('PASS original bytes, model/UI preview, alpha, region pixel equality, EXIF orientation, animation and invalid-input handling, connection reuse');
        return true;
    } finally { await server?.close(); cleanup(); }
}
runIfMain(import.meta.url,runTests);
export default runTests;
