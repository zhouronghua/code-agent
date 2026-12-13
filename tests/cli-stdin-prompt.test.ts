/*---------------------------------------------------------------------------------------------
 *  Unit tests: piped stdin as prompt context (port of codex `48056df0e4`)
 *
 *  THE DEFECT THIS PINS
 *  code-agent never read stdin. `parseArgs()` collected the prompt from argv
 *  only, so
 *
 *      git diff | code-agent "review this diff"
 *      echo "summarise this" | code-agent --batch
 *
 *  both dropped the piped text on the floor. The first ran the task with no
 *  diff to review; the second failed outright:
 *
 *      [BATCH] no task provided; usage: code-agent --batch "task"   (exit 2)
 *
 *  — even though the prompt was right there on stdin. `code-agent -` (read the
 *  prompt from stdin) was not supported either: `-` was passed to the model as
 *  the literal task.
 *
 *  codex fixed the same class of bug in `exec resume` / `exec fork`: an explicit
 *  prompt plus piped stdin becomes `prompt\n\n<stdin>\n…\n</stdin>`, and `-`
 *  means "stdin is the whole prompt". This module is the pure decision, so the
 *  rules are testable without a process, a model or a TTY.
 *
 *  Run:
 *    npx esbuild tests/cli-stdin-prompt.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/cli-stdin-prompt.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/cli-stdin-prompt.mjs
 *--------------------------------------------------------------------------------------------*/

import {
	promptWithStdinContext,
	resolvePromptWithStdin,
	STDIN_BLOCK_OPEN,
	STDIN_BLOCK_CLOSE,
} from '../vs-core/node-runtime/cliPrompt';

let passed = 0;
let failed = 0;

function ok(cond: boolean, msg: string): void {
	if (cond) {
		console.log(`  PASS: ${msg}`);
		passed++;
	} else {
		console.error(`  FAIL: ${msg}`);
		failed++;
	}
}

function eq(actual: unknown, expected: unknown, msg: string): void {
	ok(actual === expected, `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

// ---------------------------------------------------------------------------
// 1. the block format
// ---------------------------------------------------------------------------
console.log('\n[stdin] <stdin> block format');

{
	eq(promptWithStdinContext('review this', 'diff --git a/x b/x'),
		'review this\n\n<stdin>\ndiff --git a/x b/x\n</stdin>',
		'the prompt comes first, then one <stdin> block');
	eq(promptWithStdinContext('p', 'x\n'), 'p\n\n<stdin>\nx\n</stdin>',
		'a trailing newline in the piped text is not doubled');
	eq(promptWithStdinContext('p', 'a\nb'), 'p\n\n<stdin>\na\nb\n</stdin>',
		'multi-line piped text keeps its own line breaks');
	eq(STDIN_BLOCK_OPEN, '<stdin>', 'the opening tag is stable (the model is told what it means)');
	eq(STDIN_BLOCK_CLOSE, '</stdin>', 'the closing tag is stable');
}

// ---------------------------------------------------------------------------
// 2. explicit prompt + piped stdin -> append
// ---------------------------------------------------------------------------
console.log('\n[stdin] explicit prompt + piped stdin');

{
	const r = resolvePromptWithStdin({ prompt: 'review this', stdinText: 'diff' });
	eq(r.prompt, 'review this\n\n<stdin>\ndiff\n</stdin>', 'the piped text is APPENDED to the explicit prompt');
	eq(r.usedStdin, true, 'the resolution reports that stdin was used');
	eq(r.error, undefined, 'appending is not an error');
}

{
	const r = resolvePromptWithStdin({ prompt: 'review this', stdinText: '   \n\t\n' });
	eq(r.prompt, 'review this', 'whitespace-only stdin is not context (it would be an empty block)');
	eq(r.usedStdin, false, 'blank stdin is not reported as used');
}

{
	const r = resolvePromptWithStdin({ prompt: 'review this' });
	eq(r.prompt, 'review this', 'a TTY stdin (undefined) leaves the prompt untouched');
	eq(r.usedStdin, false, 'nothing was read');
}

{
	const r = resolvePromptWithStdin({ prompt: 'review this', stdinText: '' });
	eq(r.prompt, 'review this', 'an empty pipe leaves the prompt untouched');
}

// ---------------------------------------------------------------------------
// 3. `-` means "stdin is the whole prompt"
// ---------------------------------------------------------------------------
console.log('\n[stdin] `-` reads the prompt from stdin');

{
	const r = resolvePromptWithStdin({ prompt: '-', stdinText: 'summarise the diff' });
	eq(r.prompt, 'summarise the diff', '`-` uses stdin as the ENTIRE prompt (no <stdin> block)');
	eq(r.usedStdin, true, 'stdin was used');
	eq(r.error, undefined, 'a non-empty stdin is not an error');
}

{
	const r = resolvePromptWithStdin({ prompt: '-', stdinText: '  \n' });
	eq(r.prompt, '', '`-` with blank stdin produces no prompt');
	ok(!!r.error, '`-` with blank stdin is an ERROR (silently running nothing is worse)');
	ok(/stdin/i.test(r.error!), 'the error names stdin');
}

{
	const r = resolvePromptWithStdin({ prompt: '-' });
	eq(r.prompt, '', '`-` with a TTY stdin produces no prompt');
	ok(!!r.error, '`-` with a TTY stdin is an error (there is nothing to read)');
}

// ---------------------------------------------------------------------------
// 4. no prompt at all
// ---------------------------------------------------------------------------
console.log('\n[stdin] no prompt on the command line');

{
	const r = resolvePromptWithStdin({ stdinText: 'do the thing', allowStdinAsPrompt: true });
	eq(r.prompt, 'do the thing', 'batch mode: piped stdin IS the prompt (it used to exit 2 with "no task provided")');
	eq(r.usedStdin, true, 'stdin was used');
}

{
	const r = resolvePromptWithStdin({ stdinText: 'do the thing' });
	eq(r.prompt, '', 'REPL mode: stdin is left to the REPL (it reads lines itself)');
	eq(r.usedStdin, false, 'nothing was consumed');
}

{
	const r = resolvePromptWithStdin({});
	eq(r.prompt, '', 'no prompt and no stdin resolves to nothing');
	eq(r.error, undefined, 'that is not an error — the caller decides (REPL vs batch)');
}

{
	const r = resolvePromptWithStdin({ stdinText: '   ', allowStdinAsPrompt: true });
	eq(r.prompt, '', 'batch mode with blank stdin resolves to nothing');
	eq(r.error, undefined, 'the batch caller already has its own "no task provided" message');
}

// ---------------------------------------------------------------------------
// 5. an explicit prompt always wins over "stdin as prompt"
// ---------------------------------------------------------------------------
console.log('\n[stdin] precedence');

{
	const r = resolvePromptWithStdin({ prompt: 'p', stdinText: 'x', allowStdinAsPrompt: true });
	eq(r.prompt, 'p\n\n<stdin>\nx\n</stdin>', 'an explicit prompt is appended to, never replaced');
}

{
	const r = resolvePromptWithStdin({ prompt: '  ', stdinText: 'x', allowStdinAsPrompt: true });
	eq(r.prompt, 'x', 'a whitespace-only prompt counts as "no prompt"');
}

console.log(
	`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: `
	+ `${passed} passed, ${failed} failed\n`
);
process.exit(failed === 0 ? 0 : 1);
