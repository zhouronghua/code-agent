/*---------------------------------------------------------------------------------------------
 *  Unit tests: agent home (config dir `~/.agents`, previous `~/.agent`, original
 *  `~/.codeagent`), migration of an existing installation, and Claude-style
 *  `agent.md` rules.
 *
 *  Run:
 *    npx esbuild tests/agent-home.test.ts --bundle --platform=node --target=node18 \
 *      --format=esm --outfile=/tmp/agent-home.test.mjs --tsconfig=tsconfig.json \
 *    && node /tmp/agent-home.test.mjs
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	AGENT_HOME_NAME,
	PREVIOUS_AGENT_HOME_NAME,
	LEGACY_AGENT_HOME_NAME,
	agentHomeDir,
	agentHomeFileCandidates,
	agentInstructionFiles,
	legacyAgentHomeDirs,
	migrateAgentHome,
	migrateLegacyAgentHome,
	repointCompanionLinks,
	findAgentHomeFile,
	newAgentHomeDir,
} from 'vs/workbench/contrib/agent/common/agentHome';
import { SkillsLoader } from 'vs/workbench/contrib/agent/common/agentSkills';
import { loadConfig, listProfiles, providerForVendor, apiBaseFor, modelEntryToProfile } from 'vs/workbench/contrib/agent/common/agentConfig';

let passed = 0;
let failed = 0;

function ok(cond: boolean, msg: string): void {
	if (cond) { console.log(`  PASS: ${msg}`); passed++; }
	else { console.error(`  FAIL: ${msg}`); failed++; }
}

function eq(actual: unknown, expected: unknown, msg: string): void {
	ok(actual === expected, `${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

function tmpDir(name: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), `agent-home-${name}-`));
}

/** Run `fn` with `HOME` pointed at a throwaway directory (and no AGENT_HOME). */
function withFakeHome<T>(fakeHome: string, fn: () => T): T {
	const previousHome = process.env.HOME;
	const previousOverride = process.env.AGENT_HOME;
	delete process.env.AGENT_HOME;
	process.env.HOME = fakeHome;
	try {
		return fn();
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousOverride !== undefined) process.env.AGENT_HOME = previousOverride;
	}
}

function testHomeResolution(): void {
	console.log('\n[1] config home resolution');

	const home = os.homedir();
	eq(AGENT_HOME_NAME, '.agents', 'the new config directory is .agents (plural)');
	eq(PREVIOUS_AGENT_HOME_NAME, '.agent', 'the previous config directory is still recognised');
	eq(LEGACY_AGENT_HOME_NAME, '.codeagent', 'the original config directory is still recognised');
	eq(newAgentHomeDir(), path.join(home, '.agents'), '`~/.agents` is the new home');

	// Legacy homes are probed newest first.
	const legacyDirs = legacyAgentHomeDirs();
	eq(legacyDirs.join(','),
		[path.join(home, '.agent'), path.join(home, '.codeagent')].join(','),
		'legacy homes are probed newest first (~/.agent then ~/.codeagent)');

	const candidates = agentHomeFileCandidates('config.yaml');
	const dirs = candidates.map(p => path.dirname(p));
	eq(candidates[0], path.join(home, '.agents', 'config.yaml'), 'the new home is searched first');
	ok(dirs.includes(path.join(home, '.agent')), 'the previous home ~/.agent is still searched');
	ok(dirs.includes(path.join(home, '.codeagent')), 'the original home ~/.codeagent is still searched');

	// agentHomeDir() follows what actually exists on this machine, newest first.
	// (`~/.agent` must not win over `~/.agents`: that is the whole upgrade path.)
	const existing = [path.join(home, '.agents'), ...legacyDirs].find(d => fs.existsSync(d)) ?? path.join(home, '.agents');
	eq(agentHomeDir(), existing, 'agentHomeDir() prefers ~/.agents and only falls back to a legacy home');

	const override = tmpDir('override');
	const previous = process.env.AGENT_HOME;
	const previousCwd = process.cwd();
	process.env.AGENT_HOME = override;
	// findConfigFile() looks at <cwd>/config.yaml BEFORE the agent home, so a
	// machine-local untracked config.yaml (this repo ships one) would inject its
	// explicit skills:/rules: into the "defaults" assertions below and turn
	// `npm run test` red for a reason that has nothing to do with the behaviour
	// under test. An isolated run needs an isolated cwd as well.
	process.chdir(override);
	try {
		fs.writeFileSync(path.join(override, 'config.yaml'), 'active_profile: x\n');
		eq(agentHomeDir(), override, 'AGENT_HOME overrides the home directory');
		eq(findAgentHomeFile('config.yaml'), path.join(override, 'config.yaml'),
			'a home-relative file resolves inside the override');
		// A true override: isolated runs (tests, portable builds) must NOT read the
		// real user config through `~/.agents` / `~/.agent` / `~/.codeagent`.
		eq(agentHomeFileCandidates('config.yaml').join(','), path.join(override, 'config.yaml'),
			'AGENT_HOME is a full override, no legacy home leaks into an isolated run');
		const files = agentInstructionFiles('/work/project');
		eq(files.filter(f => f.endsWith('agent.md') && !f.startsWith('/work/project')).join(','),
			path.join(override, 'agent.md'), 'only the override supplies the global agent.md');
		ok(files.includes(path.join(override, 'agent.md')), 'the global agent.md comes from the home directory');
		ok(files.includes(path.join('/work/project', '.agents', 'agent.md')),
			'a project agent.md is picked up from .agents');
		ok(files.includes(path.join('/work/project', '.agent', 'agent.md')),
			'the previous project location <project>/.agent still loads');
		ok(files.indexOf(path.join('/work/project', '.agents', 'agent.md'))
			< files.indexOf(path.join('/work/project', '.agent', 'agent.md')),
			'the project .agents file loads AFTER the legacy .agent one (so it can override it)');

		// The default skills/rules dirs follow the home too (no hard-coded ~/.agent).
		const resolved = loadConfig();
		const homeSkills = resolved.skillsDirs.filter(d => !d.includes(`${path.sep}.cursor${path.sep}`));
		eq(homeSkills.join(','), path.join(override, 'skills'),
			'default skills dir is the override home only (no legacy leak)');
		const homeRules = resolved.rulesDirs.filter(d => !d.includes(`${path.sep}.cursor${path.sep}`));
		eq(homeRules.join(','), path.join(override, 'rules'),
			'default rules dir is the override home only (no legacy leak)');

		// A config naming the same skills dir twice — directly and through a symlink —
		// must not list every skill twice (observed: 48 logged for 24 real skills).
		fs.mkdirSync(path.join(override, 'skills'), { recursive: true });
		fs.symlinkSync(path.join(override, 'skills'), path.join(override, 'skills-alias'), 'dir');
		fs.writeFileSync(path.join(override, 'config.yaml'), [
			'active_profile: x',
			'skills:',
			`  - ${path.join(override, 'skills')}`,
			`  - ${path.join(override, 'skills')}`,
			`  - ${path.join(override, 'skills-alias')}`,
			'',
		].join('\n'));
		eq(loadConfig().skillsDirs.join(','), path.join(override, 'skills'),
			'duplicate / symlinked skills dirs collapse to one entry');
	} finally {
		process.chdir(previousCwd);
		if (previous === undefined) delete process.env.AGENT_HOME;
		else process.env.AGENT_HOME = previous;
		fs.rmSync(override, { recursive: true, force: true });
	}
}

