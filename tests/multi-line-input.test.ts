/*---------------------------------------------------------------------------------------------
 *  Unit tests: multi-line REPL input
 *
 *  The bug being pinned: `readline` emits one `line` event per newline, so every
 *  input was one PHYSICAL line. Pasting a multi-line prompt ran one task per line,
 *  and `/btw` silently dropped everything after its first line.
 *
 *  Contracts asserted here:
 *    1. a pasted block (TTY) is released as ONE input
 *    2. piped input keeps one-line-per-input semantics
 *    3. typed single lines are never glued together
 *    4. trailing backslash continues the input across physical lines
 *    5. `/btw` compose mode collects lines until a bare `.` terminator
 *
 *  Run:
 *    npm run test:multiline
 *--------------------------------------------------------------------------------------------*/

import {
	MultiLineCollector,
	composeResultToHint,
	hasLineContinuation,
	isComposeTerminator,
	joinPhysicalLines,
	stripLineContinuation,
	MULTI_LINE_PASTE_WINDOW_MS,
} from 'vs/workbench/contrib/agent/common/agentMultiLineInput';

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
// 1. Primitive helpers
// ---------------------------------------------------------------------------
console.log('\n[multiline] primitive helpers');

eq(hasLineContinuation('next line please \\'), true, 'a trailing backslash continues');
eq(hasLineContinuation('next line please \\   '), true, 'trailing spaces after the backslash still continue');
eq(hasLineContinuation('C:\\path\\to\\file'), false, 'a Windows path is not a continuation (no trailing slash)');
eq(hasLineContinuation('plain text'), false, 'plain text does not continue');
eq(hasLineContinuation(''), false, 'an empty line does not continue');

eq(stripLineContinuation('next line please \\'), 'next line please ', 'the backslash is removed');
eq(stripLineContinuation('next line please \\   '), 'next line please ', 'the backslash and trailing spaces are removed');
eq(stripLineContinuation('no continuation'), 'no continuation', 'a line without a backslash is untouched');

eq(isComposeTerminator('.'), true, 'a bare dot terminates compose mode');
eq(isComposeTerminator('  .  '), true, 'a padded dot terminates compose mode');
eq(isComposeTerminator('..'), false, '".." is not a terminator');
eq(isComposeTerminator('. hidden note'), false, 'a dot-prefixed line is payload, not a terminator');

eq(joinPhysicalLines(['a', 'b']), 'a\nb', 'physical lines are joined with newlines');
eq(joinPhysicalLines([]), '', 'no lines joins to the empty string');
eq(joinPhysicalLines(['', 'x', '']), '\nx\n', 'blank physical lines are preserved verbatim');

// ---------------------------------------------------------------------------
// 2. THE BUG: a pasted block must be ONE input
// ---------------------------------------------------------------------------
console.log('\n[multiline] a pasted block becomes one logical input (TTY)');

{
	const c = new MultiLineCollector({ isTTY: true });
	// A terminal delivers the whole paste in one write → readline emits the lines
	// back-to-back, the REPL flushes on the debounce timer.
	const r1 = c.push('line one');
	const r2 = c.push('line two');
	const r3 = c.push('line three');
	eq(r1, undefined, 'first pasted line is held, not dispatched');
	eq(r2, undefined, 'second pasted line is held');
	eq(r3, undefined, 'third pasted line is held');
	eq(c.pendingLineCount, 3, 'all three physical lines are pending');
	eq(c.drain(), 'line one\nline two\nline three', 'the timer releases the paste as ONE input');
	eq(c.drain(), undefined, 'draining twice does not re-emit the same block');
}

{
	const c = new MultiLineCollector({ isTTY: true });
	c.push('only one line');
	eq(c.drain(), 'only one line', 'a single typed line is still released intact');
}

{
	// Two separate keystrokes: the REPL drains between them, so they stay separate.
	const c = new MultiLineCollector({ isTTY: true });
	c.push('first task');
	const first = c.drain();
	c.push('second task');
	const second = c.drain();
	eq(first, 'first task', 'first typed line is its own input');
	eq(second, 'second task', 'second typed line is its own input (never glued to the first)');
}

// ---------------------------------------------------------------------------
// 3. Piped input keeps one-line-per-input semantics
// ---------------------------------------------------------------------------
console.log('\n[multiline] piped input is NOT merged (regression guard)');

{
	const c = new MultiLineCollector({ isTTY: false });
	eq(c.push('/help'), '/help', 'a piped line is dispatched immediately');
	eq(c.push('/tasks'), '/tasks', 'the next piped line is a separate input');
	eq(c.drain(), undefined, 'nothing is held back for a pipe');
}

{
	// `printf 'a\nb\n' | code-agent` must not turn into one task called "a\nb".
	const c = new MultiLineCollector({ isTTY: false });
	const out = [c.push('a'), c.push('b')].filter((x): x is string => x !== undefined);
	eq(out.length, 2, 'two piped lines produce two inputs');
	eq(out.join('|'), 'a|b', 'each piped line keeps its own body');
}

