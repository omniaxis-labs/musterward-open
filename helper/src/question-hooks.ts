import { helperCommand } from "./launcher.ts";

/**
 * The hooks for the owner's questions, kept
 * apart from hooks.ts so the plans there only add them in. `hooks install`
 * puts them in, the manifest lists them (so the portal's "hooks outdated"
 * sees a computer without them), and `hooks remove` takes them out.
 *
 *   Claude Code  PreToolUse, matcher AskUserQuestion: `mw-push ask --hook
 *                claude-code` asks the owner on Musterward instead and
 *                waits up to 45 s (60 s limit); PostToolUse, same matcher,
 *                async: withdraws a question that was answered in Claude's
 *                own window. The existing `check` hook gives an answer that
 *                comes later.
 *   Codex        Stop: `mw-push answers --hook codex` (600 s limit) waits
 *                up to 9 minutes for an answer to this session's question
 *                and continues the session with it.
 *
 * Claude Code's asyncRewake is not used: whether it wakes an idle session
 * is not confirmed.
 */

type QuestionPlan = {
	event: string;
	matcher?: string;
	hook: Record<string, unknown> & { command: string };
	why: string;
};

export const ASK_TOOL = "AskUserQuestion";

export function claudeQuestionPlan(argv: string[]): QuestionPlan[] {
	return [
		{
			event: "PreToolUse",
			matcher: ASK_TOOL,
			hook: {
				type: "command",
				command: helperCommand(argv, "ask --hook claude-code"),
				timeout: 60,
			},
			why: "ask the owner on Musterward when Claude asks a question",
		},
		{
			event: "PostToolUse",
			matcher: ASK_TOOL,
			hook: {
				type: "command",
				command: helperCommand(argv, "ask --hook claude-code --answered-here"),
				async: true,
				timeout: 15,
			},
			why: "withdraw a question answered in Claude's own window",
		},
	];
}

export function codexQuestionPlan(argv: string[]): QuestionPlan[] {
	return [
		{
			event: "Stop",
			hook: {
				type: "command",
				command: helperCommand(argv, "answers --hook codex"),
				timeout: 600,
			},
			why: "wait for the owner's answer to a question and carry on with it",
		},
	];
}
