import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getHandoff } from "../lib/handoff-fn";
import type { Triage } from "./graph";

type Built = { command: string; prompt: string } | { error: string };

// The way out of a triage: the claude command for this setup, built on the server like orca triage --handoff.
export function Handoff({ t }: { t: Triage }) {
	const [built, setBuilt] = useState<Built>();
	const [copied, setCopied] = useState<"command" | "json">();
	// The text that could not be copied, offered for a manual copy.
	const [failed, setFailed] = useState<string>();
	const manual = useRef<HTMLTextAreaElement>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: the view is keyed by ticket, so this runs once per result
	useEffect(() => {
		let live = true;
		getHandoff({ data: t }).then(
			(b) => live && setBuilt(b),
			(e) =>
				live &&
				setBuilt({
					error: `The command could not be built: ${e instanceof Error ? e.message : e}`,
				}),
		);
		return () => {
			live = false;
		};
	}, []);

	useEffect(() => {
		if (failed) manual.current?.select();
	}, [failed]);

	const copy = async (what: "command" | "json", text: string) => {
		try {
			await navigator.clipboard.writeText(text);
			setFailed(undefined);
			setCopied(what);
			setTimeout(() => setCopied((c) => (c === what ? undefined : c)), 2000);
		} catch {
			setCopied(undefined);
			setFailed(text);
		}
	};

	const ready = built && "command" in built ? built : undefined;

	return (
		<div className="handoff">
			<div className="handoff-actions">
				<button
					type="button"
					className="control control-primary handoff-btn"
					disabled={!ready}
					aria-busy={!built}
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
			{built && "error" in built ? (
				<p className="handoff-note text-[var(--danger)]">{built.error}</p>
			) : (
				<p className="handoff-note">Run it in a terminal at your repo root.</p>
			)}
			<output className="sr-only">
				{copied === "command"
					? "Command copied. Paste it into a terminal at your repo root."
					: copied === "json"
						? "Setup JSON copied."
						: ""}
			</output>
			{failed && (
				<>
					<p role="alert" className="handoff-note text-[var(--danger)]">
						Copy failed. Select the text below and copy it.
					</p>
					<textarea
						ref={manual}
						readOnly
						aria-label="Text to copy"
						className="handoff-manual"
						value={failed}
					/>
				</>
			)}
			{ready && (
				<details className="handoff-prompt">
					<summary>Prompt</summary>
					<pre>{ready.prompt}</pre>
				</details>
			)}
		</div>
	);
}
