#!/usr/bin/env node
/**
 * Prepack guard: a published tarball must be installable from a registry URL.
 *
 * A `file:` / `link:` / `portal:` dependency (or a dependency on the package
 * itself) is resolved relative to the *installed* package directory, so the
 * referenced path can never exist there. `npm install -g <tgz>` then dies with
 *
 *   npm ERR! enoent ENOENT: no such file or directory, stat
 *     '/usr/lib/node_modules/@zhouronghua/code-agent/zhouronghua-code-agent-0.3.48.tgz'
 *
 * That is exactly what shipped in 0.3.48 .. 0.3.70: a local
 * `npm install ./zhouronghua-code-agent-0.3.48.tgz` test wrote
 *   "dependencies": { "@zhouronghua/code-agent": "file:zhouronghua-code-agent-0.3.48.tgz" }
 * into package.json, and every tarball packed afterwards carried it.
 *
 * Runs from `prepack`, so `npm pack` / `npm publish` fail loudly instead of
 * producing an artifact nobody can install.
 */
import fs from 'node:fs';
import path from 'node:path';

const MANIFEST = path.resolve(process.cwd(), 'package.json');
const LOCAL_SPEC_PREFIXES = ['file:', 'link:', 'portal:', './', '../', '/', '~'];

/** Fields whose local paths break a consumer install (devDeps are not installed). */
const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];
const DEV_FIELDS = ['devDependencies'];

const pkg = JSON.parse(fs.readFileSync(MANIFEST, 'utf-8'));
const errors = [];
const warnings = [];

function isLocalSpec(spec) {
	return typeof spec === 'string' && LOCAL_SPEC_PREFIXES.some((p) => spec.startsWith(p));
}

function inspect(fields, sink) {
	for (const field of fields) {
		const deps = pkg[field];
		if (!deps || typeof deps !== 'object') continue;
		for (const [name, spec] of Object.entries(deps)) {
			if (name === pkg.name) {
				sink.push(
					`${field}: "${name}" depends on the package itself (${JSON.stringify(spec)}) — ` +
						'a tarball cannot satisfy that, npm resolves it inside the installed package dir',
				);
				continue;
			}
			if (isLocalSpec(spec)) {
				sink.push(
					`${field}: "${name}": ${JSON.stringify(spec)} is a local path — ` +
						'it does not exist after install, so `npm install -g <tgz>` fails with ENOENT',
				);
			}
		}
	}
}

inspect(RUNTIME_FIELDS, errors);
inspect(DEV_FIELDS, warnings);

if (warnings.length > 0) {
	console.warn('[check-package-deps] warning:');
	for (const w of warnings) console.warn(`  - ${w}`);
}

if (errors.length > 0) {
	console.error(`[check-package-deps] ${pkg.name}@${pkg.version} is not installable from a tarball:`);
	for (const e of errors) console.error(`  - ${e}`);
	console.error(
		'\nRemove the offending entries from package.json (and package-lock.json) before packing.',
	);
	process.exit(1);
}

console.log(
	`[check-package-deps] OK: ${pkg.name}@${pkg.version} has no self/local-path runtime dependencies`,
);
