const MAX_AUDIT_REASON = 512;

/**
 * An audit log reason as it is sent to Discord: cut so that its URL-encoded form is at most 512 characters, never inside
 * a character (docs.discord.com/developers/resources/audit-log#audit-log-entry-object). The bot also compares a ban's
 * reason with it (docs/contracts/moderation.md, "Which ban is lifted").
 */
export function auditReason(text: string): string {
  let length = 0;
  let cut = '';
  // A lone surrogate cannot be encoded.
  for (const character of text.replace(/\p{Surrogate}/gu, '\uFFFD')) {
    length += encodeURIComponent(character).length;
    if (length > MAX_AUDIT_REASON) break;
    cut += character;
  }
  // A cut may end in a space, which Discord may not keep, and the bot compares what comes back.
  return cut.trimEnd();
}
