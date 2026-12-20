"use client";

import { useEffect, useMemo, useState } from "react";
import { useArenaStream } from "../hooks/useArenaStream";
import { getAuthHeaders } from "@/shared/lib/session/sessionClient";

type ChatMessage = {
  id: string;
  userId: string;
  content: string;
  messageType: "chat" | "reaction";
  createdAt: string;
};

type Props = {
  arenaId: string;
  currentUserId?: string | null;
  isSpectator?: boolean; // read-only mode for spectators
};

/**
 * Arena chat panel with stream-driven updates and keyset pagination.
 * Shows Retry-After cooldown when the API returns CHAT_RATE_LIMITED.
 * Spectators cannot send messages.
 */
export function ArenaChatPanel({ arenaId, currentUserId, isSpectator }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(null);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const { latestEvent } = useArenaStream(arenaId);

  // Update cooldown counter only when active
  useEffect(() => {
    if (!cooldownUntil) return;

    const now = Date.now();
    const remaining = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));
    setCooldownSeconds(remaining);

    if (remaining <= 0) {
      setCooldownUntil(null);
      return;
    }

    const timer = setTimeout(() => {
      const updated = Math.max(
        0,
        Math.ceil((cooldownUntil - Date.now()) / 1000),
      );
      setCooldownSeconds(updated);
      if (updated <= 0) setCooldownUntil(null);
    }, 1000);

    return () => clearTimeout(timer);
  }, [cooldownUntil]);

  // Handle stream events: chat messages, deletions, settings
  useEffect(() => {
    if (!latestEvent) return;

    if (latestEvent.type === "chat.message") {
      const payload = latestEvent.payload as any;
      const newMessage: ChatMessage = {
        id: payload.id,
        userId: payload.userId,
        content: payload.content,
        messageType: payload.messageType || "chat",
        createdAt: payload.createdAt,
      };
      setMessages((prev) => {
        // Deduplicate by message id
        if (prev.some((m) => m.id === newMessage.id)) return prev;
        return [newMessage, ...prev];
      });
    }

    if (latestEvent.type === "chat.removed") {
      const payload = latestEvent.payload as any;
      setMessages((prev) => prev.filter((m) => m.id !== payload.messageId));
    }

    if (latestEvent.type === "chat.settings") {
      // Handle moderation settings if needed
    }
  }, [latestEvent]);

  async function loadMessages(cursor?: string) {
    try {
      const params = new URLSearchParams({ limit: "50" });
      if (cursor) params.set("before", cursor);

      const res = await fetch(`/api/arenas/${arenaId}/messages?${params}`, {
        headers: await getAuthHeaders(),
      });

      if (!res.ok) return;
      const data = (await res.json()) as { messages?: ChatMessage[] };
      setMessages(data.messages ?? []);
    } catch (err) {
      console.error("Failed to load messages", err);
    }
  }

  async function loadMore(cursor?: string) {
    if (!cursor) return;
    try {
      const params = new URLSearchParams({ limit: "50", before: cursor });
      const res = await fetch(`/api/arenas/${arenaId}/messages?${params}`, {
        headers: await getAuthHeaders(),
      });

      if (!res.ok) return;
      const data = (await res.json()) as { messages?: ChatMessage[] };
      setMessages((prev) => [...prev, ...(data.messages ?? [])]);
    } catch (err) {
      console.error("Failed to load more messages", err);
    }
  }

  useEffect(() => {
    void loadMessages();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arenaId]);

  async function send() {
    if (!text.trim() || cooldownSeconds > 0 || isSpectator) return;
    setLoading(true);
    setError(null);
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/arenas/${arenaId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ content: text.trim(), messageType: "chat" }),
      });

      if (res.status === 429) {
        const retryAfterHeader = res.headers.get("Retry-After");
        const body = (await res.json().catch(() => null)) as any;
        const retryAfter = Number(
          retryAfterHeader ?? body?.error?.retryAfterSeconds ?? 1,
        );
        setCooldownUntil(Date.now() + Math.max(1, retryAfter) * 1000);
        setError(`Cooldown active. Try again in ${Math.max(1, retryAfter)}s.`);
        return;
      }

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as any;
        setError(body?.error?.message ?? "Failed to send message.");
        return;
      }

      setText("");
    } finally {
      setLoading(false);
    }
  }

  const lastMessage = messages[messages.length - 1];

  return (
    <div className="rounded-md border border-white/10 bg-black/20 p-3">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold">Arena chat</h3>
        {cooldownSeconds > 0 && (
          <span className="text-xs text-amber-300" aria-live="polite">
            Cooldown: {cooldownSeconds}s
          </span>
        )}
      </div>

      <div className="mb-3 max-h-56 space-y-2 overflow-y-auto text-sm">
        {messages.length === 0 ? (
          <p className="text-white/50">No messages yet.</p>
        ) : (
          messages.map((m) => (
            <div key={m.id} className="rounded bg-white/5 px-2 py-1">
              <span className="mr-2 text-xs text-white/50">
                {m.userId === currentUserId ? "You" : m.userId.slice(0, 6)}
              </span>
              <span>{m.content}</span>
            </div>
          ))
        )}
      </div>

      {lastMessage && (
        <button
          type="button"
          onClick={() => void loadMore(lastMessage.createdAt)}
          className="mb-2 text-xs text-blue-300 hover:underline"
        >
          Load earlier messages
        </button>
      )}

      {error && (
        <p className="mb-2 text-xs text-red-300" role="status">
          {error}
        </p>
      )}

      {isSpectator ? (
        <p className="text-xs text-white/40 italic">
          Spectators cannot send messages.
        </p>
      ) : (
        <div className="flex gap-2">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={200}
            placeholder={
              cooldownSeconds > 0
                ? `Wait ${cooldownSeconds}s...`
                : "Send a message"
            }
            disabled={loading || cooldownSeconds > 0}
            className="min-w-0 flex-1 rounded border border-white/10 bg-transparent px-2 py-1 text-sm disabled:opacity-50"
            onKeyDown={(e) => {
              if (e.key === "Enter") void send();
            }}
          />
          <button
            type="button"
            onClick={() => void send()}
            disabled={loading || cooldownSeconds > 0 || !text.trim()}
            className="rounded bg-white/10 px-3 py-1 text-sm disabled:opacity-50"
          >
            Send
          </button>
        </div>
      )}
      <p className="mt-2 text-[11px] text-white/40">
        Rate limited per user and per arena. You may need to wait during high
        activity.
      </p>
    </div>
  );
}
