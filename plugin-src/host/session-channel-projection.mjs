import {
  SESSION_CHANNEL_LABELS as CHANNEL_LABELS, SESSION_CHANNEL_PROJECTION,
} from '../../src/channels/shared/session-channel-labels.mjs';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// HarnessClient uses these ids for prompts and steering, independently of
// context enhancement. Read the durable source, never the message's text.
const IM_RPC_ID = new RegExp(`^(${Object.keys(CHANNEL_LABELS).join('|')})-(?:steer-)?${UUID}$`, 'u');
const LEGACY_SESSION_ID = new RegExp(`^(${Object.keys(CHANNEL_LABELS).join('|')})-.+`, 'u');

// DSH validates both restored checkpoints and outbound projection values
// through parse(). Never publish message contents, RPC ids or bot identities.
const channelSchema = {
  parse(channel) {
    if (channel === null || (typeof channel === 'string' && Object.hasOwn(CHANNEL_LABELS, channel))) return channel;
    throw new TypeError('Invalid IM session channel');
  },
};

export const sessionChannelProjection = {
  key: SESSION_CHANNEL_PROJECTION,
  stateVersion: 1,
  stateSchema: {
    parse(state) {
      if (state?.from !== null && (!Number.isSafeInteger(state?.from) || state.from < 0)) {
        throw new TypeError('Invalid IM session event offset');
      }
      return { from: state.from, channel: channelSchema.parse(state.channel) };
    },
  },
  init(header, inheritedEventCount) {
    // Never label a Web fork from the parent's id or inherited prompts.
    const from = Number.isSafeInteger(inheritedEventCount)
      ? inheritedEventCount : header.parentSession ? null : 0;
    const channel = header.parentSession ? null : LEGACY_SESSION_ID.exec(header.id)?.[1] ?? null;
    return { from, channel };
  },
  apply(state, event) {
    if (state.from === null || event.seq < state.from || event.type !== 'user/message'
      || event.data?.source?.kind !== 'user') return state;
    const channel = IM_RPC_ID.exec(event.data.source.rpcId)?.[1];
    // The first own IM prompt wins over a legacy id and later rebindings.
    return channel ? { from: null, channel } : state;
  },
  wire: { viewSchema: channelSchema, view: (state) => state.channel },
};
