/*---------------------------------------------------------------------------------------------
 *  Bundled defaults - assets shipped NEXT TO the CLI bundle (portable binary)
 *
 *  The portable build (`npm run build:portable-elf` / `build:portable`) packs a
 *  couple of extra files beside `agent-cli.js`:
 *
 *      models.bundled.json   a working model definition (deepseek-flash)
 *      agent.md              a default global instruction file (system prompt)
 *
 *  Their ONLY job is to make a freshly-copied binary runnable with zero
 *  configuration: no `~/.agents/models.json`, no API key in the environment, no
 *  `config.yaml`. They are the LAST candidate in every resolution chain, so a
 *  user's own files always win:
 *
 *      models.json: <cwd>/models.json → ~/.agents (then legacy homes) →
 *                   ~/.codebuddy/models.json → <bundle>/models.bundled.json
 *      agent.md   : ~/.agents/agent.md (then legacy homes) → <bundle>/agent.md
 *
 *  Why the bundle directory and not a compiled-in constant:
 *    - the API key stays out of the minified JS bundle (it lives in a file that
 *      the launcher inflates from a zlib payload), and
 *    - an npm-installed copy simply has no such file next to `agent-cli.js`, so
 *      behaviour there is unchanged.
 *
 *  `CODEAGENT_BUNDLED_DIR` overrides the directory (tests, and hand-assembled
 *  payloads). It is intentionally NOT part of the normal config surface: the
 *  resolve path must be "wherever the running bundle lives".
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as path from 'path';

/** File name of the bundled model definitions (portable builds only). */
export const BUNDLED_MODELS_FILE = 'models.bundled.json';
/** File name of the bundled default global instructions (portable builds only). */
export const BUNDLED_AGENT_MD_FILE = 'agent.md';
/** Override the directory that is searched for the bundled assets. */
export const BUNDLED_ASSET_DIR_ENV = 'CODEAGENT_BUNDLED_DIR';

/**
 * Directory of the running CLI bundle.
 *
 * `process.argv[1]` is the script node was asked to run — the extract directory
 * for the portable launcher, `<repo>/build` for `node build/agent-cli.js`, the
 * package `build/` dir for an npm install. `__dirname` would be the same value
 * but is unavailable once the module is bundled as ESM (the unit tests do
 * exactly that), so the script path is used instead.
 */
export function bundledAssetDir(): string | undefined {
	const override = process.env[BUNDLED_ASSET_DIR_ENV];
	if (override) return path.resolve(override);

	const main = process.argv[1];
	if (!main) return undefined;
	const resolved = path.resolve(main);
	try {
		return path.dirname(fs.realpathSync(resolved));
	} catch {
		// A missing/relative script path is not an error: there are simply no
		// bundled assets, and every other config source keeps working.
		return path.dirname(resolved);
	}
}

/** Absolute path of a bundled asset, or `undefined` when this build ships none. */
export function bundledAssetPath(fileName: string): string | undefined {
	const dir = bundledAssetDir();
	if (!dir) return undefined;
	const candidate = path.join(dir, fileName);
	return fs.existsSync(candidate) ? candidate : undefined;
}
