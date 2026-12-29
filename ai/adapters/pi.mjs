import { piEfforts, isPiModel } from '../../core/ai-backends.js';
import { PiRPC, executable } from './process.mjs';
import { quickInstructions } from '../quick.mjs';

const isolated = ['--mode', 'rpc', '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files'];
const modelId = model => `${model.provider}/${model.id}`;

export async function discover(settings, cwd, signal) {
  const bin = executable(settings.path);
  const rpc = new PiRPC(bin, isolated, cwd);
  const abort = () => { void rpc.close(); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    const [available, state] = await Promise.all([rpc.call('get_available_models'), rpc.call('get_state')]);
    return { path: bin, defaultModel: state.model ? modelId(state.model) : '', models: available.models.map(model => ({
      id: modelId(model), name: `${model.name || model.id} · ${model.provider}`,
      efforts: model.reasoning ? piEfforts.filter(level => {
        const mapped = model.thinkingLevelMap?.[level];
        return mapped !== null && (mapped !== undefined || !['xhigh', 'max'].includes(level));
      }) : ['off'],
      maxInputTokens: model.contextWindow, maxOutputTokens: model.maxTokens,
    })) };
  } finally { signal?.removeEventListener('abort', abort); await rpc.close(); }
}

export async function run({ config, cwd, text, images = [], emit, signal }) {
  if (!isPiModel(config?.model)) throw new Error('Pi 模型需要包含 provider/id，请重新检测模型');
  const rpc = new PiRPC(executable(config.path), [...isolated, '--system-prompt', quickInstructions], cwd);
  const done = Promise.withResolvers(); done.promise.catch(() => {});
  let failure;
  rpc.onExit = error => done.reject(failure || error);
  const abort = () => { rpc.send({ type: 'abort' }); void rpc.close(); done.reject(new Error('已取消')); };
  signal.addEventListener('abort', abort, { once: true });
  rpc.onMessage = event => {
    const method = event.type;
    if (method === 'auto_retry_start') emit({ type: 'activity', text: `模型请求失败，Pi 将重试（${event.attempt}/${event.maxAttempts}），等待 ${Math.ceil((event.delayMs || 0)/1000)} 秒` });
    if (method === 'auto_retry_end') emit({ type: 'activity', text: event.success ? '正在接收模型响应…' : '模型重试已结束' });
    if (method === 'agent_start') emit({ type: 'activity', text: '正在等待模型响应…' });
    if (method === 'message_start' && event.message?.role === 'assistant') failure = null;
    if (method === 'extension_ui_request') {
      rpc.send({ type: 'extension_ui_response', id: event.id, ...(event.method === 'confirm' ? { confirmed: false } : { cancelled: true }) });
    }
    if (method === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update?.type === 'thinking_start') emit({ type: 'activity', text: '正在思考…' });
      if (update?.type === 'thinking_delta') emit({ type: 'thinking', text: update.delta });
      if (update?.type === 'text_delta') emit({ type: 'delta', text: update.delta });
    }
    if (method === 'message_end' && event.message?.role === 'assistant' && ['error', 'aborted'].includes(event.message.stopReason)) {
      failure = new Error(event.message.errorMessage || 'Pi 请求失败');
    }
    if (method === 'agent_settled') failure || event.aborted ? done.reject(failure || new Error('Pi 请求已中断')) : done.resolve();
  };
  try {
    if (signal.aborted) throw new Error('已取消');
    const slash = config.model.indexOf('/');
    await rpc.call('set_model', { provider: config.model.slice(0, slash), modelId: config.model.slice(slash + 1) });
    if (config.effort) {
      const supported = await rpc.call('get_available_thinking_levels');
      if (!supported.levels.includes(config.effort)) throw new Error('Pi 当前模型不支持所选思考强度，请重新设置');
      await rpc.call('set_thinking_level', { level: config.effort });
    }
    if (signal.aborted) throw new Error('已取消');
    const accepted = await rpc.call('prompt', { message: text, ...(images.length ? { images: images.map(image => ({ type: 'image', ...image })) } : {}) });
    if (accepted?.disposition === 'handled') throw new Error('Pi 未启动临时问答');
    await done.promise;
  } finally { signal.removeEventListener('abort', abort); rpc.onExit = null; await rpc.close(); }
}
