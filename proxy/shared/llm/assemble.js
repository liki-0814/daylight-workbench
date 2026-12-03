import { mergeUsage } from "./usage.js";
import { LLMError, resolveFinishReason } from "./canonical.js";
// Some upstreams stream tool calls with an empty id or an empty name. Both poison the client:
// an id-less call leaves an empty segment in the ids clients persist, and a name-less call can
// never be dispatched. Treat blanks as absent and substitute a positional id, deterministic so
// the streaming item and the completed response body describe the same call.
const blank = (value)=>typeof value !== "string" || value.trim().length === 0;
export class ToolCallAccumulator {
    calls = [];
    currentByIndex = new Map();
    occurrences = new Map();
    add(index, id, name, argsDelta) {
        const callId = blank(id) ? undefined : id;
        const callName = blank(name) ? undefined : name;
        let pos = this.currentByIndex.get(index);
        const existing = pos !== undefined ? this.calls[pos] : undefined;
        // A call that changes identity mid-stream restarts the slot; an id we substituted for a
        // call whose real id arrives in a later chunk does not.
        const restart = existing !== undefined && (callId !== undefined && !existing.substituted && callId !== existing.id || callName !== undefined && existing.name !== undefined && callName !== existing.name);
        if (existing === undefined || restart) {
            const occurrence = this.occurrences.get(index) ?? 0;
            this.occurrences.set(index, occurrence + 1);
            pos = this.calls.push({
                id: callId ?? `call_${index}_${occurrence}`,
                name: callName,
                substituted: callId === undefined,
                args: ""
            }) - 1;
            this.currentByIndex.set(index, pos);
        }
        const slot = this.calls[this.currentByIndex.get(index)];
        if (callId !== undefined) {
            slot.id = callId;
            slot.substituted = false;
        }
        if (callName !== undefined) slot.name = callName;
        slot.args += argsDelta;
        return slot;
    }
    build() {
        return this.calls.filter((s)=>s.name !== undefined).map((s)=>({
                id: s.id,
                name: s.name,
                arguments: s.args
            }));
    }
    get size() {
        return this.calls.length;
    }
}
export class ResponseAssembler {
    model;
    text = "";
    reasoning = "";
    thinkingBlocks = [];
    currentThought;
    tools = new ToolCallAccumulator();
    usage;
    finishReason;
    errored;
    constructor(model){
        this.model = model;
    }
    push(event) {
        switch(event.type){
            case "text":
                this.currentThought = undefined;
                this.text += event.delta;
                break;
            case "reasoning":
                this.reasoning += event.delta;
                if (!this.currentThought) { this.currentThought = { text: '' }; this.thinkingBlocks.push(this.currentThought); }
                this.currentThought.text += event.delta;
                break;
            case "reasoning_signature":
                if (this.currentThought) { this.currentThought.signature = (this.currentThought.signature || '') + event.signature; this.currentThought = undefined; }
                break;
            case "tool_call":
                this.currentThought = undefined;
                this.tools.add(event.index, event.id, event.name, event.argumentsDelta);
                break;
            case "usage":
                this.usage = mergeUsage(this.usage, event.usage);
                break;
            case "finish":
                this.finishReason ??= event.reason;
                break;
            case "error":
                this.errored = {
                    message: event.message,
                    code: event.code
                };
                break;
        }
    }
    build() {
        if (this.errored) throw new LLMError(this.errored.message, this.errored.code);
        const toolCalls = this.tools.build();
        return {
            model: this.model,
            content: this.text,
            reasoning: this.reasoning || undefined,
            thinkingBlocks: this.thinkingBlocks,
            toolCalls,
            finishReason: resolveFinishReason(this.finishReason, toolCalls.length > 0),
            usage: this.usage
        };
    }
}
