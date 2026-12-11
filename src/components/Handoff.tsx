import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Triage } from "./graph";

type Built = { command: string; prompt: string } | { error: string };

// The way out of a triage: the claude command for this setup, built on the server like equip triage --handoff.
// prompt={false} in the bar over the canvas: the prompt's long rule lines need the verdict band's width.
export function Handoff({ t, prompt = true }: { t: Triage; prompt?: boolean }) {
	const [built, setBuilt] = useState<Built>();
	const [copied, setCopied] = useState<"command" | "json">();
	// The text that could not be copied, offered for a manual copy; a new object re-selects it after each failure.
	const [failed, setFailed] = useState<{ text: string }>();
	const manual = useRef<HTMLTextAreaElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the view is keyed by ticket, so this runs once per result
	useEffect(() => {
		let live = true;
		fetch("/api/handoff", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(t),
		})
			.then((r) => {
				if (!r.ok) throw new Error(`the server answered ${r.status}`);
				return r.json() as Promise<Built>;
			})
			.then(
				(b) => live && setBuilt(b),
				(e) =>
					live &&
					setBuilt({
						error: `The command could not be built: ${e instanceof Error ? e.message : e}`,
					}),
			);
		return () => {
			live = false;
			clearTimeout(timer.current);
		};
	}, []);

	// Selection alone doesn't let Cmd+C copy: the box needs focus too.
	useEffect(() => {
		if (!failed) return;
		manual.current?.focus();
		manual.current?.select();
	}, [failed]);

	const copy = async (what: "command" | "json", text: string) => {
		clearTimeout(timer.current);
		try {
			await navigator.clipboard.writeText(text);
			setFailed(undefined);
			setCopied(what);
			timer.current = setTimeout(() => setCopied(undefined), 2000);
		} catch {
			setCopied(undefined);
			setFailed({ text });
		}
	};

	const ready = built && "command" in built ? built : undefined;

	return (
		<>
			<div className="handoff">
				<div className="handoff-actions">
					{/* aria-disabled keeps the button focusable, so the reason under it can be reached. */}
					<button
						type="button"
						className="control control-primary handoff-btn"
						aria-disabled={!ready}
						aria-busy={!built}
						aria-describedby="handoff-note"
						onClick={() => ready && copy("command", ready.command)}
					>
						{copied === "command" ? (
							<Check size={16} aria-hidden="true" />
						) : (
							<Copy size={16} aria-hidden="true" />
						)}
						{copied === "command" ? "Copied" : "Copy for Claude Code"}
					</button>
					<button
						type="button"
						className="handoff-quiet"
						onClick={() => copy("json", JSON.stringify(t, null, 2))}
					>
						{copied === "json" ? "Copied" : "Copy setup JSON"}
					</button>
				</div>
				<output
					id="handoff-note"
					className={`cost${built && "error" in built ? " text-[var(--danger)]" : ""}`}
				>
					{built && "error" in built
						? built.error
						: "Run it in a terminal at your repo root."}
				</output>
				<output className="sr-only">
					{copied === "command"
						? "Command copied. Paste it into a terminal at your repo root."
						: copied === "json"
							? "Setup JSON copied."
							: ""}
				</output>
				{failed && (
					<>
						<p role="alert" className="cost text-[var(--danger)]">
							Copy failed. Select the text below and copy it.
						</p>
						<textarea
							ref={manual}
							readOnly
							aria-label="Text to copy"
							className="handoff-manual"
							value={failed.text}
						/>
					</>
				)}
			</div>
			{prompt && ready && (
				<details className="handoff-prompt">
					<summary>Prompt</summary>
					<pre>{ready.prompt}</pre>
				</details>
			)}
		</>
	);
}
