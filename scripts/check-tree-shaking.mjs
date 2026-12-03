#!/usr/bin/env node
/** Built-package gate. Build first; this script never builds or updates budgets.
 * node scripts/check-tree-shaking.mjs [root|dist|package.tgz] [--output result.json]
 * --tools-dir DIR locates already-installed tooling (useful for isolated audits).
 * --self-test runs real bundler negative controls without a package build.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { builtinModules, createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'

const args = process.argv.slice(2)
function option(name, fallback) {
	const i = args.indexOf(name)
	if (i < 0) return fallback
	if (!args[i + 1] || args[i + 1].startsWith('--')) throw Error(`Missing value for ${name}`)
	return args.splice(i, 2)[1]
}
const output = path.resolve(
	option('--output', null) ??
		path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cvx-tree-results-')), 'results.json'),
)
const toolsDir = option('--tools-dir', null)
const budgetsPath = path.resolve(
	option('--budgets', fileURLToPath(new URL('./tree-shaking-budgets.json', import.meta.url))),
)
const selfTest = args.includes('--self-test')
if (selfTest) args.splice(args.indexOf('--self-test'), 1)
if (args.length > 1 || args.some((a) => a.startsWith('--'))) throw Error('Unexpected argument')
const requireTool = createRequire(
	toolsDir ? path.join(path.resolve(toolsDir), 'package.json') : import.meta.url,
)
const esbuild = requireTool('esbuild')
const { rollup } = requireTool('rollup')
const { nodeResolve } = requireTool('@rollup/plugin-node-resolve')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cvx-tree-check-'))
const report = {
	schemaVersion: 1,
	budgets: budgetsPath,
	versions: { esbuild: esbuild.version, rollup: requireTool('rollup/package.json').version },
	inventory: [],
	cases: [],
	registrations: [],
	zodProbes: [],
	typeProbes: [],
	negativeControls: [],
	failures: [],
}
const browserGlobals = [
	'window',
	'document',
	'navigator',
	'indexedDB',
	'localStorage',
	'sessionStorage',
	'HTMLElement',
	'Worker',
	'BroadcastChannel',
]
const defines = {
	'process.env.NODE_ENV': '"production"',
	...Object.fromEntries(
		browserGlobals.flatMap((s) => [
			[s, `__CVX_FORBIDDEN_${s}__`],
			[`globalThis.${s}`, `__CVX_FORBIDDEN_${s}__`],
		]),
	),
}
const callbacks = new Set([
	'Triggers',
	'appendOnly',
	'createTriggers',
	'noDelete',
	'timestamps',
	'triggerContext',
	'tenantOwnership',
])
const engine = /^dist\/sync\/(?:collection|delivery|journal|ledger)(?:[/.]|$)/
const validator = /^dist\/k(?:\.mjs|\/)/
const peer = /^(?:react(?:-dom)?(?:\/|$)|@tanstack\/)/
const key = (b) => `${b.entry}[${b.condition}]#${b.export}`
const canonical = (p) => fs.realpathSync(p)
let root
let dependencies
const relative = (id) => path.relative(root, id).split(path.sep).join('/')
const external = (id) =>
	id.startsWith('node:') ||
	builtinModules.includes(id) ||
	dependencies.some((p) => id === p || id.startsWith(p + '/'))
const ownModules = (ids) =>
	[
		...new Set(
			ids.filter((id) => path.isAbsolute(id) && relative(id).startsWith('dist/')).map(relative),
		),
	].sort()
function serverCase(b) {
	return (
		b.entry === '.' ||
		(!['./react', './filters', './test', './oxlint'].includes(b.entry) &&
			!b.entry.startsWith('./sync')) ||
		b.entry === './sync/server'
	)
}
function boundaryFailures(b, result) {
	const failures = []
	const callback = callbacks.has(b.export) && ['.', './triggers'].includes(b.entry)
	const client =
		b.entry === './react' ||
		b.entry === './filters' ||
		b.entry === './sync' ||
		(b.entry.startsWith('./sync/') && b.entry !== './sync/server')
	for (const m of result.modules) {
		if (['./zod/core', './zod/classic/core'].includes(b.entry)) {
			if (/^dist\/(?:zod(?:-classic|-install)?|json-schema)\.mjs$/.test(m))
				failures.push(`pure Zod retains installation or JSON Schema module: ${m}`)
			if (
				b.export === 'kZodIds' &&
				!['dist/zod-registry.mjs', 'dist/zod-core.mjs', 'dist/zod-classic-core.mjs'].includes(m)
			)
				failures.push(`Zod registry retains converter module: ${m}`)
		}
		if (callback && b.export !== 'tenantOwnership' && validator.test(m))
			failures.push(`callback retains validator namespace: ${m}`)
		if (
			serverCase(b) &&
			(/^dist\/react(?:\.mjs|\/(?!failures\.mjs$))/.test(m) ||
				/^dist\/sync\/(?:(?:collection|delivery|journal|ledger|lazy|kit|browser)(?:[/.]|$)|auto-|adapters\/browser)/.test(
					m,
				))
		)
			failures.push(`server retains client module: ${m}`)
		if (b.entry === './react' && b.export === 'KitScope' && m.startsWith('dist/sync/'))
			failures.push(`KitScope retains sync module: ${m}`)
		if (
			client &&
			(/^dist\/(?:auth|table|registration)\.mjs$/.test(m) ||
				m.startsWith('dist/components/') ||
				m.startsWith('dist/sync/server'))
		)
			failures.push(`client retains server module: ${m}`)
	}
	if (serverCase(b)) {
		for (const id of result.imports)
			if (peer.test(id)) failures.push(`server imports client peer: ${id}`)
		if (result.code.includes('__CVX_FORBIDDEN_'))
			failures.push('server references free browser global')
	}
	if (b.entry === './sync' && ['createKit', 'kitCollection'].includes(b.export)) {
		for (const m of result.staticModules)
			if (engine.test(m)) failures.push(`engine in static startup graph: ${m}`)
	}
	return failures
}
function budgetFailures(result, budget) {
	if (!budget) return ['missing measured budget']
	return ['min', 'gzip']
		.filter(
			(k) =>
				!Number.isFinite(budget[`max${k === 'min' ? 'Min' : 'Gzip'}`]) ||
				result[k] > budget[`max${k === 'min' ? 'Min' : 'Gzip'}`],
		)
		.map((k) => `${k} bytes ${result[k]} exceed ${budget[`max${k === 'min' ? 'Min' : 'Gzip'}`]}`)
}
function staticChunks(chunks, start) {
	const seen = new Set()
	function visit(id) {
		if (seen.has(id)) return
		seen.add(id)
		if (!chunks[id]) throw Error(`Unresolved static output ${id}`)
		for (const imp of chunks[id].imports) {
			if (imp.external || imp.dynamic) continue
			const target = chunks[imp.path]
				? imp.path
				: path.posix.normalize(path.posix.join(path.posix.dirname(id), imp.path))
			visit(target)
		}
	}
	visit(start)
	return [...new Set([...seen].flatMap((id) => chunks[id].modules))].sort()
}
async function bundle(bundler, source, split = false, detectBrowserGlobals = false) {
	const buildDefines = detectBrowserGlobals ? defines : { 'process.env.NODE_ENV': '"production"' }
	let code, modules, imports, staticModules
	if (bundler === 'esbuild') {
		const result = await esbuild.build({
			stdin: { contents: source, sourcefile: 'consumer.mjs', resolveDir: root },
			absWorkingDir: root,
			outdir: path.join(temporary, 'out'),
			bundle: true,
			treeShaking: true,
			minify: true,
			splitting: split,
			write: false,
			metafile: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			external: [...dependencies, ...builtinModules, 'node:*'],
			define: buildDefines,
			logLevel: 'silent',
		})
		const chunks = Object.fromEntries(
			Object.entries(result.metafile.outputs).map(([id, v]) => [
				id,
				{
					modules: ownModules(
						Object.entries(v.inputs)
							.filter(([, i]) => i.bytesInOutput > 0)
							.map(([p]) => path.resolve(root, p)),
					),
					imports: v.imports.map((i) => ({ ...i, dynamic: i.kind === 'dynamic-import' })),
				},
			]),
		)
		const start = Object.entries(result.metafile.outputs).find(([, v]) =>
			['consumer.mjs', '<stdin>'].includes(v.entryPoint),
		)?.[0]
		modules = [...new Set(Object.values(chunks).flatMap((v) => v.modules))].sort()
		imports = [
			...new Set(
				Object.values(chunks).flatMap((v) =>
					v.imports.filter((i) => i.external).map((i) => i.path),
				),
			),
		].sort()
		staticModules = staticChunks(chunks, start)
		code = result.outputFiles.map((f) => f.text).join('\n')
	} else {
		const build = await rollup({
			input: 'cvx-consumer',
			external,
			plugins: [
				{
					name: 'consumer',
					resolveId(id) {
						if (id === 'cvx-consumer') return id
					},
					load(id) {
						if (id === 'cvx-consumer') return source
					},
				},
				nodeResolve({ exportConditions: ['production'], preferBuiltins: true }),
			],
			onwarn(warning) {
				if (warning.code === 'UNRESOLVED_IMPORT') throw Error(warning.message)
			},
		})
		try {
			const result = await build.generate({ format: 'esm', inlineDynamicImports: !split })
			const outputs = result.output.filter((v) => v.type === 'chunk')
			const chunks = Object.fromEntries(
				outputs.map((v) => [
					v.fileName,
					{
						modules: ownModules(
							Object.entries(v.modules)
								.filter(([, m]) => m.renderedLength > 0)
								.map(([id]) => id),
						),
						imports: v.imports.map((id) => ({
							path: id,
							external: !outputs.some((o) => o.fileName === id),
							dynamic: false,
						})),
					},
				]),
			)
			modules = [...new Set(Object.values(chunks).flatMap((v) => v.modules))].sort()
			imports = [
				...new Set(
					outputs.flatMap((v) => [...v.imports, ...v.dynamicImports]).filter((id) => !chunks[id]),
				),
			].sort()
			staticModules = staticChunks(chunks, outputs.find((v) => v.isEntry).fileName)
			code = (
				await Promise.all(
					outputs.map((v) =>
						esbuild.transform(v.code, {
							minify: true,
							format: 'esm',
							define: buildDefines,
							legalComments: 'none',
						}),
					),
				)
			)
				.map((v) => v.code)
				.join('\n')
		} finally {
			await build.close()
		}
	}
	return {
		min: Buffer.byteLength(code),
		gzip: gzipSync(code).length,
		modules,
		imports,
		staticModules,
		code,
	}
}
async function inventory(pkg) {
	async function walk(entry, value, conditions = []) {
		if (value === null) return
		if (Array.isArray(value))
			throw Error(`Export fallback arrays require explicit coverage: ${entry}`)
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Decode package.json's recursive export-path/condition-object union at its input boundary.
		if (typeof value !== 'string') {
			if (Object.getPrototypeOf(value) !== Object.prototype)
				throw Error(`Invalid export condition object: ${entry}`)
			for (const [condition, target] of Object.entries(value))
				if (condition !== 'types') await walk(entry, target, [...conditions, condition])
			return
		}
		const condition = conditions
			.filter((c, i) => !(i === conditions.length - 1 && ['import', 'default'].includes(c)))
			.join('/')
		const row = { entry, condition, conditions, file: value }
		if (
			report.inventory.some(
				(i) => i.entry === entry && i.condition === condition && i.file !== value,
			)
		)
			row.condition = conditions.join('/')
		if (entry.includes('*') || value.includes('*'))
			throw Error(`Export patterns require explicit expansion: ${entry}`)
		if (entry === './package.json') row.excluded = 'package metadata'
		else if (entry === './test' && value === './src/test.ts')
			row.excluded = 'Vite-only source test helper (import.meta.glob)'
		else if (/\.d\.[cm]?ts$/.test(value)) row.excluded = 'type-only target'
		else {
			if (!value.startsWith('./dist/'))
				throw Error(`Unreviewed runtime target outside dist: ${entry} -> ${value}`)
			const result = await esbuild.build({
				entryPoints: [path.join(root, value)],
				absWorkingDir: root,
				bundle: true,
				packages: 'external',
				write: false,
				metafile: true,
				format: 'esm',
				logLevel: 'silent',
			})
			row.exports = Object.values(result.metafile.outputs)[0].exports
			if (!row.exports.length) row.exports = ['(side-effects)']
		}
		const duplicate = report.inventory.find(
			(i) => i.entry === entry && i.condition === row.condition && i.file === value,
		)
		if (duplicate) (duplicate.aliasConditions ||= []).push(conditions)
		else report.inventory.push(row)
	}
	for (const [entry, target] of Object.entries(pkg.exports)) {
		const before = report.inventory.length
		await walk(entry, target)
		if (report.inventory.length === before)
			report.inventory.push({ entry, excluded: 'type-only entry' })
	}
}
async function negativeControls() {
	for (const bundler of ['esbuild', 'rollup']) {
		// Isolated fixtures only: the package being checked is never modified.
		const fixture = path.join(temporary, bundler)
		fs.mkdirSync(path.join(fixture, 'dist/k'), { recursive: true })
		fs.mkdirSync(path.join(fixture, 'dist/sync'), { recursive: true })
		fs.writeFileSync(
			path.join(fixture, 'dist/sync/collection.mjs'),
			'export function engine() { return 42; }',
		)
		fs.writeFileSync(
			path.join(fixture, 'dist/k/negative-control.mjs'),
			`import {useState} from 'react'; import {engine} from '../sync/collection.mjs'; export const value = [window.location, useState, engine];`,
		)
		const saved = root
		root = canonical(fixture)
		const result = await bundle(
			bundler,
			`import {value as X} from ${JSON.stringify(path.join(root, 'dist/k/negative-control.mjs'))}; console.log(X);`,
			false,
			true,
		)
		const budget = budgetFailures(result, { maxMin: 0, maxGzip: 0 })
		const boundaries = boundaryFailures({ entry: './triggers', export: 'appendOnly' }, result)
		const scopeBoundaries = boundaryFailures({ entry: './react', export: 'KitScope' }, result)
		const startupBoundaries = boundaryFailures({ entry: './sync', export: 'createKit' }, result)
		const dynamic = await bundle(
			bundler,
			`async function X() { return import(${JSON.stringify(path.join(root, 'dist/sync/collection.mjs'))}); } console.log(X);`,
			true,
		)
		const dynamicBoundaries = boundaryFailures({ entry: './sync', export: 'createKit' }, dynamic)
		fs.writeFileSync(
			path.join(fixture, 'dist/auth.mjs'),
			'export function server() { return Date.now(); }',
		)
		const serverImport = await bundle(
			bundler,
			`import {server} from ${JSON.stringify(path.join(root, 'dist/auth.mjs'))}; console.log(server);`,
		)
		const clientEntries = [
			'./filters',
			'./sync/browser',
			'./sync/sqlite',
			'./sync/expo',
			'./sync/auto',
		]
		const clientBoundaries = clientEntries.map((entry) => ({
			entry,
			failures: boundaryFailures({ entry, export: 'fixture', condition: 'browser' }, serverImport),
		}))
		for (const name of ['zod-convert', 'zod-install', 'json-schema'])
			fs.writeFileSync(
				path.join(fixture, `dist/${name}.mjs`),
				'export function retained() { return Date.now(); }',
			)
		const registryConverter = await bundle(
			bundler,
			`import {retained} from ${JSON.stringify(path.join(root, 'dist/zod-convert.mjs'))}; console.log(retained);`,
		)
		const registryBoundaries = boundaryFailures(
			{ entry: './zod/core', export: 'kZodIds' },
			registryConverter,
		)
		const installedConverter = await bundle(
			bundler,
			`import {retained as install} from ${JSON.stringify(path.join(root, 'dist/zod-install.mjs'))}; import {retained as json} from ${JSON.stringify(path.join(root, 'dist/json-schema.mjs'))}; console.log(install, json);`,
		)
		const pureBoundaries = boundaryFailures(
			{ entry: './zod/core', export: 'toZod' },
			installedConverter,
		)
		root = saved
		const caught =
			budget.length === 2 &&
			boundaries.some((s) => s.includes('validator namespace')) &&
			boundaries.some((s) => s.includes('free browser global')) &&
			boundaries.some((s) => s.includes('client peer')) &&
			scopeBoundaries.some((s) => s.includes('KitScope')) &&
			startupBoundaries.some((s) => s.includes('engine in static')) &&
			clientBoundaries.every((b) => b.failures.some((s) => s.includes('client retains server'))) &&
			dynamicBoundaries.length === 0 &&
			dynamic.modules.some((m) => engine.test(m)) &&
			registryBoundaries.some((s) => s.includes('registry retains converter')) &&
			pureBoundaries.some((s) => s.endsWith('dist/zod-install.mjs')) &&
			pureBoundaries.some((s) => s.endsWith('dist/json-schema.mjs'))
		report.negativeControls.push({
			bundler,
			caught,
			budget,
			boundaries,
			scopeBoundaries,
			startupBoundaries,
			clientBoundaries,
			registryBoundaries,
			pureBoundaries,
			deferredEngineAllowed: dynamicBoundaries.length === 0,
			deferredStaticModules: dynamic.staticModules,
			min: result.min,
			gzip: result.gzip,
			modules: result.modules,
			imports: result.imports,
		})
		if (!caught)
			report.failures.push(`${bundler}: negative controls did not detect injected regression`)
	}
}
async function registrations() {
	const resolutions = new Map()
	const resolvePeer = (id) => {
		if (resolutions.has(id)) return resolutions.get(id)
		const parents = [pathToFileURL(path.join(root, 'package.json')).href, import.meta.url]
		if (toolsDir)
			parents.push(pathToFileURL(path.join(path.resolve(toolsDir), 'package.json')).href)
		for (const parent of parents) {
			try {
				const resolved = execFileSync(
					process.execPath,
					[
						'--experimental-import-meta-resolve',
						'--input-type=module',
						'-e',
						'console.log(import.meta.resolve(process.argv[1], process.argv[2]))',
						id,
						parent,
					],
					{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
				).trim()
				resolutions.set(id, resolved)
				return resolved
			} catch {
				/* Try the next installed peer location. */
			}
		}
		throw Error(`Registration probe cannot resolve installed peer ${id}`)
	}
	async function execute(result, name) {
		// Keep peers external while making executable probes resolve outside an extracted tarball.
		let code = result.code
		for (const id of result.imports)
			if (!id.startsWith('node:')) {
				const resolved = resolvePeer(id)
				code = code
					.replaceAll(JSON.stringify(id), JSON.stringify(resolved))
					.replaceAll(`'${id}'`, JSON.stringify(resolved))
			}
		const file = path.join(temporary, `${name}.mjs`)
		fs.writeFileSync(file, (await esbuild.transform(code, { minify: false, format: 'esm' })).code)
		try {
			execFileSync(process.execPath, [file], { stdio: 'pipe', timeout: 30000 })
			return { passed: true }
		} catch (error) {
			return { passed: false, error: String(error.stderr || error.message).slice(-4000) }
		}
	}
	for (const entry of ['./zod', './zod/classic', './json-schema']) {
		const row = report.inventory.find((i) => i.entry === entry && i.exports)
		const k = report.inventory.find((i) => i.entry === './k' && i.exports)
		if (!row || !k) throw Error(`Missing registration entry ${entry}`)
		for (const bundler of ['esbuild', 'rollup']) {
			try {
				const assertion = entry.startsWith('./zod')
					? `const value = schema.toZod(); if (value.parse('ok') !== 'ok') throw Error('Zod registration lost');`
					: `const value = schema['~standard'].jsonSchema.input({target:'draft-2020-12'}); if (value.type !== 'string') throw Error('JSON Schema registration lost');`
				const consumer = `import {k} from ${JSON.stringify(path.join(root, k.file))}; const schema = k.string(); ${assertion}`
				const result = await bundle(
					bundler,
					`import ${JSON.stringify(path.join(root, row.file))}; ${consumer}`,
				)
				const execution = await execute(result, `${bundler}-${entry.slice(2).replaceAll('/', '-')}`)
				const omitted = await bundle(bundler, consumer)
				const negative = await execute(
					omitted,
					`${bundler}-${entry.slice(2).replaceAll('/', '-')}-omitted`,
				)
				const { code: _code, ...measurement } = result
				report.registrations.push({
					entry,
					bundler,
					...execution,
					...measurement,
					omittedImportControl: {
						caught: !negative.passed,
						error: negative.error,
						min: omitted.min,
						gzip: omitted.gzip,
						modules: omitted.modules,
					},
				})
				if (!execution.passed)
					report.failures.push(`${entry}/${bundler}: side-effect-only registration failed`)
				if (negative.passed)
					report.failures.push(
						`${entry}/${bundler}: registration assertion passes without side-effect import`,
					)
			} catch (error) {
				report.registrations.push({ entry, bundler, passed: false, error: error.message })
				report.failures.push(`${entry}/${bundler}: ${error.message}`)
			}
		}
	}

	const entryFile = (entry) => {
		const row = report.inventory.find((i) => i.entry === entry && i.exports)
		if (!row) throw Error(`Missing Zod probe entry ${entry}`)
		return JSON.stringify(path.join(root, row.file))
	}
	const setup = `import assert from 'node:assert/strict'; import {k} from ${entryFile('./k')};
const schema = k.string(); let prototype = Object.getPrototypeOf(schema);
while (!Object.hasOwn(prototype, 'toZod')) prototype = Object.getPrototypeOf(prototype);
const before = Object.getOwnPropertyDescriptor(prototype, 'toZod');`
	const stub = `assert.throws(() => schema.toZod(), {message: "k: .toZod() needs the Zod interop entry; add \\u0060import 'cvx-kit/zod'\\u0060 first"});`
	const probes = [
		{
			name: 'pure-conversion',
			source: `${setup}
import * as mini from ${entryFile('./zod/core')};
import * as classic from ${entryFile('./zod/classic/core')};
${stub}
const task = k.object({name: k.string().trim().min(1), owner: k.id('users')});
assert.deepEqual(mini.toZod(task).parse({name: ' hi ', owner: 'u1'}), {name: 'hi', owner: 'u1'});
assert.equal(mini.toZod(task).safeParse({name: '', owner: 'u1'}).success, false);
assert.equal(classic.toZod(schema).optional().parse(undefined), undefined);
assert.equal(mini.kZodIds, classic.kZodIds);
for (const converter of [mini.toZod, classic.toZod]) assert.deepEqual(mini.kZodIds.get(converter(k.id('users'))), {tableName: 'users'});
assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, 'toZod'), before);`,
		},
		{
			name: 'explicit-installation',
			source: `${setup}
import {installZod} from ${entryFile('./zod/install')};
${stub}
installZod(); const installed = Object.getOwnPropertyDescriptor(prototype, 'toZod');
assert.notEqual(installed.value, before.value);
assert.equal(schema.toZod().parse('old'), 'old');
assert.equal(k.string().toZod().parse('new'), 'new');
assert.equal('optional' in schema.toZod(), false);
installZod(); assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, 'toZod'), installed);`,
		},
		{
			name: 'legacy-identity',
			source: `${setup}
import * as mini from ${entryFile('./zod/core')};
import * as classic from ${entryFile('./zod/classic/core')};
import * as legacy from ${entryFile('./zod')};
import * as legacyClassic from ${entryFile('./zod/classic')};
import {installZod} from ${entryFile('./zod/install')};
assert.equal(legacy.toZod, mini.toZod);
assert.equal(legacy.toZodWithFactory, mini.toZodWithFactory);
assert.equal(legacyClassic.toZod, classic.toZod);
for (const entry of [classic, legacy]) assert.equal(entry.kZodIds, mini.kZodIds);
for (const converter of [mini.toZod, classic.toZod, legacy.toZod, legacyClassic.toZod]) assert.deepEqual(legacy.kZodIds.get(converter(k.id('users'))), {tableName: 'users'});
const installed = Object.getOwnPropertyDescriptor(prototype, 'toZod');
installZod(); assert.deepEqual(Object.getOwnPropertyDescriptor(prototype, 'toZod'), installed);
assert.equal(schema.toZod().parse('ok'), 'ok');
assert.equal('optional' in schema.toZod(), false);
assert.equal(legacyClassic.toZod(schema).optional().parse(undefined), undefined);`,
		},
	]
	// Native ESM resolves peers relative to copied dist, including extracted packages.
	// Keep the inspected target immutable and use the checker's installed tool/peer tree.
	const nativeRoot = path.join(temporary, 'native-zod-package')
	fs.mkdirSync(nativeRoot)
	fs.copyFileSync(path.join(root, 'package.json'), path.join(nativeRoot, 'package.json'))
	fs.cpSync(path.join(root, 'dist'), path.join(nativeRoot, 'dist'), { recursive: true })
	fs.symlinkSync(
		path.dirname(path.dirname(requireTool.resolve('typescript/package.json'))),
		path.join(nativeRoot, 'node_modules'),
		'dir',
	)
	const nativeSource = (source) =>
		source.replaceAll(
			JSON.stringify(path.join(root, 'dist')).slice(1, -1),
			JSON.stringify(path.join(nativeRoot, 'dist')).slice(1, -1),
		)
	for (const probe of probes)
		for (const bundler of ['esbuild', 'rollup', 'native-esm']) {
			try {
				const result =
					bundler === 'native-esm'
						? { code: nativeSource(probe.source), imports: [] }
						: await bundle(bundler, probe.source)
				const execution = await execute(result, `${bundler}-${probe.name}`)
				report.zodProbes.push({ name: probe.name, bundler, ...execution })
				if (!execution.passed)
					report.failures.push(`${probe.name}/${bundler}: Zod behavior proof failed`)
			} catch (error) {
				report.zodProbes.push({ name: probe.name, bundler, passed: false, error: error.message })
				report.failures.push(`${probe.name}/${bundler}: ${error.message}`)
			}
		}
}
function publishedZodTypes(pkg) {
	// A separate TS program per surface prevents global augmentation leaking between proofs.
	const fixture = path.join(temporary, 'published-zod-types')
	fs.mkdirSync(fixture)
	fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify(pkg))
	fs.cpSync(path.join(root, 'dist'), path.join(fixture, 'dist'), { recursive: true })
	fs.symlinkSync(
		path.dirname(path.dirname(requireTool.resolve('typescript/package.json'))),
		path.join(fixture, 'node_modules'),
		'dir',
	)
	const base = `import {k} from '${pkg.name}/k';
import {toZod} from '${pkg.name}/zod/core';
import {toZod as toClassicZod} from '${pkg.name}/zod/classic/core';
import type {input, output} from 'zod';
import type {GenericId} from 'convex/values';
import type {KZod, KClassicZod, KZodIdMeta} from '${pkg.name}/zod/core';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
const source = k.string().transform(value => value.length);
const mini = toZod(source); const classic = toClassicZod(source);
const checks: [Assert<Equal<input<typeof mini>, k.input<typeof source>>>, Assert<Equal<output<typeof mini>, k.output<typeof source>>>, Assert<Equal<input<typeof classic>, k.input<typeof source>>>, Assert<Equal<output<typeof classic>, k.output<typeof source>>>] = [true, true, true, true];
const id = toZod(k.id('users'));
const branded: Assert<Equal<output<typeof id>, GenericId<'users'>>> = true;
const miniAlias: KZod<typeof source> = mini; const classicAlias: KClassicZod<typeof source> = classic;
const meta: KZodIdMeta = {tableName: 'users'};
classic.optional(); void checks; void branded; void miniAlias; void classicAlias; void meta;`
	for (const [name, extra] of [
		['pure', `// @ts-expect-error Pure entries do not augment schema methods.\nsource.toZod();`],
		[
			'installer',
			`import {installZod} from '${pkg.name}/zod/install'; installZod(); const converted = source.toZod(); const valid: Assert<Equal<output<typeof converted>, number>> = true; void valid;`,
		],
		['legacy', `import '${pkg.name}/zod'; source.toZod();`],
		['legacy-classic', `import '${pkg.name}/zod/classic'; source.toZod();`],
	]) {
		const file = path.join(fixture, `${name}.mts`)
		fs.writeFileSync(file, `${base}\n${extra}\n`)
		try {
			execFileSync(
				process.execPath,
				[
					path.join(path.dirname(requireTool.resolve('typescript/package.json')), 'bin/tsc'),
					'--ignoreConfig',
					'--noEmit',
					'--strict',
					'--skipLibCheck',
					'--target',
					'ES2025',
					'--module',
					'NodeNext',
					'--moduleResolution',
					'NodeNext',
					'--types',
					'node',
					file,
				],
				{ encoding: 'utf8', stdio: 'pipe', timeout: 30000 },
			)
			report.typeProbes.push({ name, passed: true })
		} catch (error) {
			report.typeProbes.push({
				name,
				passed: false,
				error: String(error.stdout || error.stderr || error.message).slice(-4000),
			})
			report.failures.push(`${name}: published Zod type proof failed`)
		}
	}
}
try {
	root = path.resolve(args[0] || '.')
	if (/\.(tgz|tar\.gz)$/.test(root)) {
		const extraction = path.join(temporary, 'package-extraction')
		fs.mkdirSync(extraction)
		execFileSync('tar', ['-xzf', root, '-C', extraction])
		root = path.join(extraction, 'package')
	}
	if (path.basename(root) === 'dist') root = path.dirname(root)
	root = canonical(root)
	report.packageRoot = root
	const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
	dependencies = Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies })
	await negativeControls()
	if (!selfTest) {
		const budgets = JSON.parse(fs.readFileSync(budgetsPath, 'utf8'))
		await inventory(pkg)
		const measured = new Set()
		for (const item of report.inventory)
			for (const exp of item.exports || []) {
				const b = { ...item, export: exp }
				const id = key(b)
				measured.add(id)
				const source =
					exp === '(side-effects)'
						? `import ${JSON.stringify(path.join(root, b.file))};`
						: `import { ${exp} as X } from ${JSON.stringify(path.join(root, b.file))}; console.log(X);`
				for (const bundler of ['esbuild', 'rollup']) {
					try {
						const result = await bundle(bundler, source, false, serverCase(b))
						if (b.entry === './sync' && ['createKit', 'kitCollection'].includes(exp))
							result.staticModules = (await bundle(bundler, source, true)).staticModules
						const failures = [
							...budgetFailures(result, budgets.cases[id]?.[bundler]),
							...boundaryFailures(b, result),
						]
						const { code: _code, ...measurement } = result
						report.cases.push({
							key: id,
							entry: b.entry,
							condition: b.condition,
							export: exp,
							file: b.file,
							bundler,
							...measurement,
							budget: budgets.cases[id]?.[bundler] || null,
							failures,
						})
						for (const failure of failures) report.failures.push(`${id}/${bundler}: ${failure}`)
					} catch (error) {
						report.cases.push({ key: id, bundler, error: error.message })
						report.failures.push(`${id}/${bundler}: ${error.message}`)
					}
				}
			}
		for (const id of Object.keys(budgets.cases))
			if (!measured.has(id))
				report.failures.push(`Stale budget (export removed or condition changed): ${id}`)
		await registrations()
		publishedZodTypes(pkg)
	}
} catch (error) {
	report.failures.push(error.stack || error.message)
} finally {
	fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
	fs.rmSync(temporary, { recursive: true, force: true })
}
console.log(
	`${report.cases.length} bundle cases; ${report.registrations.length} registration probes; ${report.zodProbes.length} Zod behavior probes; ${report.typeProbes.length} declaration probes; ${report.failures.length} failures. Report: ${output}`,
)
for (const failure of report.failures) console.error(failure)
if (report.failures.length) process.exitCode = 1
