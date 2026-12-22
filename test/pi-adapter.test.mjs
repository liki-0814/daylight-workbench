import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discover, run } from '../ai/adapters/pi.mjs';

async function fixture(t, events = []) {
  const dir = await mkdtemp(path.join(tmpdir(), 'daylight-pi-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'pi'), log = path.join(dir, 'calls.jsonl');
  await writeFile(bin, `#!${process.execPath}
const fs=require('fs'),rl=require('readline').createInterface({input:process.stdin});
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2)})+'\\n');
rl.on('line',line=>{const r=JSON.parse(line);fs.appendFileSync(${JSON.stringify(log)},line+'\\n');if(!r.id||r.type==='extension_ui_response')return;
const model={provider:'local',id:'example',name:'Example',reasoning:true,contextWindow:100000,maxTokens:8000};
const data=r.type==='get_available_thinking_levels'?{levels:['off','low']}:r.type==='get_available_models'?{models:[model,{...model,id:'single',thinkingLevelMap:{off:null,minimal:null,low:null,medium:null,high:'high'}},{...model,id:'extended',thinkingLevelMap:{xhigh:'xhigh',max:'ultra'}},{...model,id:'plain',reasoning:false}]}:r.type==='get_state'?{model,sessionId:'pi-session'}:{};
console.log(JSON.stringify({type:'response',id:r.id,success:true,data}));
if(r.type==='prompt')for(const e of ${JSON.stringify(events)})console.log(JSON.stringify(e));
});`);
  await chmod(bin, 0o700);
  const config = { path: bin, model: 'local/example', effort: 'low' };
  return { dir, bin, log, config, calls: async () => (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse) };
}
const success = [{ type: 'message_start', message: { role: 'assistant' } }, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'answer' } }, { type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } }, { type: 'agent_settled', aborted: false }];
const args = f => ({ config: f.config, cwd: f.dir, text: 'question', signal: new AbortController().signal, emit() {} });

test('Pi discovers provider-qualified models, CLI default without loading skills or persisting sessions', async t => {
  const f = await fixture(t);
  const result = await discover({ path: f.bin }, f.dir);
  assert.equal(result.models[0].id, 'local/example'); assert.equal(result.defaultModel, 'local/example');
  assert.deepEqual(result.models.map(m => m.efforts), [
    ['off','minimal','low','medium','high'], ['high'], ['off','minimal','low','medium','high','xhigh','max'], ['off'],
  ]);
  assert.equal(result.skills, undefined);
  const calls=await f.calls(); assert(calls[0].args.includes('--no-session')); assert(calls[0].args.includes('--no-mcp'));
  assert(calls[0].args.includes('--no-skills')); assert(!calls.some(c=>c.type==='get_commands'));
});
test('Pi streams answers, selects exact provider/model before prompting', async t => {
  const f=await fixture(t,success), events=[];
  await run({...args(f),emit:e=>events.push(e)});
  const calls=await f.calls();
  assert.deepEqual(calls.find(c=>c.type==='set_model'),{id:'1',type:'set_model',provider:'local',modelId:'example'});
  assert(!calls.some(c=>c.type==='get_state'));
  assert.equal(calls.find(c=>c.type==='prompt').message,'question');
  assert.deepEqual(events,[{type:'delta',text:'answer'}]);
});
test('Pi quick answers disable tools, MCP, extensions, context files and session persistence', async t => {
  const f=await fixture(t,success);
  const images=[{mimeType:'image/png',data:'aGVsbG8='}];
  await run({...args(f),images});
  const calls=await f.calls(), argv=calls[0].args;
  for(const option of ['--no-session','--no-tools','--no-skills','--no-extensions','--no-mcp','--no-context-files'])assert(argv.includes(option));
  assert(!argv.includes('--extension')); assert(!argv.includes('--session-id'));
  assert.deepEqual(calls.find(call=>call.type==='prompt').images,[{type:'image',...images[0]}]);
});
test('Pi errors and cancellation reject instead of reporting successful answers', async t => {
  const f=await fixture(t,[{type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'provider failed'}},{type:'agent_settled'}]);
  await assert.rejects(run(args(f)),/provider failed/);
  const idle=await fixture(t), controller=new AbortController();
  const pending=run({...args(idle),signal:controller.signal});
  setTimeout(()=>controller.abort(),30);
  await assert.rejects(pending,/已取消|CLI 进程已退出/);
});
test('Pi reports bounded CLI retry stages instead of leaving the UI thinking', async t => {
  const f=await fixture(t,[{type:'auto_retry_start',attempt:1,maxAttempts:2,delayMs:2000,errorMessage:'sensitive upstream detail'},...success,{type:'auto_retry_end',success:true,attempt:1}]);
  const events=[];await run({...args(f),emit:e=>events.push(e)});
  assert(events.some(e=>e.type==='activity' && e.text.includes('1/2') && e.text.includes('2 秒')));
  assert(!JSON.stringify(events).includes('sensitive upstream detail'));
});
