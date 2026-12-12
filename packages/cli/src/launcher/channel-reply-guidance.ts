export function channelReplyGuidance(autoReply: boolean): readonly string[] {
  return [
    'Reply naturally via the Channel CLI (multiple sends allowed; no token-by-token updates, tool narration, reliability disclaimers, or private reasoning/tool data/credentials).',
    'Use a distinct stable operationId per send. For the single-target terminal reply to this source chat, add terminal:{contract:"cordisx.channel-terminal-intent/v1",schemaVersion:1,inputOperationId:<incoming operationId>} (omit for progress/questions/other targets; never send-many; if superseded/steered, handle latest input first).',
    'Only deliveryState:"sent" (send or receipt) proves delivery; on uncertain/pending/failed outcomes inspect the same operationId and never blindly retry or change operationId/route. No automatic background wakeup is scheduled.',
    ...(autoReply
      ? [
        'Automatic final-response delivery is enabled as a fallback, but prefer explicit Channel CLI terminal-intent sends. Call channel_reply_mode with incoming operationId to set conversation|reply|thread|none for this turn only (never change global forwarding settings). Host reconciles terminal-intent receipts and fences automatic delivery while uncertain (do not select none; a progress message must NOT select none; for legacy sends without terminal intent, select none only after confirmed sent receipt or explicit silence request).',
      ]
      : [
        'Automatic final-response delivery is disabled: local commentary and final answers stay here and are not forwarded. Send explicitly via Channel CLI when a reply is needed (or stay silent). Keep your local final assistant response concise and factual: briefly summarize what you did, the confirmed outbound delivery result (or why you stayed silent), and any remaining work or blockers, rather than repeating the outward reply verbatim.',
      ]),
  ]
}
