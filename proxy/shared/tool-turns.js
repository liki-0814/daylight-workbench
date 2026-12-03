// A tool batch is atomic in message protocols, even when results complete out of order.
// Keep results in arrival order and attachments associated with their original call IDs.
export const MISSING_TOOL_RESULT = '[Daylight: 该工具调用没有返回结果，历史已按缺失处理]';

const failMessage = '工具调用与结果不完整、重复或顺序不匹配；请修复历史后重试';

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
// replayed event can leave orphan, duplicated or late tool results. Rejecting the whole
// request makes such a conversation permanently unusable, so repair it into valid turns:
// results are pulled back to the call they belong to, duplicates/unknown results are dropped,
// and calls that never got a result keep an explicit missing-result placeholder.
export function repairToolTurns(messages) {
  const turns = [], owner = new Set(), dropped = [], filled = [];
  for (const message of messages) {
    if (message.role === 'tool') continue;
    const callIds = (message.toolCalls || []).filter((call) => {
      if (typeof call.id !== 'string' || !call.id) return false;
      if (owner.has(call.id)) { dropped.push({ reason: 'duplicate_call', callId: call.id }); return false; }
      owner.add(call.id);
      return true;
    });
    const kept = { ...message };
    if (message.toolCalls) {
      if (callIds.length) kept.toolCalls = callIds; else delete kept.toolCalls;
    }
    turns.push({ message: kept, results: [], pending: new Set(callIds.map((call) => call.id)) });
  }
  for (const message of messages) {
    if (message.role !== 'tool') continue;
    const turn = turns.find((t) => t.pending.has(message.toolCallId));
    if (!turn) { dropped.push({ reason: 'orphan_result', callId: message.toolCallId }); continue; }
    turn.pending.delete(message.toolCallId);
    turn.results.push(message);
  }
  for (const turn of turns) {
    for (const callId of turn.pending) {
      turn.results.push({ role: 'tool', toolCallId: callId, content: MISSING_TOOL_RESULT });
      filled.push(callId);
    }
    turn.pending = undefined;
  }
  const repaired = dropped.length || filled.length ? { dropped, filled } : null;
  return { turns, repaired };
}
