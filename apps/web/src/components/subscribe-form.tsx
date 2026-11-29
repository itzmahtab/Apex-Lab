"use client";
import { useState, type FormEvent } from "react";

type State = { kind: "idle" | "sending" } | { kind: "done" | "error"; msg: string };

/** Footer sign-up for email reminders 5 minutes before every Qualifying and Race (handled by the Worker). */
export function SubscribeForm() {
  const [state, setState] = useState<State>({ kind: "idle" });

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = String(new FormData(e.currentTarget).get("email") ?? "");
    setState({ kind: "sending" });
    try {
      const r = await fetch("/api/subscribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; already?: boolean; error?: string };
      if (!r.ok || !d.ok) throw new Error(d.error ?? "Could not subscribe right now");
      setState({ kind: "done", msg: d.already ? "You're already on the list." : "You're in. Check your inbox for a confirmation." });
    } catch (err) {
      setState({ kind: "error", msg: err instanceof Error ? err.message : "Could not subscribe right now" });
    }
  }

  return (
    <form onSubmit={submit} className="plate plate-ochre space-y-3 p-4" aria-labelledby="subscribe-title">
      <p id="subscribe-title" className="uppercase text-fg">Lights-out reminders</p>
      <p className="text-xs">An email 5 minutes before every Qualifying and Race. Unsubscribe any time.</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <label htmlFor="subscribe-email" className="sr-only">Email address</label>
        <input
          id="subscribe-email" name="email" type="email" required autoComplete="email" placeholder="you@example.com"
          className="mono min-w-0 flex-1 border-2 border-border-strong bg-bg px-3 py-2 text-fg placeholder:text-subtle focus:border-accent focus:outline-none"
        />
        <button type="submit" disabled={state.kind === "sending"}
          className="distort border-2 border-border-strong bg-accent-fill px-4 py-2 uppercase text-bg disabled:opacity-60">
          {state.kind === "sending" ? "Sending…" : "Subscribe"}
        </button>
      </div>
      <p role="status" aria-live="polite" className={state.kind === "error" ? "text-xs text-warn" : "text-xs text-fg"}>
        {"msg" in state ? state.msg : ""}
      </p>
    </form>
  );
}
