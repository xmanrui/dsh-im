import { ConversationStateStore } from '../shared/conversation-state-store.mjs';

// Remember only the identities of frames issued by this bot. A restart must
// preserve who can check a frame without keeping answers in the state file.
const MAX_CHECK_FRAMES = 256;

export class TelegramStateStore extends ConversationStateStore {
  #checkFrames() {
    const frames = this.extensionState().telegramCheckFrames;
    return Array.isArray(frames) ? frames.slice(-MAX_CHECK_FRAMES) : [];
  }

  async rememberCheckFrame({ key, messageId, senderId, promptRpcId }) {
    const frames = this.#checkFrames().filter((frame) =>
      frame?.key !== key || frame.messageId !== messageId);
    frames.push({ key, messageId, senderId, promptRpcId });
    this.extensionState().telegramCheckFrames = frames.slice(-MAX_CHECK_FRAMES);
    await this.persist();
  }

  hasCheckFrame({ key, messageId, senderId, promptRpcId }) {
    return this.#checkFrames().some((frame) => frame?.key === key
      && frame.messageId === messageId && frame.senderId === senderId
      && frame.promptRpcId === promptRpcId);
  }

  async forgetCheckFrame({ key, messageId, promptRpcId }) {
    this.extensionState().telegramCheckFrames = this.#checkFrames().filter((frame) =>
      frame?.key !== key || frame.messageId !== messageId || frame.promptRpcId !== promptRpcId);
    await this.persist();
  }
}