function testLegacyMigration(): void {
	console.log('\n[2] legacy installation migration (the new home OWNS the data)');

	const legacy = tmpDir('legacy');
	const fresh = path.join(tmpDir('fresh-parent'), '.agents');
	fs.mkdirSync(path.join(legacy, 'sessions'), { recursive: true });
	fs.writeFileSync(path.join(legacy, 'sessions', 'session_1.json'), '{}');
	fs.writeFileSync(path.join(legacy, 'config.yaml'), 'active_profile: deepseek-flash\n');
	fs.writeFileSync(path.join(legacy, 'models.json'), '{"models":[]}');
	fs.mkdirSync(path.join(legacy, 'rules'));
	fs.writeFileSync(path.join(legacy, 'rules', 'a.mdc'), '# r');
	fs.mkdirSync(path.join(legacy, 'skills', 'demo'), { recursive: true });
	fs.writeFileSync(path.join(legacy, 'skills', 'demo', 'SKILL.md'), '# demo');

	const logs: string[] = [];
	const handled = migrateAgentHome(legacy, fresh, m => logs.push(m));
	ok(handled === 5, `config, models and the 3 data dirs are handled (${handled})`);

	// The new home owns REAL directories, the legacy path is only a pointer.
	for (const entry of ['rules', 'skills', 'sessions']) {
		ok(fs.existsSync(path.join(fresh, entry)), `${entry} lives in the new home`);
		ok(fs.lstatSync(path.join(fresh, entry)).isSymbolicLink() === false, `${entry} is a real directory there`);
		ok(fs.lstatSync(path.join(legacy, entry)).isSymbolicLink(), `${entry} in the legacy home is a symlink`);
	}
	eq(fs.readlinkSync(path.join(legacy, 'skills')), path.join(fresh, 'skills'), 'the legacy link points at the new home');
	ok(fs.existsSync(path.join(legacy, 'sessions', 'session_1.json')), 'old paths still resolve');
	ok(!fs.lstatSync(path.join(fresh, 'config.yaml')).isSymbolicLink(), 'config files are copied, not linked');
	ok(logs.some(l => l.includes('owns the configuration')), 'the migration is reported to the user');

	eq(migrateAgentHome(legacy, fresh, () => { /* noop */ }), 0, 'the migration is idempotent');

	// A home migrated by the PREVIOUS release (new home was the symlink) is flipped.
	const legacy2 = tmpDir('legacy2');
	const fresh2 = path.join(tmpDir('fresh2-parent'), '.agents');
	fs.mkdirSync(path.join(legacy2, 'sessions'), { recursive: true });
	fs.writeFileSync(path.join(legacy2, 'sessions', 's2.json'), '{}');
	fs.mkdirSync(fresh2, { recursive: true });
	fs.symlinkSync(path.join(legacy2, 'sessions'), path.join(fresh2, 'sessions'), 'dir');
	eq(migrateAgentHome(legacy2, fresh2, () => { /* noop */ }), 2, 'the old forward link is flipped (flip + move)');
	ok(!fs.lstatSync(path.join(fresh2, 'sessions')).isSymbolicLink(), 'the new home now owns the real directory');
	ok(fs.lstatSync(path.join(legacy2, 'sessions')).isSymbolicLink(), 'the legacy path became the pointer');
	ok(fs.existsSync(path.join(legacy2, 'sessions', 's2.json')), 'the flipped directory kept its data');

	// Companion links (Cursor / CodeBuddy layouts) follow the new home.
	const cwd = tmpDir('companions');
	const cursorDir = path.join(cwd, '.cursor');
	fs.mkdirSync(cursorDir, { recursive: true });
	fs.symlinkSync(path.join(legacy, 'skills'), path.join(cursorDir, 'skills'), 'dir');
	fs.writeFileSync(path.join(cursorDir, 'keep.txt'), 'untouched');
	const repointed = repointCompanionLinks(legacy, fresh, [cursorDir], () => { /* noop */ });
	eq(repointed, 1, 'a companion link into the legacy home is re-pointed');
	eq(fs.readlinkSync(path.join(cursorDir, 'skills')), path.join(fresh, 'skills'), 'it now points at the new home');
	ok(fs.existsSync(path.join(cursorDir, 'skills', 'demo', 'SKILL.md')), 'the skill is reachable through the link');
	eq(repointCompanionLinks(legacy, fresh, [cursorDir], () => { /* noop */ }), 0, 're-pointing is idempotent');

	fs.rmSync(cwd, { recursive: true, force: true });
	fs.rmSync(legacy, { recursive: true, force: true });
	fs.rmSync(legacy2, { recursive: true, force: true });
	fs.rmSync(path.dirname(fresh), { recursive: true, force: true });
	fs.rmSync(path.dirname(fresh2), { recursive: true, force: true });
}

