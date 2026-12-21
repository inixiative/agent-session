/**
 * Whether an assistant frame opens a message this owner has not counted yet. The CLI emits one
 * frame per content block and repeats the message's whole usage on each, so usage is added only
 * on the frame that starts a message.
 */
export function startsNewMessage(
  owner: { usageMessageId?: string },
  message: Record<string, unknown> | undefined,
): boolean {
  const id = message?.id;
  if (typeof id !== 'string') return true;
  if (owner.usageMessageId === id) return false;
  owner.usageMessageId = id;
  return true;
}
