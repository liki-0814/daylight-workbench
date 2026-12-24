import test from 'node:test';
import assert from 'node:assert/strict';
import {events} from '../proxy/shared/protocol.js';
import {renderResponsesStream,renderResponsesResponse} from '../proxy/shared/protocols/openai-responses.js';
import {RequestTrace} from '../proxy/shared/request-records.js';
import {relayResult} from '../proxy/shared/relay.js';
import {renderMessagesStream} from '../proxy/shared/protocols/anthropic-messages.js';

const objects=wire=>wire.split('\n').filter(l=>l.startsWith('data: {')).map(l=>JSON.parse(l.slice(6)));
const chatStream = choices => new Response(choices.map(choice=>'data: '+JSON.stringify({choices:[choice]})+'\n\n').join('')+'data: [DONE]\n\n');
async function nativeCalls(choices){
 let wire='';
 const result={protocol:'chat',streaming:true,model:'test',response:chatStream(choices)};
 await relayResult(result,{stream:true},'chat',{writeHead(){},write(chunk){wire+=chunk;return true;},end(){}},undefined,()=>{});
 return objects(wire).flatMap(e=>e.choices[0]?.delta?.tool_calls||[]);
}
test('native Chat exposes message and legacy calls as standard indexed deltas',async()=>{
 const fn={name:'lookup',arguments:'{"q":1}'};
 for(const choice of [{delta:{tool_calls:[]},message:{tool_calls:[{id:'a',function:fn}]}},{message:{function_call:fn}},{delta:{function_call:fn}}]){
  const calls=await nativeCalls([{...choice,finish_reason:'tool_calls'}]);
  assert.equal(calls.length,1);
  assert.ok(calls[0].id);
  assert.deepEqual(calls[0],{id:choice.message?.tool_calls?'a':calls[0].id,type:'function',index:0,function:fn});
 }
});
test('native Chat assigns distinct indices to unindexed tool IDs across frames',async()=>{
 const fn={name:'lookup',arguments:'{"q":1}'};
 for(const part of ['message','delta']){
  const calls=await nativeCalls(['a','b'].map(id=>({[part]:{tool_calls:[{id,function:fn}]},finish_reason:id==='b'?'tool_calls':null})));
  assert.deepEqual(calls.map(t=>[t.index,t.id,t.function.arguments]),[[0,'a',fn.arguments],[1,'b',fn.arguments]]);
 }
});
test('Chat final messages supply only missing arguments by id or index for native and converted calls',async()=>{
 const fn={name:'lookup',arguments:'{"q":1}'};
 for(const [args,id] of [['','a'],['{"q":','a'],[fn.arguments,undefined]]){
  const delta={index:0,type:'function',id:'a',function:{name:'lookup',arguments:args}};
  const choices=[{delta:{tool_calls:[delta]}},{message:{tool_calls:[{id,function:fn}]},finish_reason:'tool_calls'}];
  const source=()=>events(chatStream(choices),'chat','test');
  const streamed=objects((await Array.fromAsync(renderResponsesStream(source(),'test'))).join('')).at(-1).response;
  for(const response of [streamed,await renderResponsesResponse(source(),'test')]){
   assert.deepEqual(response.output.map(c=>[c.call_id,c.name,c.arguments]),[['a',fn.name,fn.arguments]]);
  }
  const calls=await nativeCalls(choices);
  assert.deepEqual(calls[0],delta);
  assert.equal(calls.map(t=>t.function.arguments).join(''),fn.arguments);
  assert.equal(calls.filter(t=>t.function.name).length,1);
 }
});
test('Chat records only explicit finish reasons even when DONE is missing',async()=>{
 const run=async(response,trace)=>{
  for await(const e of events(response,'chat','test',info=>trace.observe(info)))trace.event(e);
 };
 const complete=new RequestTrace('/responses');
 await run(chatStream([{delta:{content:'ok'}}]),complete);
 assert.equal(complete.entry.outcome,'completed');
 assert.equal(complete.entry.finishReason,undefined);
 const interrupted=new RequestTrace('/responses');
 await assert.rejects(run(new Response('data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n'),interrupted),/提前结束/);
 assert.equal(interrupted.entry.outcome,'failed');
 assert.equal(interrupted.entry.finishReason,'tool_calls');
});
test('Chat full-message calls and fragmented legacy calls reach Responses with stable names and arguments',async()=>{
 const fn={name:'lookup',arguments:'{"q":1}'};
 for(const [choices,names] of [
  [[{delta:{tool_calls:[]},message:{tool_calls:[{id:'a',function:fn},{id:'b',function:{...fn,name:'next'}}]},finish_reason:'tool_calls'}],['lookup','next']],
  [[{message:{function_call:fn},finish_reason:'function_call'}],['lookup']],
  [[{delta:{tool_calls:[{id:'a',function:fn}]}},{message:{tool_calls:[{id:'a',function:fn}]},finish_reason:'tool_calls'}],['lookup']],
  [[{message:{tool_calls:[{id:'a',function:fn}]}},{message:{tool_calls:[{id:'b',function:fn}]},finish_reason:'tool_calls'}],['lookup','lookup']],
  [[{delta:{function_call:{name:'lookup',arguments:'{"q":'}}},{delta:{function_call:{arguments:'1}'}},finish_reason:'function_call'}],['lookup']],
 ]){
  const trace=new RequestTrace('/responses');
  const source=events(chatStream(choices),'chat','test',info=>trace.observe(info));
  const rows=objects((await Array.fromAsync(renderResponsesStream(source,'test'))).join(''));
  assert.equal(rows.at(-1).type,'response.completed');
  const calls=rows.at(-1).response.output;
  assert.deepEqual(calls.map(c=>c.name),names);
  assert(calls.every(c=>c.call_id&&c.type==='function_call'&&c.arguments===fn.arguments));
  assert.equal(new Set(calls.map(c=>c.call_id)).size,names.length);
  assert.equal(trace.entry.finishReason,choices.at(-1).finish_reason);
  assert.equal(trace.entry.outcome,'completed');
 }
});
test('declared Chat tools without a named call fail streamed and buffered Responses and retain the finish reason',async()=>{
 for(const delta of [{},{tool_calls:[{id:'bad',function:{name:' ',arguments:'{}'}}]}]){
  const trace=new RequestTrace('/responses');
  const stream=()=>events(chatStream([{delta:{content:'Checking'}},{delta,finish_reason:'tool_calls'}]),'chat','test',info=>trace.observe(info));
  const rows=objects((await Array.fromAsync(renderResponsesStream(stream(),'test'))).join(''));
  assert(!rows.some(e=>e.type==='response.completed'));
  assert.equal(rows.at(-1).type,'response.failed');
  assert.equal(rows.at(-1).response.error.code,'incomplete_tool_call');
  assert.equal(trace.entry.finishReason,'tool_calls');
  assert.equal(trace.entry.outcome,'failed');
  assert.equal(trace.entry.error.code,'incomplete_tool_call');
  await assert.rejects(renderResponsesResponse(stream(),'test'),{code:'incomplete_tool_call'});
 }
});
test('Responses never forwards a tool call with a blank id or a blank name',async()=>{
 async function* source(){
  yield {type:'tool_call',index:0,id:'',name:'read',argumentsDelta:'{"path":"a"}'};
  yield {type:'tool_call',index:1,id:'',name:'',argumentsDelta:'{"path":"b"}'};
  yield {type:'tool_call',index:2,name:'read',argumentsDelta:'{"path":"c"}'};
  yield {type:'finish',reason:'tool_calls'};
 }
 const rows=[];
 for await(const chunk of renderResponsesStream(source(),'test'))rows.push(...objects(chunk));
 const added=rows.filter(e=>e.type==='response.output_item.added'&&e.item.type==='function_call');
 assert.deepEqual(added.map(e=>e.item.name),['read','read']);
 assert.ok(added.every(e=>typeof e.item.call_id==='string'&&e.item.call_id.length>0));
 assert.equal(new Set(added.map(e=>e.item.call_id)).size,added.length);
 const done=rows.at(-1).response.output.filter(e=>e.type==='function_call');
 assert.deepEqual(done.map(e=>e.call_id),added.map(e=>e.item.call_id));
 assert.deepEqual(done.map(e=>e.arguments),['{"path":"a"}','{"path":"c"}']);
});
test('Responses tool arguments arrive before upstream completion, including interleaved calls',async()=>{
 let pulled=0;
 async function* source(){
  pulled++;yield{type:'reasoning',delta:'Plan'};
  pulled++;yield{type:'tool_call',index:3,id:'a',name:'read',argumentsDelta:'{"path":'};
  pulled++;yield{type:'tool_call',index:7,id:'b',name:'read',argumentsDelta:'{"path":"b"}'};
  pulled++;yield{type:'tool_call',index:3,argumentsDelta:'"a"}'};
  pulled++;yield{type:'text',delta:'Working'};
  pulled++;yield{type:'finish',reason:'tool_calls'};
 }
 const rows=[];
 for await(const chunk of renderResponsesStream(source(),'test'))for(const row of objects(chunk)){
  rows.push(row);
  if(row.type==='response.function_call_arguments.delta'&&row.delta==='{"path":')assert.equal(pulled,2);
 }
 const added=rows.filter(e=>e.type==='response.output_item.added');
 assert.deepEqual(added.map(e=>e.item.type),['reasoning','function_call','function_call','message']);
 const final=rows.at(-1).response;
 assert.deepEqual(final.output.map(i=>i.id),added.map(e=>e.item.id));
 assert.deepEqual(final.output.filter(i=>i.type==='function_call').map(i=>i.arguments),['{"path":"a"}','{"path":"b"}']);
 for(const e of rows.filter(e=>e.type==='response.output_item.done'))assert.equal(e.item.id,final.output[e.output_index].id);
});
test('Messages streams the active tool immediately and buffers an interleaved tool until its block opens',async()=>{
 let pulled=0;
 async function* source(){
  pulled++;yield{type:'tool_call',index:0,id:'a',name:'read',argumentsDelta:'{"path":'};
  pulled++;yield{type:'tool_call',index:1,id:'b',name:'read',argumentsDelta:'{"path":"b"}'};
  pulled++;yield{type:'tool_call',index:0,argumentsDelta:'"a"}'};
  pulled++;yield{type:'finish',reason:'tool_calls'};
 }
 const rows=[];
 for await(const chunk of renderMessagesStream(source(),'test'))for(const row of objects(chunk)){
  rows.push(row);
  if(row.index===0&&row.delta?.partial_json?.startsWith('{"path":'))assert.equal(pulled,1);
 }
 const open=new Set(),args=new Map();
 for(const e of rows){
  if(e.type==='content_block_start'){assert.equal(open.size,0);open.add(e.index);args.set(e.index,'');}
  if(e.type==='content_block_delta'){assert(open.has(e.index));args.set(e.index,args.get(e.index)+e.delta.partial_json);}
  if(e.type==='content_block_stop')assert(open.delete(e.index));
 }
 assert.equal(open.size,0);assert.deepEqual([...args.values()],['{"path":"a"}','{"path":"b"}']);
});
test('Responses reports output exhaustion as incomplete in the event and response body',async()=>{
 const rows=objects((await Array.fromAsync(renderResponsesStream([{type:'text',delta:'partial'},{type:'finish',reason:'length'}],'test'))).join(''));
 assert.equal(rows.at(-1).type,'response.incomplete');assert.equal(rows.at(-1).response.status,'incomplete');
 assert.deepEqual(rows.at(-1).response.incomplete_details,{reason:'max_output_tokens'});
});
test('stream decoding preserves reasoning aliases, thinking signatures and fragmented UTF-8',async()=>{
 const rows=[{choices:[{delta:{reasoning:'思考'},finish_reason:null}]},{choices:[{delta:{content:'答案'},finish_reason:'stop'}]}];
 const bytes=new TextEncoder().encode(rows.map(e=>'data: '+JSON.stringify(e)+'\r\n\r\n').join('')+'data: [DONE]\r\n\r\n');
 const response=new Response(new ReadableStream({start(c){for(const byte of bytes)c.enqueue(Uint8Array.of(byte));c.close();}}));
 const out=await Array.fromAsync(events(response,'chat','test'));
 assert.equal(out.find(e=>e.type==='reasoning')?.delta,'思考');assert.equal(out.find(e=>e.type==='text').delta,'答案');
 const native=[{type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}},{type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'summary'}},{type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'op'}},{type:'content_block_delta',index:0,delta:{type:'signature_delta',signature:'aque'}},{type:'content_block_stop',index:0},{type:'message_stop'}];
 const thoughts=await Array.fromAsync(events(new Response(native.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')),'messages','test'));
 assert.deepEqual(thoughts.find(e=>e.type==='reasoning_signature'),{type:'reasoning_signature',signature:'opaque'});
});
test('Responses keeps thinking segments emitted between text and tool calls',async()=>{
 const source=[{type:'reasoning',delta:'first'},{type:'text',delta:'Checking'},{type:'reasoning',delta:'second'},{type:'tool_call',index:0,id:'call',name:'read',argumentsDelta:'{}'},{type:'reasoning',delta:'third'},{type:'finish',reason:'tool_calls'}];
 const rows=objects((await Array.fromAsync(renderResponsesStream(source,'test'))).join(''));
 assert.deepEqual(rows.filter(e=>e.type==='response.reasoning_summary_text.delta').map(e=>e.delta),['first','second','third']);
 assert.deepEqual(rows.at(-1).response.output.filter(e=>e.type==='reasoning').map(e=>e.summary[0].text),['first','second','third']);
});
