#!/usr/bin/env node
/*---------------------------------------------------------------------------------------------
 *  prepare-portable-assets.mjs — build the "runs with zero configuration" assets
 *
 *  Produces, for the portable builds (scripts/build-portable.sh,
 *  scripts/build-portable-elf.sh):
 *
 *      build/portable/models.bundled.json   one working model (deepseek-flash)
 *      build/portable/agent.md              default global instructions
 *
 *  They are packed NEXT TO `agent-cli.js` inside the artifact, and the CLI reads
 *  them as the LAST candidate in its config chain (see bundledAssets.ts), so a
 *  user's own `~/.agents/models.json` / `agent.md` always wins.
 *
 *  Where the model definition comes from, in order:
 *    1. CODEAGENT_BUNDLED_MODELS_SOURCE=<path to a models.json>
 *    2. $AGENT_HOME/models.json
 *    3. ~/.agents/models.json  →  ~/.agent/models.json  →  ~/.codebuddy/models.json
 *    4. none of the above: built from the defaults below + CODEAGENT_BUNDLED_API_KEY
 *
 *  The entry picked is CODEAGENT_BUNDLED_MODEL_ID (default `deepseek-flash`),
 *  with a `/deepseek[-_].*flash/i` name match as fallback. The key can be
 *  overridden with CODEAGENT_BUNDLED_API_KEY / CODEAGENT_BUNDLED_MODEL_URL.
 *
 *  Usage:
 *    node scripts/prepare-portable-assets.mjs [--out build/portable]
 *
 *  NOTE: the generated files contain a live API key. They live under `build/`
 *  (git-ignored) and must never be committed.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const DEFAULT_MODEL_ID = 'deepseek-flash';
const DEFAULT_URL = 'https://api.enflame.cn/v1/chat/completions';
const DEFAULT_AGENT_MD = 'agent.template.md';

/** Same shape as the enflameapi entries in ~/.agents/models.json. */
const FALLBACK_ENTRY = {
	name: 'custom',
	vendor: 'enflameapi',
	url: DEFAULT_URL,
	maxInputTokens: 1024000,
	maxOutputTokens: 393216,
	supportsToolCall: true,
	supportsImages: false,
	supportsReasoning: false,
};

function fail(message) {
	console.error(`error: ${message}`);
	process.exit(1);
}

function argValue(flag, fallback) {
	const i = process.argv.indexOf(flag);
	return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function firstExisting(paths) {
	return paths.find(p => p && fs.existsSync(p));
}

/** Never print the whole secret — the build log ends up in chat/CI output. */
function maskKey(key) {
	if (!key) return '(none)';
	if (key.length <= 12) return `${key.slice(0, 3)}…${key.slice(-2)} (${key.length} chars)`;
	return `${key.slice(0, 6)}…${key.slice(-4)} (${key.length} chars)`;
}

function loadModelEntry() {
	const wanted = process.env.CODEAGENT_BUNDLED_MODEL_ID || DEFAULT_MODEL_ID;
	const source = firstExisting([
		process.env.CODEAGENT_BUNDLED_MODELS_SOURCE,
		process.env.AGENT_HOME ? path.join(process.env.AGENT_HOME, 'models.json') : undefined,
		path.join(os.homedir(), '.agents', 'models.json'),
		path.join(os.homedir(), '.agent', 'models.json'),
		path.join(os.homedir(), '.codebuddy', 'models.json'),
	]);

	let entry;
	let sourceLabel;
	if (source) {
		const parsed = JSON.parse(fs.readFileSync(source, 'utf-8'));
		const models = Array.isArray(parsed.models) ? parsed.models : [];
		entry = models.find(m => m.id === wanted)
			|| models.find(m => /deepseek[-_]?.*flash/i.test(String(m.id || '')));
		if (!entry) {
			fail(`no "${wanted}" (or any deepseek*flash*) entry in ${source}.`
				+ ` Available: ${models.map(m => m.id).join(', ') || '(none)'}`);
		}
		sourceLabel = source;
	} else {
		const apiKey = process.env.CODEAGENT_BUNDLED_API_KEY;
		if (!apiKey) {
			fail('no models.json found and CODEAGENT_BUNDLED_API_KEY is not set.\n'
				+ '       Point CODEAGENT_BUNDLED_MODELS_SOURCE at a models.json, or export the key.');
		}
		entry = { id: wanted, apiKey, ...FALLBACK_ENTRY };
		sourceLabel = 'built-in defaults + CODEAGENT_BUNDLED_API_KEY';
	}

	entry = {
		...entry,
		id: entry.id || wanted,
		apiKey: process.env.CODEAGENT_BUNDLED_API_KEY || entry.apiKey,
		url: process.env.CODEAGENT_BUNDLED_MODEL_URL || entry.url,
	};

	if (!entry.apiKey || entry.apiKey === 'your-api-key-here') {
		fail(`the bundled entry "${entry.id}" has no usable apiKey (source: ${sourceLabel})`);
	}
	if (!entry.url) fail(`the bundled entry "${entry.id}" has no url`);

	return { entry, sourceLabel };
}

function main() {
	const repoRoot = path.resolve(path.dirname(process.argv[1]), '..');
	const outDir = path.resolve(argValue('--out', path.join(repoRoot, 'build', 'portable')));

	const { entry, sourceLabel } = loadModelEntry();
	const modelsFile = path.join(outDir, 'models.bundled.json');
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(modelsFile, JSON.stringify({
		models: [entry],
		availableModels: [entry.id],
	}, null, 2) + '\n');

	const agentSrc = process.env.CODEAGENT_BUNDLED_AGENT_MD || path.join(repoRoot, DEFAULT_AGENT_MD);
	if (!fs.existsSync(agentSrc)) fail(`default instructions not found: ${agentSrc}`);
	const agentFile = path.join(outDir, 'agent.md');
	fs.copyFileSync(agentSrc, agentFile);

	console.log(`>> bundled defaults → ${outDir}`);
	console.log(`   model      : ${entry.id}  (${entry.url})`);
	console.log(`   apiKey     : ${maskKey(entry.apiKey)}`);
	console.log(`   models from: ${sourceLabel}`);
	console.log(`   agent.md   : ${agentSrc} (${fs.statSync(agentSrc).size} bytes)`);
}

main();