/** The two-step upgrade most users will hit: `~/.agent` AND `~/.codeagent` exist. */
function testMigrationChain(): void {
	console.log('\n[2b] migration chain: ~/.agent (and ~/.codeagent) → ~/.agents');

	const fakeHome = tmpDir('chain-home');
	try {
		withFakeHome(fakeHome, () => {
			const previous = path.join(fakeHome, '.agent');
			const original = path.join(fakeHome, '.codeagent');
			fs.mkdirSync(path.join(previous, 'sessions'), { recursive: true });
			fs.writeFileSync(path.join(previous, 'sessions', 'new.json'), '{}');
			fs.writeFileSync(path.join(previous, 'config.yaml'), 'active_profile: newer\n');
			fs.mkdirSync(path.join(previous, 'skills', 'demo'), { recursive: true });
			fs.writeFileSync(path.join(previous, 'skills', 'demo', 'SKILL.md'), '# demo');
			fs.mkdirSync(path.join(original, 'sessions'), { recursive: true });
			fs.writeFileSync(path.join(original, 'sessions', 'old.json'), '{}');
			fs.writeFileSync(path.join(original, 'config.yaml'), 'active_profile: older\n');

			// A companion link written against the previous home.
			const cursorDir = path.join(fakeHome, '.cursor');
			fs.mkdirSync(cursorDir, { recursive: true });
			fs.symlinkSync(path.join(previous, 'skills'), path.join(cursorDir, 'skills'), 'dir');

			// Before migrating, the previous home is what a run would use.
			eq(agentHomeDir(), previous, 'before the migration ~/.agent is still the active home');

			const logs: string[] = [];
			migrateLegacyAgentHome(m => logs.push(m));

			const fresh = path.join(fakeHome, '.agents');
			eq(agentHomeDir(), fresh, '~/.agents becomes the active home once it exists');
			ok(!fs.lstatSync(path.join(fresh, 'sessions')).isSymbolicLink(), '~/.agents owns the real sessions dir');
			ok(fs.existsSync(path.join(fresh, 'sessions', 'new.json')), 'the data from ~/.agent moved over');
			eq(fs.readFileSync(path.join(fresh, 'config.yaml'), 'utf-8').trim(), 'active_profile: newer',
				'the NEWER ~/.agent config wins over the ~/.codeagent one');
			ok(fs.lstatSync(path.join(previous, 'sessions')).isSymbolicLink(), '~/.agent/sessions became a pointer');
			ok(fs.existsSync(path.join(original, 'sessions', 'old.json')),
				'the original ~/.codeagent data is never deleted');
			eq(fs.readlinkSync(path.join(cursorDir, 'skills')), path.join(fresh, 'skills'),
				'the ~/.cursor/skills link now points at ~/.agents');
			ok(logs.some(l => l.includes(fresh)), 'the migration says where the data went');

			// Idempotent: a second startup changes nothing.
			migrateLegacyAgentHome(() => { /* noop */ });
			eq(fs.readFileSync(path.join(fresh, 'config.yaml'), 'utf-8').trim(), 'active_profile: newer',
				'a second startup leaves the migrated config untouched');

			// After the migration the legacy skills dir is a symlink to the new one:
			// the default dirs must collapse it, or every skill is listed twice.
			const homeSkills = loadConfig().skillsDirs.filter(d => !d.includes(`${path.sep}.cursor${path.sep}`));
			eq(homeSkills[0], path.join(fresh, 'skills'), 'the default skills dir starts at the owning home');
			ok(!homeSkills.includes(path.join(fakeHome, '.agent', 'skills')),
				'the legacy ~/.agent/skills symlink is not listed a second time');
		});
	} finally {
		fs.rmSync(fakeHome, { recursive: true, force: true });
	}

	// A very old install that only has `~/.codeagent` migrates straight to `~/.agents`.
	const oldHome = tmpDir('chain-old');
	try {
		withFakeHome(oldHome, () => {
			const original = path.join(oldHome, '.codeagent');
			fs.mkdirSync(path.join(original, 'skills', 'demo'), { recursive: true });
			fs.writeFileSync(path.join(original, 'skills', 'demo', 'SKILL.md'), '# demo');
			migrateLegacyAgentHome(() => { /* noop */ });
			const fresh = path.join(oldHome, '.agents');
			ok(fs.existsSync(path.join(fresh, 'skills', 'demo', 'SKILL.md')),
				'a ~/.codeagent-only install lands in ~/.agents');
			ok(fs.lstatSync(path.join(original, 'skills')).isSymbolicLink(),
				'~/.codeagent/skills is left behind as a pointer');
			eq(agentHomeDir(), fresh, 'the migrated home is the active one');
		});
	} finally {
		fs.rmSync(oldHome, { recursive: true, force: true });
	}
}

