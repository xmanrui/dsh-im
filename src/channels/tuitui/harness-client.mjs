import { HarnessClient } from '../shared/harness-client.mjs';

export class TuituiHarnessClient extends HarnessClient {
  constructor(options) {
    super({
      ...options,
      rpcIdPrefix: 'tuitui',
      logPrefix: 'dsh-tuitui',
    });
  }
}
