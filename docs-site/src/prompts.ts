// The prompts handed to a coding agent. The setup prompt has this one source:
// the home page and the agents page render it, and scripts/lint-prompts.mjs
// holds the copy in README.md to it. Every prompt carries neverLine word for
// word; lint-prompts.mjs fails a prompt that is missing any part of it.

export const SITE = 'https://intentius.io/terragucci';

export const neverLine =
	'Never apply, approve (a pull request review or `terragucci approve`), override a policy denial (`terragucci override`), use `--mode apply`, or merge; never touch `.chant/allowed_signers` or `chant/lifecycle`.';

// The commands that write beside those, which promptText adds after the
// never-line, so a page carries the one line and its prompt names them all.
export const alsoNeverLine =
	'`terragucci apply`, `terragucci rollout --apply`, `terragucci control reconcile --apply` and `terragucci state unlock` are for a person to run too.';

export const setupPrompt = [
	'Set up terragucci in this repository.',
	`Read ${SITE}/llms.txt first, then`,
	`${SITE}/getting-started/agents/ and follow it.`,
	'Ask me whether waves should wait for an approval, and pass `--gate` to `init` to match.',
	'Open a pull request with the result.',
	neverLine,
	alsoNeverLine,
].join('\n');

// A page's `prompt:` front matter, as its text. `prompt: setup` stands for the
// setup prompt, so a page can carry it without a second copy.
export function promptText(prompt: string | undefined): string | undefined {
	const text = prompt?.trim();
	if (!text) return undefined;
	if (text === 'setup') return setupPrompt;
	return text.includes(alsoNeverLine) ? text : `${text}\n${alsoNeverLine}`;
}