// ---------------------------------------------------------------------------
// 4. Explicit backslash continuation
// ---------------------------------------------------------------------------
console.log('\n[multiline] trailing backslash continues on the next line');

{
	const c = new MultiLineCollector({ isTTY: true });
	eq(c.push('first half \\'), undefined, 'a backslash holds the input open');
	eq(c.isAwaitingContinuation, true, 'the collector reports it is awaiting more');
	eq(c.drain(), undefined, 'the timer must NOT release a promised continuation');
	eq(c.push('second half'), undefined, 'the closing line is held for the debounce window');
	eq(c.drain(), 'first half \nsecond half', 'both halves form one input, backslash stripped');
}

{
	// Piped input also honours the continuation, so `echo` style scripts can build
	// a multi-line prompt without a TTY.
	const c = new MultiLineCollector({ isTTY: false });
	eq(c.push('a \\'), undefined, 'pipe: a continuation line waits');
	eq(c.push('b'), 'a \nb', 'pipe: the closing line releases the whole input');
}

{
	// A user who typed a stray backslash and walked away can still finish with an
	// empty Enter (which clears the continuation and releases the block).
	const c = new MultiLineCollector({ isTTY: true });
	c.push('trailing \\');
	eq(c.drain(), undefined, 'still waiting after the timer');
	c.push('');
	eq(c.drain(), 'trailing \n', 'an empty Enter closes the block');
}

// ---------------------------------------------------------------------------
// 5. `/btw` compose mode
// ---------------------------------------------------------------------------
console.log('\n[multiline] /btw compose mode collects a multi-line hint');

{
	const c = new MultiLineCollector({ isTTY: true });
	c.beginCompose('btw');
	eq(c.isComposing, true, 'compose mode is open');
	eq(c.composeKind, 'btw', 'the open block is /btw');
	eq(c.push('please also check'), undefined, 'payload line 1 is buffered');
	eq(c.push('the second failing test'), undefined, 'payload line 2 is buffered');
	eq(c.drain(), undefined, 'the debounce timer does not release a compose block');
	const hint = c.push('.');
	eq(hint, 'please also check\nthe second failing test', 'the terminator releases ONE multi-line hint');
	eq(c.isComposing, false, 'compose mode is closed');
}

{
	// Pasting inside compose mode: every pasted line is payload, and the terminator
	// still closes it as a single hint.
	const c = new MultiLineCollector({ isTTY: true });
	c.beginCompose('btw');
	for (const l of ['a', 'b', 'c']) eq(c.push(l), undefined, `pasted compose line "${l}" is buffered`);
	eq(c.push('.'), 'a\nb\nc', 'pasted compose block releases as one hint');
}

{
	const c = new MultiLineCollector({ isTTY: true });
	c.beginCompose('btw');
	eq(c.push('.'), '', 'an immediately terminated block yields the empty hint');
}

{
	const c = new MultiLineCollector({ isTTY: true });
	c.beginCompose('btw');
	c.push('discard me');
	eq(c.push('i am not the terminator'), undefined, 'a dot inside a sentence does not terminate');
	eq(c.abortCompose(), 2, 'abortCompose reports how many lines were discarded');
	eq(c.isComposing, false, 'compose mode is closed after abort');
	eq(c.drain(), undefined, 'an aborted block emits nothing');
}

{
	// A half-buffered paste must not leak into the hint.
	const c = new MultiLineCollector({ isTTY: true });
	c.push('stray burst');
	c.beginCompose('btw');
	eq(c.pendingLineCount, 0, 'entering compose mode resets the buffer');
	c.push('real hint');
	eq(c.push('.'), 'real hint', 'the stray burst is not part of the hint');
}

{
	// Non-TTY compose (a scripted `printf '/btw\nline\n.\n' | code-agent`).
	const c = new MultiLineCollector({ isTTY: false });
	c.beginCompose('btw');
	eq(c.push('/btw payload one'), undefined, 'pipe compose buffers payload');
	eq(c.push('.'), '/btw payload one', 'pipe compose releases on the terminator');
}

// ---------------------------------------------------------------------------
// 6. Hint normalisation
// ---------------------------------------------------------------------------
console.log('\n[multiline] compose result normalisation');

eq(composeResultToHint('\n  hello  \n'), 'hello', 'surrounding blank lines are trimmed for the usage check');
eq(composeResultToHint('   '), '', 'a blank-only block is not a hint');
eq(composeResultToHint('a\nb'), 'a\nb', 'inner newlines are preserved');

ok(MULTI_LINE_PASTE_WINDOW_MS > 0 && MULTI_LINE_PASTE_WINDOW_MS <= 200,
	`the paste window (${MULTI_LINE_PASTE_WINDOW_MS} ms) is small enough to be imperceptible`);

// ---------------------------------------------------------------------------
console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
