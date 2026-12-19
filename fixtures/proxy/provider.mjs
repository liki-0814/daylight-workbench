import { decodeRequest } from '../../proxy/shared/protocol.js';

export const eventExecution = generate => ({ raw, protocol }, context) => ({
  kind: 'events', events: generate(decodeRequest(raw, protocol), context),
});
