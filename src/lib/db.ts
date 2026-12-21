import { Env, Conversation, now, uuid } from "./types";

export async function getConversation(env: Env, convId: string): Promise<Conversation | null> {
  return await env.DB.prepare("SELECT * FROM conversations WHERE id = ?").bind(convId).first<Conversation>();
}

/** Returns the conversation only if it belongs to `userId`. */
export async function getOwnedConversation(env: Env, convId: string, userId: number): Promise<Conversation | null> {
  return await env.DB.prepare("SELECT * FROM conversations WHERE id = ? AND user_id = ?")
    .bind(convId, userId)
    .first<Conversation>();
}

export async function createConversation(env: Env, userId: number, title: string, modelId?: string | null): Promise<Conversation> {
  const ts = now();
  const conv: Conversation = {
    id: uuid(),
    user_id: userId,
    title: title.slice(0, 80),
    model_id: modelId || null,
    meta: "{}",
    created_at: ts,
    updated_at: ts,
  };
  await env.DB.prepare(
    `INSERT INTO conversations (id, user_id, title, model_id, meta, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(conv.id, conv.user_id, conv.title, conv.model_id, conv.meta, conv.created_at, conv.updated_at).run();
  return conv;
}

export async function touchConversation(env: Env, convId: string): Promise<void> {
  await env.DB.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(now(), convId).run();
}

export async function setConversationTitle(env: Env, convId: string, title: string): Promise<void> {
  await env.DB.prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?")
    .bind(title.slice(0, 200), now(), convId).run();
}

export async function deleteConversation(env: Env, convId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM chat_nodes WHERE conv_id = ?").bind(convId),
    env.DB.prepare("DELETE FROM conversations WHERE id = ?").bind(convId),
  ]);
}