/**
 * The global `agent.md` must be loaded ONCE, from the home that owns it.
 *
 * `migrateAgentHome()` COPIES `agent.md` into `~/.agents` and leaves the legacy
 * `~/.agent/agent.md` behind as a real (now stale) file — only the data
 * directories become symlinks. `agentInstructionFiles()` then mapped every home
 * dir to `agent.md` and de-duplicated by exact path string, so both copies
 * loaded as always-apply rules and the ENTIRE global rule set was injected
 * twice into every prompt.
 *
 * Measured on the benchmark's own task logs: `extraSystemPrompt` was 63367
 * chars and contained the global-rule heading twice and `## 1. 代码修改后工作流`
 * twice. That is ~14.6 KB of duplicated instructions on every request of every
 * task — pure prompt tokens, and a second copy of rules the model must
 * reconcile.
 *
 * `findAgentHomeFile('agent.md')` already returns only the newest home's file,
 * so the two functions disagreed about the same question.
 */
function testAgentMdNotDuplicated(): void {
	console.log('\n[2c] the global agent.md loads once, from the home that owns it');

	const fakeHome = tmpDir('agentmd-dup');
	try {
		withFakeHome(fakeHome, () => {
			const previous = path.join(fakeHome, '.agent');
			const fresh = path.join(fakeHome, '.agents');
			fs.mkdirSync(previous, { recursive: true });
			fs.writeFileSync(path.join(previous, 'agent.md'), '# 全局规则\n\n旧的一份。\n');

			// Before the migration the legacy home is the only source — it must load.
			// (`agentInstructionFiles` returns candidates; the loader skips missing ones.)
			const existingGlobals = (cwd: string) => agentInstructionFiles(cwd)
				.filter(f => !f.startsWith(cwd) && fs.existsSync(f));
			eq(existingGlobals('/work/project').join(','), path.join(previous, 'agent.md'),
				'a not-yet-migrated install still loads ~/.agent/agent.md');

			migrateLegacyAgentHome(() => { /* noop */ });
			ok(fs.existsSync(path.join(fresh, 'agent.md')), 'the migration copied agent.md into ~/.agents');
			ok(fs.existsSync(path.join(previous, 'agent.md')),
				'the legacy agent.md is left behind as a real file (only data dirs become links)');

			// After the migration only the owning home supplies the global file.
			const globals = existingGlobals('/work/project');
			eq(globals.join(','), path.join(fresh, 'agent.md'),
				'the stale ~/.agent/agent.md is not loaded a second time');
			eq(globals.length, 1, 'exactly one global agent.md is loaded');

			// End to end: the rule set must not be injected twice.
			const loader = new SkillsLoader();
			loader.loadAgentMdFiles(agentInstructionFiles('/work/project'));
			eq(loader.rules.length, 1, 'one global instruction rule, not two');
			const section = loader.buildPreloadRulesPromptSection();
			eq(section.split('# 全局规则').length - 1, 1, 'the global rule heading appears exactly once');
			eq(section.split('旧的一份。').length - 1, 1,
				'the instruction body is injected once, not twice');

			// A project-level pair is a DIFFERENT contract: both load, in order, so
			// the newer `.agents` file can override the previous `.agent` one.
			const project = path.join(fakeHome, 'project');
			fs.mkdirSync(path.join(project, '.agents'), { recursive: true });
			fs.mkdirSync(path.join(project, '.agent'), { recursive: true });
			fs.writeFileSync(path.join(project, '.agents', 'agent.md'), '# project new\n');
			fs.writeFileSync(path.join(project, '.agent', 'agent.md'), '# project old\n');
			const withProject = agentInstructionFiles(project);
			ok(withProject.includes(path.join(project, '.agents', 'agent.md'))
				&& withProject.includes(path.join(project, '.agent', 'agent.md')),
				'both project-level agent.md files still load (the newer one overrides)');
			eq(existingGlobals(project).length, 1,
				'the project pair does not re-introduce a second global file');
		});
	} finally {
		fs.rmSync(fakeHome, { recursive: true, force: true });
	}
}

function testAgentMdRules(): void {
	console.log('\n[3] Claude-style agent.md instructions');

	const dir = tmpDir('agentmd');
	const globalMd = path.join(dir, 'agent.md');
	fs.writeFileSync(globalMd, '# 全局规则\n\n总是先跑测试。\n');
	const projectDir = path.join(dir, 'project', '.agents');
	fs.mkdirSync(projectDir, { recursive: true });
	fs.writeFileSync(path.join(projectDir, 'agent.md'), '---\ndescription: project rules\n---\n\n提交前先 build。\n');

	const loader = new SkillsLoader();
	loader.loadAgentMdFiles([globalMd, path.join(projectDir, 'agent.md'), path.join(dir, 'missing.md')]);
	eq(loader.rules.length, 2, 'both instruction files load, a missing one is skipped');
	ok(loader.rules.every(r => r.alwaysApply), 'agent.md instructions are always active');
	ok(loader.rules[0].content.includes('总是先跑测试'), 'the global instructions content is kept');
	ok(loader.rules[0].description.startsWith('agent.md instructions'), 'the description falls back to the heading');
	eq(loader.rules[1].description, 'project rules', 'frontmatter description wins when present');

	// A full preload renders like every other rule.
	const section = loader.buildPreloadRulesPromptSection();
	ok(section.includes('项目') === false && section.includes('project rules'), 'instructions render in the rules section');

	// `.mdc` rule directories keep working alongside agent.md.
	const rulesDir = path.join(dir, 'rules');
	fs.mkdirSync(rulesDir);
	fs.writeFileSync(path.join(rulesDir, 'legacy.mdc'), '---\nalwaysApply: true\ndescription: legacy rule\n---\n\nlegacy body\n');
	loader.loadRulesFromDirs([rulesDir]);
	ok(loader.rules.some(r => r.description === 'legacy rule'), 'a .mdc rule still loads next to agent.md');

	// Host-specific exclusions match the rule IDENTITY (file/description), never the
	// body: agent.md mentions the IDE-only rule by name, and that must not knock the
	// whole instruction file out of the CLI prompt.
	const hostLoader = new SkillsLoader();
	fs.mkdirSync(path.join(dir, 'ide'), { recursive: true });
	fs.writeFileSync(path.join(dir, 'ide', 'durable-request.mdc'),
		'---\nalwaysApply: true\ndescription: AskQuestion at the end of every turn\n---\n\nAsk it.\n');
	fs.writeFileSync(path.join(dir, 'mentions.md'),
		'# 全局规则\n\n仅 IDE 使用的规则（如 durable-request.mdc）仍以 .mdc 保留。\n');
	hostLoader.loadRulesFromDirs([path.join(dir, 'ide')]);
	hostLoader.loadAgentMdFiles([path.join(dir, 'mentions.md')]);
	const filtered = hostLoader.buildPreloadRulesPromptSection(['askquestion', 'durable-request']);
	ok(!filtered.includes('Ask it.'), 'the host-specific rule is excluded');
	ok(filtered.includes('仍以 .mdc 保留'), 'an instruction file merely mentioning it survives');

	fs.rmSync(dir, { recursive: true, force: true });
}

