import { TextHarnessBridge, createTextBridgeStatus } from '../shared/text-harness-bridge.mjs';

export const RULIU_DESCRIPTOR = Object.freeze({
  key: 'ruliu',
  label: '如流',
  connectionLabel: ' 开放平台连接',
});

export class RuliuHarnessBridge extends TextHarnessBridge {
  constructor(options) {
    super({ ...options, descriptor: RULIU_DESCRIPTOR });
  }
}

export { createTextBridgeStatus as createRuliuBridgeStatus };
