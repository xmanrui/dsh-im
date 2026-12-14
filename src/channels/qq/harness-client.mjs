import { HarnessClient } from '../shared/harness-client.mjs';

export class QqHarnessClient extends HarnessClient {
  constructor(options) {
    super({
      ...options,
      rpcIdPrefix: 'qq',
      logPrefix: 'dsh-qq',
    });
    const host = options?.baseUrl ? null : options?.apiProxy;
    if (typeof host?.hasPendingQuestion === 'function') {
      this.hasPendingQuestion = sessionId => host.hasPendingQuestion(sessionId) === true;
    }
  }
}
