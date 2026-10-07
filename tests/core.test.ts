import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encode, excluded, hash, heads, Local, parseRevision, revision, safePath, State, Store, synchronize } from '../src/core';
import type { PlanItem } from '../src/core';
import { restoreNewCopy } from '../src/recovery';
class MemoryStore implements Store {
  files=new Map<string,Uint8Array>(); failRevision=false;
  async init() {}
  async list() {return [...this.files.keys()];}
  async get(k:string) {const b=this.files.get(k);if(!b)throw Error('missing');return b.slice();}
  async put(k:string,b:Uint8Array) {if(this.failRevision&&k.startsWith('r-'))throw Error('offline');this.files.set(k,b.slice());}
}
class MemoryLocal implements Local {
  files=new Map<string,Uint8Array>(); copies=new Map<string,Uint8Array>(); state:State={}; race=false;
  constructor(text?:string){if(text!==undefined)this.files.set('笔记.md',encode(text));}
  async list(){return [...this.files.keys()];}
  async read(p:string){return this.files.get(p)?.slice()??null;}
  async preserve(p:string,b:Uint8Array){this.copies.set(p,b.slice());}
  async replace(p:string,b:Uint8Array,expected:string|null){
    if(this.race){this.files.set(p,encode('editing'));return false;}
    const old=this.files.get(p);if((old?hash(old):null)!==expected)return false;
    this.files.set(p,b.slice());return true;
  }
  value(){return new TextDecoder().decode(this.files.get('笔记.md'));}
}
const run=(s:Store,l:MemoryLocal,max=1024*1024)=>synchronize(s,l,l.state,async()=>{},max);
test('恢复附件为新文件，保留原文件并避开名称冲突',async()=>{
 const local=new MemoryLocal();const original=Uint8Array.from([0,255,7]);const incoming=Uint8Array.from([3,0,128]);
 local.files.set('附件/a.png',original);const source=`_TriSync/incoming/${hash(incoming)}/附件/a.png`;const now=new Date('2026-10-07T12:00:00Z');
 const first=await restoreNewCopy(local,source,incoming,now);const second=await restoreNewCopy(local,source,incoming,now);
 assert.notEqual(first,second);assert.ok(first.startsWith('附件/a（恢复 '));assert.ok(second.endsWith('-1）.png'));
 assert.deepEqual(local.files.get('附件/a.png'),original);assert.deepEqual(local.files.get(first),incoming);assert.deepEqual(local.files.get(second),incoming);
});
test('恢复时出现并发创建，原文件不覆盖，自动使用另一名称',async()=>{
 const local=new MemoryLocal();const replace=local.replace.bind(local);let raced=false;let racingPath='';
 local.replace=async(path,bytes,expected)=>{if(!raced){raced=true;racingPath=path;local.files.set(path,encode('editing'));return false;}return replace(path,bytes,expected);};
 const restored=await restoreNewCopy(local,`_TriSync/backups/${hash(encode('old'))}/a.md`,encode('old'));
 assert.notEqual(restored,racingPath);assert.deepEqual(local.files.get(racingPath),encode('editing'));assert.deepEqual(local.files.get(restored),encode('old'));
});
test('恢复拒绝路径穿越、普通笔记和隐藏配置目录',async()=>{
 const local=new MemoryLocal();const prefix=`_TriSync/backups/${hash(encode('x'))}/`;
 for(const source of ['a.md',prefix+'../a.md',prefix+'.obsidian/data.json',prefix+'_TriSync/a.md']) await assert.rejects(restoreNewCopy(local,source,encode('x')),/有效/);
 assert.equal(local.files.size,0);
});
test('排除规则匹配目录、精确路径和扩展名，不误排同前缀目录',()=>{
 const rules=' 私人/\n附件\\视频\n*.MP4\n项目/秘密.md';
 for(const path of ['私人/a.md','私人','附件/视频/a.png','其他/Movie.mp4','项目/秘密.md']) assert.ok(excluded(path,rules),path);
 for(const path of ['私人资料/a.md','项目/秘密.md.bak','其他/mp4.md']) assert.equal(excluded(path,rules),false,path);
});
test('排除同时阻止远端下载与本地上传，保持基线不变',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal(),b=new MemoryLocal();
 a.files.set('私人/远端.md',encode('remote'));await run(s,a);
 b.files.set('私人/本机.md',encode('local'));const before=s.files.size;
 const result=await synchronize(s,b,b.state,async()=>{},1024,()=>{},()=>{},{exclude:'私人/'});
 assert.equal(result.uploaded,0);assert.equal(result.downloaded,0);assert.equal(s.files.size,before);assert.deepEqual(b.state,{});
 assert.equal(b.files.has('私人/远端.md'),false);
 await run(s,b);assert.equal(b.files.has('私人/远端.md'),true);
});
test('预览模拟并发冲突但不初始化目录、写入远端、保存基线或生成副本',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('remote'),b=new MemoryLocal('local');await run(s,a);
 const before=JSON.stringify([...s.files]);const baseline=JSON.stringify(b.state);
 s.init=async()=>{throw Error('preview initialized');};s.put=async()=>{throw Error('preview wrote');};
 b.replace=async()=>{throw Error('preview replaced');};b.preserve=async()=>{throw Error('preview preserved');};
 const items:PlanItem[]=[];
 const result=await synchronize(s,b,b.state,async()=>{throw Error('preview saved');},1024,()=>{},()=>{},{preview:true,plan:items});
 assert.equal(result.uploaded,1);assert.equal(result.conflicts,1);assert.ok(items.some(i=>i.action==='上传'));assert.ok(items.some(i=>i.action==='冲突副本'));
 assert.equal(JSON.stringify([...s.files]),before);assert.equal(JSON.stringify(b.state),baseline);assert.equal(b.value(),'local');
});
test('预览上传和下载数量与随后实际同步一致，预览不读取内容对象',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('remote'),b=new MemoryLocal();await run(s,a);b.files.set('新增.md',encode('new'));
 const get=s.get.bind(s);s.get=async key=>{assert.ok(key.startsWith('r-'));return get(key);};
 const preview=await synchronize(s,b,b.state,async()=>{},1024,()=>{},()=>{},{preview:true});
 assert.equal(b.files.has('笔记.md'),false);assert.deepEqual(b.state,{});s.get=get;
 const actual=await run(s,b);assert.equal(preview.uploaded,actual.uploaded);assert.equal(preview.downloaded,actual.downloaded);
});
test('下载请求后停止任务，当前文件与基线保持原状，重试可以完成',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('v1'),b=new MemoryLocal();await run(s,a);await run(s,b);
 a.files.set('笔记.md',encode('v2'));await run(s,a);const baseline=JSON.stringify(b.state);let cancelled=false;
 const get=s.get.bind(s);s.get=async key=>{const bytes=await get(key);if(key.startsWith('b-'))cancelled=true;return bytes;};
 await assert.rejects(synchronize(s,b,b.state,async()=>{},1024,()=>{if(cancelled)throw Error('cancelled');}),/cancelled/);
 assert.equal(b.value(),'v1');assert.equal(JSON.stringify(b.state),baseline);assert.equal(b.copies.size,0);
 s.get=get;await run(s,b);assert.equal(b.value(),'v2');
});
test('三端首次上传、下载和增量更新',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('v1'),b=new MemoryLocal(),c=new MemoryLocal();
 assert.equal((await run(s,a)).uploaded,1);await run(s,b);await run(s,c);
 assert.equal(b.value(),'v1');assert.equal(c.value(),'v1');
 b.files.set('笔记.md',encode('v2'));await run(s,b);await run(s,a);await run(s,c);
 assert.equal(a.value(),'v2');assert.equal(c.value(),'v2');
 const before=s.files.size;await run(s,a);assert.equal(s.files.size,before);
});
test('离线并发修改收敛且双方内容都保留',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('initial'),b=new MemoryLocal();await run(s,a);await run(s,b);
 a.files.set('笔记.md',encode('left'));b.files.set('笔记.md',encode('right'));
 await run(s,a);await run(s,b);await run(s,a);
 assert.equal(a.value(),b.value());
 const kept=[a.value(),...Array.from(a.copies.values(),b=>new TextDecoder().decode(b))];
 assert.ok(kept.includes('left'));assert.ok(kept.includes('right'));
 a.files.set('笔记.md',encode('merged'));await run(s,a);await run(s,b);
 assert.equal(b.value(),'merged');
});
test('首次同步同名异内容保留冲突',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('A'),b=new MemoryLocal('B');await run(s,a);
 assert.equal((await run(s,b)).conflicts,1);await run(s,a);assert.equal(a.value(),b.value());
});
test('内容上传成功但版本发布失败可以重试',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('data');s.failRevision=true;
 await assert.rejects(run(s,a),/offline/);assert.deepEqual(a.state,{});
 s.failRevision=false;await run(s,a);const b=new MemoryLocal();await run(s,b);assert.equal(b.value(),'data');
});
test('下载内容损坏不覆盖本地文件',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('v1'),b=new MemoryLocal();await run(s,a);await run(s,b);
 a.files.set('笔记.md',encode('v2'));await run(s,a);s.files.set('b-'+hash(encode('v2')),encode('corrupt'));
 await assert.rejects(run(s,b),/校验失败/);assert.equal(b.value(),'v1');
});
test('同步中编辑时不覆盖新内容、不提前保存基线',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('v1'),b=new MemoryLocal();await run(s,a);await run(s,b);
 const old=JSON.stringify(b.state);a.files.set('笔记.md',encode('v2'));await run(s,a);b.race=true;
 assert.equal((await run(s,b)).skipped,1);assert.equal(b.value(),'editing');assert.equal(JSON.stringify(b.state),old);
});
test('本地删除不上传、不复活已删除文件',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('v1'),b=new MemoryLocal();await run(s,a);await run(s,b);
 a.files.delete('笔记.md');await run(s,a);await run(s,b);assert.equal(a.files.size,0);assert.equal(b.value(),'v1');
});
test('跨平台路径、隐藏配置和路径穿越被拒绝',()=>{
 for(const p of ['../a','a/../b','/etc/a','.obsidian/data','a\\b','a:ads','NUL.md','CON','x.','_TriSync/a','_trisync/a','_TriSync','a\u00a0b.md'])assert.equal(safePath(p),false,p);
 assert.equal(safePath('项目/你好.md'),true);
});
test('损坏或伪造的版本记录被拒绝',()=>{
 const r=revision('a.md',hash(encode('ok')),[]);assert.equal(parseRevision(encode(JSON.stringify(r)),`r-${r.id}.json`).id,r.id);
 assert.throws(()=>parseRevision(encode(JSON.stringify({...r,path:'../x'})),`r-${r.id}.json`));
});
test('大小写重名在任何写入前停止',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal();a.files.set('A.md',encode('a'));a.files.set('a.md',encode('b'));
 await assert.rejects(run(s,a),/同名路径/);assert.equal(s.files.size,0);
});
test('过大的文件跳过',async()=>{const s=new MemoryStore(),a=new MemoryLocal('large');assert.equal((await run(s,a,2)).skipped,1);assert.equal(s.files.size,0);});
test('丢失远端历史时停止',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('v1');await run(s,a);a.files.set('笔记.md',encode('v2'));await run(s,a);
 const entries=[...s.files.entries()].filter(([k])=>k.startsWith('r-'));
 s.files.delete(entries[0][0]);await assert.rejects(run(s,new MemoryLocal()),/历史不完整/);
});
test('版本头与时钟和列表顺序无关',()=>{
 const a=revision('a.md',hash(encode('a')),[]),b=revision('a.md',hash(encode('b')),[a.id]);
 assert.deepEqual(heads([b,a]),[b]);
});
test('手动选择冲突版本内容可形成新的合并版本',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('a'),b=new MemoryLocal('b');await run(s,a);await run(s,b);await run(s,a);
 const alternative=a.value()==='a'?'b':'a';a.files.set('笔记.md',encode(alternative));
 await run(s,a);await run(s,b);assert.equal(b.value(),alternative);assert.equal((await run(s,b)).conflicts,0);
});
test('特殊文件名不会污染基线对象原型',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal();a.files.set('__proto__',encode('data'));await run(s,a);
 assert.ok(Object.prototype.hasOwnProperty.call(a.state,'__proto__'));assert.equal(Object.getPrototypeOf(a.state),Object.prototype);
});
test('插件停用后不再发布版本或更改本地基线',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('new');let stopped=false;
 const put=s.put.bind(s);s.put=async(key,bytes)=>{await put(key,bytes);stopped=true;};
 await assert.rejects(synchronize(s,a,a.state,async()=>{},1024,()=>{if(stopped)throw Error('stopped');}),/stopped/);
 assert.equal([...s.files.keys()].filter(k=>k.startsWith('r-')).length,0);assert.deepEqual(a.state,{});
});
test('进度事件与跳过原因能够解释同步结果',async()=>{
 const s=new MemoryStore(),a=new MemoryLocal('large');const phases:string[]=[];
 const r=await synchronize(s,a,a.state,async()=>{},2,()=>{},p=>phases.push(p.phase));
 assert.deepEqual(r.issues,[{path:'笔记.md',reason:'超过单文件大小上限'}]);
 assert.equal(phases[0],'connecting');assert.equal(phases.at(-1),'files');
});
