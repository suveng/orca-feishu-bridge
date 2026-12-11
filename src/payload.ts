/**
 * The webhook body the Orca automation receives. Keys match the README prompt
 * template and the automation's `pick=body.…` list.
 */

/** One downloaded attachment; `path` is absolute so the run can read it directly. */
export type BridgeAttachment = {
  /** `zip` stays zipped on purpose: the agent unpacks what it needs. */
  kind: "image" | "file" | "zip";
  path: string;
  /** Original file name (images get `image-<n>.<ext>`, Feishu image_key has none). */
  name: string;
  /** Size on disk, for the agent's own budgeting. */
  bytes: number;
};

export type MentionPayload = {
  chat_id: string;
  /** The message that @mentioned the bot: replies go back to this id. */
  message_id: string;
  /** Thread key: root_id, else parent_id, else the message id; used for folding. */
  root_id: string;
  sender_name: string;
  sender_open_id: string;
  chat_type: "group" | "p2p";
  text: string;
  /**
   * Plain text of the message this one quotes (replies/threads), capped like the
   * pi version. Absent when the message quotes nothing.
   */
  quote?: string;
  /** Downloaded attachments, current message first, then the quoted message's. */
  attachments?: BridgeAttachment[];
  /**
   * Only on the synthetic `/new` payload: the owner asked for a new
   * conversation. The run executes the prompt's rotate branch (README §4)
   * instead of answering `text` as a question; `text` carries the rotate
   * instructions plus ORCA_BOT_NAME / ORCA_MENTION_AUTOMATION_ID.
   */
  rotate?: true;
  /**
   * Only on the synthetic 新建一条 payload (session routing, README §3.6):
   * the owner asked for a fresh Orca chat BOUND to one Feishu conversation.
   * The run executes the prompt's new_session branch: create the chat, read
   * its id back, POST /session/bind with bind_key. The @mention automation is
   * NOT repointed (that is /new's rotate branch).
   */
  new_session?: true;
  /** The conversation key (session-bindings.ts) the new chat must bind to. */
  bind_key?: string;
};