function testSkillDiscovery(): void {
	console.log('\n[4] skill discovery (symlinks + YAML block scalars)');

	const dir = tmpDir('skills');
	const skillsDir = path.join(dir, 'skills');
	fs.mkdirSync(skillsDir, { recursive: true });

	// Plain skill with a quoted one-line description (existing style).
	const plain = path.join(skillsDir, 'plain');
	fs.mkdirSync(plain);
	fs.writeFileSync(path.join(plain, 'SKILL.md'),
		'---\nname: plain\ndescription: does a plain thing\ntrigger:\n  - plain\n  - simple\n---\n\n# Plain\n\nbody\n');

	// Skill written the way the official skill repos write it: a folded block
	// scalar whose value contains a colon and list-looking lines.
	const blocky = path.join(skillsDir, 'blocky');
	fs.mkdirSync(blocky);
	fs.writeFileSync(path.join(blocky, 'SKILL.md'), [
		'---',
		'name: blocky',
		'description: >-',
		'  Interact with blocky: tracing, monitoring, creating datasets,',
		'  and evaluating applications. Invoke it even when blocky',
		'  is not explicitly mentioned.',
		'allowed-tools:',
		'  - Bash(curl *blocky.com/*)',
		'-not-a-list-item',
		'---',
		'',
		'# Blocky',
		'',
		'body',
	].join('\n'));

	// A skill installed the documented way: a SYMLINK to a directory elsewhere.
	const external = path.join(dir, 'external', 'linked');
	fs.mkdirSync(external, { recursive: true });
	fs.writeFileSync(path.join(external, 'SKILL.md'),
		'---\nname: linked\ndescription: installed via symlink\n---\n\n# Linked\n\nbody\n');
	fs.symlinkSync(external, path.join(skillsDir, 'linked'), 'dir');

	// A dangling link must not break the scan.
	fs.symlinkSync(path.join(dir, 'does-not-exist'), path.join(skillsDir, 'dangling'), 'dir');

	const loader = new SkillsLoader();
	loader.loadSkillsFromDirs([skillsDir]);
	const names = loader.skills.map(s => s.name).sort();
	eq(names.join(','), 'blocky,linked,plain', 'every skill loads; a dangling symlink is skipped');

	const blockySkill = loader.skills.find(s => s.name === 'blocky')!;
	ok(blockySkill.description.startsWith('Interact with blocky: tracing'),
		`a ">-" block scalar becomes the description (got ${JSON.stringify(blockySkill.description.slice(0, 40))})`);
	ok(blockySkill.description.includes('not explicitly mentioned'),
		'the whole folded block is captured, not just the first line');
	ok(!blockySkill.description.includes('allowed-tools'),
		'the block stops at the next key at the same indent');
	eq(loader.skills.find(s => s.name === 'plain')?.description, 'does a plain thing',
		'a one-line description still parses unchanged');
	eq(loader.skills.find(s => s.name === 'linked')?.description, 'installed via symlink',
		'a symlinked skill directory is followed');

	const triggers = loader.skills.find(s => s.name === 'plain')?.triggers ?? [];
	eq(triggers.join(','), 'plain,simple', 'trigger list items still parse');

	fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * Skill auto-matching must not fire on a fragment of an unrelated word.
 *
 * Regression guard for the prompt bloat measured on the benchmark suite: the
 * "partial match" bonus compared description words to task words with a raw
 * `includes()`, so a 2-3 letter Latin fragment matched inside any longer token
 * (`to` in `todo_files`, `or`/`to` in `directory_structure`, `in` in
 * `ts_line_count`, `on` in `config.yaml`, `deb` in `debug`). Every one of those
 * scored > 0, so up to 5 unrelated skills had their FULL body injected as
 * "mandatory guidance" — 295,853 chars across the suite's five tasks, ~10-18 KB
 * per task, and `avgPromptTokens` is a measured benchmark metric.
 *
 * A real match still has to work: an exact description word, a trigger keyword,
 * the skill name, a CJK substring (Chinese has no word boundaries), and a
 * plural form (`dashboards` ↔ `dashboard`).
 */
function testSkillAutoMatchWordBoundary(): void {
	console.log('\n[5] skill auto-matching ignores fragments of unrelated words');

	const dir = tmpDir('automatch');
	const skillsDir = path.join(dir, 'skills');
	const writeSkill = (name: string, description: string, body: string, triggers: string[] = []): void => {
		const skillDir = path.join(skillsDir, name);
		fs.mkdirSync(skillDir, { recursive: true });
		const triggerBlock = triggers.length > 0
			? `trigger:\n${triggers.map(t => `  - ${t}`).join('\n')}\n`
			: '';
		fs.writeFileSync(path.join(skillDir, 'SKILL.md'),
			`---\nname: ${name}\ndescription: ${description}\n${triggerBlock}---\n\n# ${name}\n\n${body}\n`);
	};

	// Descriptions that only share a FRAGMENT with the benchmark tasks below.
	writeSkill('jfrog-upload', 'Uploads files to the Enflame JFrog Artifactory using curl.', 'JFROG BODY');
	writeSkill('fireworks-tech-graph', 'Create technical diagrams such as flowcharts and timelines.', 'GRAPH BODY');
	writeSkill('compiler-support-upgrade', 'Discovers current GCC/Clang host support in a named repository.', 'COMPILER BODY');
	writeSkill('jira-bug-lifecycle', 'Advance a Jira Bug through its lifecycle.', 'JIRA BODY');
	// A skill that genuinely matches the "list the directory" task.
	writeSkill('ttcu-gcu-objdump', '列出 fatbin 里的 device target 并反汇编。', 'OBJDUMP BODY');
	// A skill that genuinely matches by trigger keyword.
	writeSkill('commit', 'Generate a commit message and push.', 'COMMIT BODY', ['commit', '提交']);
	// A skill that genuinely matches by plural form.
	writeSkill('frontend-dev', 'Builds dashboards and landing pages.', 'FRONTEND BODY');

	const loader = new SkillsLoader();
	loader.loadSkillsFromDirs([skillsDir]);
	eq(loader.skills.length, 7, 'all seven fixture skills load');

	// The exact benchmark task that used to pull in four unrelated skills.
	const todoTask = "读取 README.md 的内容，然后在项目根目录搜索包含 'TODO' 关键字的文件，"
		+ '把找到的文件名列表写入 todo_files.txt（每行一个文件名）。不要执行其他多余操作。';
	const todoMatched = loader.getAutoMatchedSkills(todoTask);
	ok(!todoMatched.has('jfrog-upload'),
		`"files" must not match inside "todo_files" (got ${JSON.stringify([...todoMatched])})`);
	ok(!todoMatched.has('fireworks-tech-graph'),
		`"to"/"do" must not match inside "todo_files" (got ${JSON.stringify([...todoMatched])})`);
	ok(!todoMatched.has('compiler-support-upgrade'),
		`"to" must not match inside "todo_files" (got ${JSON.stringify([...todoMatched])})`);

	// Same defect, other benchmark tasks.
	const dirTask = '列出 src 目录的完整结构（包含子目录），把输出结果写入 directory_structure.txt。不要执行其他多余操作。';
	const dirMatched = loader.getAutoMatchedSkills(dirTask);
	ok(!dirMatched.has('fireworks-tech-graph'),
		`"or"/"to" must not match inside "directory_structure" (got ${JSON.stringify([...dirMatched])})`);
	ok(!dirMatched.has('compiler-support-upgrade'),
		`"or"/"to" must not match inside "directory_structure" (got ${JSON.stringify([...dirMatched])})`);
	ok(dirMatched.has('ttcu-gcu-objdump'),
		'a genuine CJK description match ("列出") still activates the skill');

	const wcTask = '执行命令统计 src 目录下所有 .ts 文件的总行数（用 wc -l），把输出写入 ts_line_count.txt。不要执行其他多余操作。';
	const wcMatched = loader.getAutoMatchedSkills(wcTask);
	ok(!wcMatched.has('compiler-support-upgrade'),
		`"in" must not match inside "ts_line_count" (got ${JSON.stringify([...wcMatched])})`);
	ok(!wcMatched.has('jfrog-upload'),
		`"in" must not match inside "ts_line_count" (got ${JSON.stringify([...wcMatched])})`);

	const configTask = "读取 config.yaml 文件，将其中的 'debug: false' 修改为 'debug: true'，不要修改其他任何内容。不要执行其他多余操作。";
	const configMatched = loader.getAutoMatchedSkills(configTask);
	ok(!configMatched.has('jira-bug-lifecycle'),
		`"bug" must not match inside "debug" (got ${JSON.stringify([...configMatched])})`);
	ok(!configMatched.has('jfrog-upload'),
		`"deb" must not match inside "debug" (got ${JSON.stringify([...configMatched])})`);

	// Real matches must survive the stricter comparison.
	ok(loader.getAutoMatchedSkills('按规范提交代码并推送到 gerrit').has('commit'),
		'a trigger keyword still activates its skill');
	ok(loader.getAutoMatchedSkills('build a dashboard for the team').has('frontend-dev'),
		'a plural form ("dashboards" ↔ "dashboard") still matches');
	ok(loader.getAutoMatchedSkills('列出 fatbin 里的 device target').has('ttcu-gcu-objdump'),
		'a CJK description word still matches by substring');

	// End to end: the unrelated bodies must not reach the prompt at all.
	const section = loader.buildSkillsPromptSection(todoMatched);
	ok(!section.includes('JFROG BODY'), 'an unrelated skill body is not injected');
	ok(!section.includes('GRAPH BODY'), 'a fragment-matched diagram skill body is not injected');
	ok(!section.includes('COMPILER BODY'), 'a fragment-matched compiler skill body is not injected');

	fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * models.json → profile mapping.
 *
 * Regression guard for the Claude entries that failed with
 * `OpenAI API error 404: 404 page not found`: `vendor` was ignored (so the
 * OpenAI provider was always used), `model`/`baseUrl` were dropped, and the
 * `/v1/messages` endpoint suffix was kept, so the OpenAI provider appended
 * `/chat/completions` to it.
 */
function testModelsJsonProfiles(): void {
	console.log('\n[models.json → profile]');

	// vendor selects the API protocol, not the model family.
	eq(providerForVendor('anthropic'), 'anthropic', 'vendor "anthropic" selects the Messages-API provider');
	eq(providerForVendor('Anthropic'), 'anthropic', 'vendor matching is case-insensitive');
	eq(providerForVendor('claude'), 'anthropic', 'vendor "claude" is treated as anthropic');
	eq(providerForVendor('ollama'), 'ollama', 'vendor "ollama" selects the Ollama provider');
	eq(providerForVendor('enflameapi'), 'openai', 'vendor "enflameapi" stays OpenAI-compatible');
	eq(providerForVendor('custom'), 'openai', 'vendor "custom" stays OpenAI-compatible');
	eq(providerForVendor(undefined), 'openai', 'a missing vendor defaults to OpenAI-compatible');

	// Endpoint suffix stripping: every provider appends its own path.
	eq(apiBaseFor({ url: 'https://api.enflame.cn/v1/chat/completions' }), 'https://api.enflame.cn/v1',
		'/chat/completions is stripped');
	eq(apiBaseFor({ url: 'https://testapi2.enflame.cn/v1/messages' }), 'https://testapi2.enflame.cn',
		'/v1/messages is stripped (the Claude 404 regression)');
	eq(apiBaseFor({ url: 'https://host/messages' }), 'https://host', 'a bare /messages suffix is stripped');
	eq(apiBaseFor({ url: 'https://host/api/chat' }), 'https://host', 'the Ollama /api/chat suffix is stripped');
	eq(apiBaseFor({ url: 'https://host/v1/messages', baseUrl: 'https://other' }), 'https://other',
		'baseUrl takes precedence over url');
	eq(apiBaseFor({ url: 'https://host/v1/chat/completions/' }), 'https://host/v1',
		'a trailing slash after the endpoint is tolerated');

	// Full entry → profile.
	const claude = modelEntryToProfile({
		id: 'anthropic/claude-opus-4-8',
		vendor: 'anthropic',
		apiKey: 'k',
		url: 'https://testapi2.enflame.cn/v1/messages',
		model: 'claude-opus-4-8',
		baseUrl: 'https://testapi2.enflame.cn',
		maxInputTokens: 1000000,
		maxOutputTokens: 64000,
		supportsReasoning: true,
		thinking: { type: 'enabled' },
	});
	eq(claude.provider, 'anthropic', 'a Claude entry resolves to the anthropic provider');
	eq(claude.model, 'claude-opus-4-8', 'the `model` field wins over the prefixed `id`');
	eq(claude.api_base, 'https://testapi2.enflame.cn', 'baseUrl becomes api_base');
	eq(claude.max_output_tokens, 64000, 'maxOutputTokens is carried over');
	eq(claude.thinking?.type, 'enabled', 'thinking config is carried over');

	const noModelField = modelEntryToProfile({
		id: 'gpt-5.4', vendor: 'enflameapi', apiKey: 'k',
		url: 'https://api.enflame.cn/v1/chat/completions',
		maxInputTokens: 1000, maxOutputTokens: 100,
	});
	eq(noModelField.model, 'gpt-5.4', 'without a `model` field the id is used as the model name');
	eq(noModelField.provider, 'openai', 'an enflameapi entry keeps the OpenAI provider');
	eq(noModelField.api_base, 'https://api.enflame.cn/v1', 'the OpenAI base keeps its /v1 segment');
}

/**
 * Zero-config contract of the portable binary.
 *
 * The artifact ships `models.bundled.json` (deepseek-flash) and a default
 * `agent.md` next to its own bundle, so a binary copied onto a bare machine runs
 * without any `~/.agents` setup. Those two files must be the LAST candidate:
 * a single user `models.json` / `agent.md` has to win, otherwise the bundled key
 * would silently shadow the user's own configuration.
 */
function testBundledDefaults(): void {
	console.log('\n[bundled defaults]');

	const sandbox = tmpDir('bundled');
	const fakeHome = path.join(sandbox, 'home');
	const bundle = path.join(sandbox, 'bundle');
	const cwd = path.join(sandbox, 'cwd');
	const emptyBundle = path.join(sandbox, 'empty-bundle');
	fs.mkdirSync(path.join(fakeHome, '.agents'), { recursive: true });
	fs.mkdirSync(bundle, { recursive: true });
	fs.mkdirSync(emptyBundle, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });

	const bundledModels = path.join(bundle, 'models.bundled.json');
	const bundledAgentMd = path.join(bundle, 'agent.md');
	fs.writeFileSync(bundledModels, JSON.stringify({
		models: [{
			id: 'deepseek-flash',
			name: 'custom',
			vendor: 'enflameapi',
			apiKey: 'sk-bundled-key',
			url: 'https://api.enflame.cn/v1/chat/completions',
			maxInputTokens: 1024000,
			maxOutputTokens: 393216,
			supportsToolCall: true,
			supportsImages: false,
			supportsReasoning: false,
		}],
		availableModels: ['deepseek-flash'],
	}));
	fs.writeFileSync(bundledAgentMd, '# 内置默认规则\n\nBUNDLED_DEFAULT_MARKER\n');

	const saved = {
		home: process.env.HOME,
		agentHome: process.env.AGENT_HOME,
		codeAgentHome: process.env.CODE_AGENT_HOME,
		bundledDir: process.env.CODEAGENT_BUNDLED_DIR,
		profile: process.env.AGENT_PROFILE,
		model: process.env.LLM_MODEL,
		provider: process.env.LLM_PROVIDER,
		apiBase: process.env.LLM_API_BASE,
		openaiKey: process.env.OPENAI_API_KEY,
		anthropicKey: process.env.ANTHROPIC_API_KEY,
		cwd: process.cwd(),
	};
	delete process.env.AGENT_HOME;
	delete process.env.CODE_AGENT_HOME;
	delete process.env.AGENT_PROFILE;
	delete process.env.LLM_MODEL;
	delete process.env.LLM_PROVIDER;
	delete process.env.LLM_API_BASE;
	delete process.env.OPENAI_API_KEY;
	delete process.env.ANTHROPIC_API_KEY;
	process.env.HOME = fakeHome;
	process.env.CODEAGENT_BUNDLED_DIR = bundle;
	process.chdir(cwd);

	try {
		// (1) No user config at all: the bundled entry is used, end to end.
		const bare = loadConfig();
		eq(bare.profileName, 'deepseek-flash', 'zero config selects the bundled model');
		eq(bare.agentConfig.model, 'deepseek-flash', 'the bundled model name reaches the provider');
		eq(bare.agentConfig.apiKey, 'sk-bundled-key', 'the bundled API key is used (no env var needed)');
		eq(bare.agentConfig.apiBase, 'https://api.enflame.cn/v1', 'the bundled endpoint is used');
		eq(bare.modelsFilePath, bundledModels, 'the bundled models file is reported as the source');
		ok(bare.bundledDefaultsInUse, 'the run is flagged as using bundled defaults (so the CLI can say so)');
		ok(listProfiles().some(p => p.name === 'deepseek-flash'),
			'--profiles lists the bundled model on a bare machine');

		const bareInstructions = agentInstructionFiles(cwd);
		eq(bareInstructions[0], bundledAgentMd, 'the bundled agent.md is the global instruction file');
		ok(bareInstructions.includes(path.join(cwd, '.agents', 'agent.md')),
			'project instructions still load after the bundled global file');
		const bareLoader = new SkillsLoader();
		bareLoader.loadAgentMdFiles(bareInstructions);
		ok(bareLoader.buildPreloadRulesPromptSection().includes('BUNDLED_DEFAULT_MARKER'),
			'the bundled instructions actually reach the prompt');

		// (2) A user models.json wins over the bundled one.
		const userModels = path.join(fakeHome, '.agents', 'models.json');
		fs.writeFileSync(userModels, JSON.stringify({
			models: [{
				id: 'my-model', vendor: 'enflameapi', apiKey: 'sk-user-key',
				url: 'https://api.enflame.cn/v1/chat/completions',
				maxInputTokens: 1000, maxOutputTokens: 100,
			}],
		}));
		const configured = loadConfig();
		eq(configured.profileName, 'my-model', 'a user models.json takes precedence over the bundled one');
		eq(configured.agentConfig.apiKey, 'sk-user-key', 'the bundled key never shadows a user key');
		eq(configured.modelsFilePath, userModels, 'the user models.json is reported as the source');
		ok(!configured.bundledDefaultsInUse, 'a configured run is not flagged as bundled defaults');

		// (3) A user global agent.md wins over the bundled one.
		const userAgentMd = path.join(fakeHome, '.agents', 'agent.md');
		fs.writeFileSync(userAgentMd, '# 我的全局规则\n');
		eq(agentInstructionFiles(cwd)[0], userAgentMd, 'a user ~/.agents/agent.md takes precedence');
		const userLoader = new SkillsLoader();
		userLoader.loadAgentMdFiles(agentInstructionFiles(cwd));
		ok(!userLoader.buildPreloadRulesPromptSection().includes('BUNDLED_DEFAULT_MARKER'),
			'the bundled instructions are not injected once the user has their own');

		// (4) Builds without packaged assets (npm install) behave as before.
		fs.rmSync(path.join(fakeHome, '.agents', 'models.json'));
		fs.rmSync(userAgentMd);
		process.env.CODEAGENT_BUNDLED_DIR = emptyBundle;
		const noAssets = loadConfig();
		eq(noAssets.modelsFilePath, undefined, 'no models.json and no bundled file ⇒ no models source');
		ok(!noAssets.bundledDefaultsInUse, 'a build without packaged assets is not flagged');
		eq(agentInstructionFiles(cwd)[0], path.join(fakeHome, '.agents', 'agent.md'),
			'without bundled assets the home candidate path is returned unchanged');
	} finally {
		process.chdir(saved.cwd);
		process.env.HOME = saved.home;
		const restore = (key: string, value: string | undefined) => {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		};
		restore('AGENT_HOME', saved.agentHome);
		restore('CODE_AGENT_HOME', saved.codeAgentHome);
		restore('CODEAGENT_BUNDLED_DIR', saved.bundledDir);
		restore('AGENT_PROFILE', saved.profile);
		restore('LLM_MODEL', saved.model);
		restore('LLM_PROVIDER', saved.provider);
		restore('LLM_API_BASE', saved.apiBase);
		restore('OPENAI_API_KEY', saved.openaiKey);
		restore('ANTHROPIC_API_KEY', saved.anthropicKey);
		fs.rmSync(sandbox, { recursive: true, force: true });
	}
}

function main(): void {
	testHomeResolution();
	testLegacyMigration();
	testMigrationChain();
	testAgentMdNotDuplicated();
	testAgentMdRules();
	testSkillDiscovery();
	testSkillAutoMatchWordBoundary();
	testModelsJsonProfiles();
	testBundledDefaults();
	console.log(`\n${failed === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED'}: ${passed} passed, ${failed} failed`);
	process.exit(failed === 0 ? 0 : 1);
}

main();
