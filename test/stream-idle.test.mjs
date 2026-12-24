import test from 'node:test';
import assert from 'node:assert/strict';
import { readWithIdle } from '../proxy/shared/protocol.js';
import { headerDeadline } from '../proxy/shared/header-deadline.js';
import { QoderProvider, loadConfig } from '../proxy/qoder/provider.js';
import { AgyProvider } from '../proxy/agy/provider.js';

function hangingReader() {
  return new ReadableStream({ start() {} }).getReader();
}

test('an abandoned upstream read does not become an unhandled rejection', async () => {
  const errors = [];
  const onRejection = error => errors.push(error);
  process.on('unhandledRejection', onRejection);
  try {
    const reader = hangingReader();
    const read = readWithIdle(reader, 30, '上游响应空闲超时');
    read.cancel();
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(errors.length, 0);
    await reader.cancel().catch(() => {});
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('a header deadline ends a silent connect and leaves a started response alone', async () => {
  const silent = headerDeadline(undefined, 20);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(silent.signal.aborted, true);
  assert.equal(silent.signal.reason?.name, 'TimeoutError');
  const started = headerDeadline(undefined, 20);
  started.settle();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(started.signal.aborted, false);
});

test('waiting on an idle upstream read still fails', async () => {
  const reader = hangingReader();
  await assert.rejects(readWithIdle(reader, 20, '上游响应空闲超时'), error => error.code === 'idle_timeout');
  await reader.cancel().catch(() => {});
});

for (const source of ['qoder','agy']) test(`${source} streams beyond five minutes but cancels after five idle minutes`, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  let controller, cancelled = false;
  const upstream = async () => new Response(new ReadableStream({
    start(c) { controller = c; }, cancel() { cancelled = true; },
  }));
  const models = [{id:'fixture',enabled:true,upstreamId:'fixture',reasoningEfforts:[],contextWindows:[]}];
  let provider;
  if (source === 'qoder') {
    provider = new QoderProvider(loadConfig('/tmp/unused',{}),{signedInference:upstream},{});
    provider.ready = async () => ({id:'fixture',credential:{}});
    provider.catalog = async () => ({models,settings:{context:{}}});
  } else {
    provider = new AgyProvider({dataDir:'/tmp/unused',auth:{token:async ()=>'fixture'},fetchImpl:upstream});
    provider.listModels = async () => models;
    provider.catalogCache.value = {project:'fixture'};
  }
  t.after(()=>provider.close());
  const result = await provider.execute({protocol:'chat',raw:{model:'fixture',messages:[{role:'user',content:'hi'}]}});
  assert.equal(result.headerTimeoutOnly,true);
  const chunk = source==='qoder' ? {choices:[{delta:{content:'ok'}}]} : {candidates:[{content:{parts:[{text:'ok'}]}}]};
  for(let i=0;i<2;i++){
    const reading = result.events.next();
    await new Promise(setImmediate);
    t.mock.timers.tick(200_000);
    controller.enqueue(Buffer.from('data: '+JSON.stringify(chunk)+'\n\n'));
    assert.equal((await reading).value.delta,'ok');
  }
  const idle = result.events.next().then(step=>step.value, error=>error);
  await new Promise(setImmediate);
  t.mock.timers.tick(300_000);
  assert.equal((await idle).code,'idle_timeout');
  assert(cancelled);
});
