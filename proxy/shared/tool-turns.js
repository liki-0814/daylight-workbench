// A tool batch is atomic in message protocols, even when results complete out of order.
// Keep results in arrival order and attachments associated with their original call IDs.
export const MISSING_TOOL_RESULT = '[Daylight: 该工具调用没有返回结果，历史已按缺失处理]';

const failMessage = '工具调用与结果不完整、重复或顺序不匹配；请修复历史后重试';
const blank = value => typeof value !== 'string' || value.trim().length === 0;

export function toolTurns(messages, param) {
  const turns = [], seen = new Set();
  const fail = () => { throw Object.assign(new Error(failMessage), {
    status: 400, code: 'invalid_tool_sequence', param, retryable: false,
  }); };
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'tool') fail();
    const turn = { message, results: [] };
    turns.push(turn);
    if (!message.toolCalls?.length) continue;
    if (message.role !== 'assistant') fail();
    const pending = new Set();
    for (const call of message.toolCalls) {
      if (typeof call.id !== 'string' || !call.id || seen.has(call.id)) fail();
      pending.add(call.id); seen.add(call.id);
    }
    while (pending.size) {
      const result = messages[++i];
      if (!result || result.role !== 'tool' || !pending.delete(result.toolCallId)) fail();
      turn.results.push(result);
    }
  }
  return turns;
}

// Client histories outlive their own bugs: an interrupted turn, a compacted session or a
// replayed event can leave an orphan, duplicated or late result, and some upstreams emit tool
// calls whose id or name never arrived, so the client replays an empty id that collides with
// itself. Rejecting the whole request strands that conversation permanently, so repair it
// into valid turns: results are pulled back to the call they belong to, colliding ids get
// unique substitutes paired with their results in declaration order, unnamed calls cannot be
// dispatched by any upstream and go together with their results, and calls that never got a
// result keep an explicit missing-result placeholder.
let substituted = 0;
const substituteId = () => `call_daylight_${(++substituted).toString(36)}_${Date.now().toString(36)}`;

export function repairToolTurns(messages) {
  const turns = [], dropped = [], filled = [], renamed = [];
  const declared = new Set(), pending = new Map(), byOriginal = new Map();
  const queued = (original, id) => {
    const key = blank(original) ? '' : original;
    if (!byOriginal.has(key)) byOriginal.set(key, []);
    byOriginal.get(key).push(id);
  };
  for (const message of messages) {
    if (message.role === 'tool') continue;
    const kept = { ...message };
    if (message.toolCalls) {
      const calls = [];
      for (const call of message.toolCalls) {
        // An unnamed call cannot be dispatched and every upstream rejects it; its result has
        // nowhere to attach, so drop the pair instead of the conversation.
        if (blank(call.name)) { dropped.push({ reason: 'unnamed_call', callId: call.id }); continue; }
        let id = call.id;
        if (blank(id)) {
          // Two different calls can share an id only because the upstream never filled it in;
          // give each a unique one and keep them paired with their results in order.
          const previous = id;
          id = substituteId();
          queued(previous, id);
          renamed.push({ from: previous, to: id });
        } else if (declared.has(id)) {
          // The same call id twice is the same call replayed; keep one batch entry.
          dropped.push({ reason: 'duplicate_call', callId: id });
          continue;
        }
        declared.add(id);
        calls.push(id === call.id ? call : { ...call, id });
      }
      if (calls.length) kept.toolCalls = calls; else delete kept.toolCalls;
    }
    const turn = { message: kept, results: [] };
    for (const call of kept.toolCalls || []) pending.set(call.id, turn);
    turns.push(turn);
  }
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    // Results normally name their call. A result carrying the blank or duplicated id the
    // upstream really sent pairs with that call's substitute in declaration order.
    let callId = message.toolCallId, turn = pending.get(callId);
    if (!turn) {
      callId = (byOriginal.get(blank(message.toolCallId) ? '' : message.toolCallId) || []).find(id => pending.has(id));
      turn = callId === undefined ? undefined : pending.get(callId);
    }
    if (!turn) { dropped.push({ reason: 'orphan_result', callId: message.toolCallId }); continue; }
    pending.delete(callId);
    turn.results.push(callId === message.toolCallId ? message : { ...message, toolCallId: callId });
  }
  for (const turn of turns) for (const call of turn.message.toolCalls || []) if (!turn.results.some(result => result.toolCallId === call.id)) {
    turn.results.push({ role: 'tool', toolCallId: call.id, content: MISSING_TOOL_RESULT });
    filled.push(call.id);
  }
  const repaired = dropped.length || filled.length || renamed.length ? { dropped, filled, renamed } : null;
  return { turns, repaired };
}
