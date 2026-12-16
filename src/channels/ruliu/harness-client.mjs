import { HarnessClient } from '../shared/harness-client.mjs';

export class RuliuHarnessClient extends HarnessClient {
  constructor(options) {
    super({ ...options, rpcIdPrefix: 'ruliu', logPrefix: 'dsh-ruliu' });
  }
}
