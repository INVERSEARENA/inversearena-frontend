"use client";

import { useEffect, useMemo, useState } from "react";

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
  /** Optional auth header/token provider; when omitted, requests rely on cookie auth. */
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
};

/**
 * Minimal arena chat panel with server-enforced cooldown handling (#1886).
 * Shows Retry-After cooldown when the API returns CHAT_RATE_LIMITED.
 */
export function ArenaChatPanel({ arenaId, currentUserId, getAuthHeaders }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!cooldownUntil) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [cooldownUntil]);

  const cooldownSeconds = useMemo(() => {
    if (!cooldownUntil) return 0;
    return Math.max(0, Math.ceil((cooldownUntil - now) / 1000));
  }, [cooldownUntil, now]);

  useEffect(() => {
    if (cooldownUntil && cooldownUntil <= now) setCooldownUntil(null);
  }, [cooldownUntil, now]);

  async function load() {
    const res = await fetch(`/api/arenas/${arenaId}/messages?limit=50`, { credentials: "include" });
    if (!res.ok) return;
    const data = (await res.json()) as { messages?: ChatMessage[] };
    setMessages(data.messages ?? []);
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arenaId]);

  async function send() {
    if (!text.trim() || cooldownSeconds > 0) return;
    setLoading(true);
    setError(null);
    try {
      const authHeaders = (await getAuthHeaders?.()) ?? {};
      const res = await fetch(`/api/arenas/${arenaId}/messages`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ content: text.trim(), messageType: "chat" }),
      });

      if (res.status === 429) {
        const retryAfterHeader = res.headers.get("Retry-After");
        const body = await res.json().catch(() => null) as any;
        const retryAfter = Number(retryAfterHeader ?? body?.error?.retryAfterSeconds ?? 1);
        setCooldownUntil(Date.now() + Math.max(1, retryAfter) * 1000);
        setError(`Cooldown active. Try again in ${Math.max(1, retryAfter)}s.`);
        return;
      }

      if (!res.ok) {
        const body = await res.json().catch(() => null) as any;
        setError(body?.error?.message ?? "Failed to send message.");
        return;
      }

      setText("");
      await load();
    } finally {
      setLoading(false);
    }
  }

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

      {error && <p className="mb-2 text-xs text-red-300" role="status">{error}</p>}

      <div className="flex gap-2">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={200}
          placeholder={cooldownSeconds > 0 ? `Wait ${cooldownSeconds}s...` : "Send a message"}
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
      <p className="mt-2 text-[11px] text-white/40">
        Rate limited per user and per arena. You may need to wait during high activity.
      </p>
    </div>
  );
}
