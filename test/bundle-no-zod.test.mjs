// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vite-plus/test'

const checkout = resolve(import.meta.dirname, '..')
const esbuild = createRequire(join(checkout, 'package.json'))('esbuild')
const manifest = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'))
const dir = mkdtempSync(join(tmpdir(), 'cvx-bundle-no-zod-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const runtimeTargets = (entry) =>
	// oxlint-disable-next-line anti-slop/no-runtime-typeof -- Parse package.json export targets at their JSON boundary.
	typeof entry === 'string'
		? [entry]
		: Object.entries(entry).flatMap(([condition, target]) =>
				condition === 'types' ? [] : runtimeTargets(target),
			)

/**
 * Every package entry except the opt-in `./zod` and `./zod/classic` interop entries, as its `src/` file: the export's
 * built target with `dist/` mapped back to `src/`. Skipped: `./package.json`, the type-only component
 * `_generated` exports (no runtime target) and `./test`, the vitest-only helper that ships as source
 * and loads the built components from `dist/`, so it never reaches a Convex bundle.
 */
const coreEntries = [
	...new Set(
		Object.entries(manifest.exports)
			.filter(
				([path]) =>
					!['./package.json', './test'].includes(path) &&
					path !== './zod' &&
					!path.startsWith('./zod/'),
			)
			.flatMap(([, target]) => runtimeTargets(target))
			.map((target) => target.replace(/^\.\/dist\//, 'src/').replace(/\.(mjs|js)$/, '.ts')),
	),
]
/** The lint plugin runs in Node beside native oxc bindings, never in a Convex bundle. */
const nodeOnly = new Set(['src/oxlint.ts'])
const zodInputs = [/node_modules\/zod\//, /node_modules\/convex-helpers\/(dist\/)?server\/zod/]

/** Bundle a module that re-exports `entries` like Convex does, and return the input bytes by path. */
async function bundleInputs(name, entries, imports = [], node = false, source = undefined) {
	const entry = join(dir, `${name}.ts`)
	writeFileSync(
		entry,
		source ??
			[
				...imports.map((file) => `import '${join(checkout, file)}'\n`),
				...entries.map((file) => `export * from '${join(checkout, file)}'\n`),
			].join(''),
	)
	const result = await esbuild.build({
		absWorkingDir: checkout,
		entryPoints: [entry],
		bundle: true,
		platform: node ? 'node' : 'browser',
		format: 'esm',
		target: 'esnext',
		outfile: join(dir, `${name}.mjs`),
		conditions: ['convex', 'module'],
		treeShaking: true,
		logLevel: 'silent',
		// The optional native host module needs Metro's Flow transform, not esbuild.
		external: node
			? ['node:*', 'oxc-parser', 'oxc-resolver', '@oxlint/plugins', 'expo-sqlite']
			: ['node:*', 'expo-sqlite'],
		metafile: true,
	})
	const output = Object.values(result.metafile.outputs).find((item) => item.entryPoint)
	return Object.entries(output.inputs)
		.filter(([, { bytesInOutput }]) => bytesInOutput > 0)
		.map(([input, { bytesInOutput }]) => ({ input, bytes: bytesInOutput }))
}

function bytesMatching(inputs, patterns) {
	return inputs
		.filter(({ input }) => patterns.some((pattern) => pattern.test(input)))
		.reduce((sum, { bytes }) => sum + bytes, 0)
}

describe('v2 bundles', () => {
	it('derive the core entries from every package export except the interop entry', () => {
		expect(coreEntries).toContain('src/index.ts')
		expect(coreEntries).toContain('src/k.ts')
		for (const platform of ['browser', 'native', 'node', 'default'])
			expect(coreEntries).toContain(`src/sync/auto-${platform}.ts`)
		expect(coreEntries).toContain('src/components/foundation/convex.config.ts')
		expect(coreEntries).not.toContain('src/zod.ts')
		expect(coreEntries).not.toContain('src/zod-classic.ts')
		expect(coreEntries.length).toBeGreaterThan(25)
	})

	it.each(coreEntries)('contain no Zod or convex-helpers zod4 bytes from %s', async (entry) => {
		const inputs = await bundleInputs(entry.replaceAll('/', '_'), [entry], [], nodeOnly.has(entry))
		expect(bytesMatching(inputs, zodInputs)).toBe(0)
	})

	it('contain Zod once the interop entry is imported', async () => {
		const inputs = await bundleInputs('interop', [
			...coreEntries.filter((entry) => !nodeOnly.has(entry)),
			'src/zod.ts',
		])
		expect(bytesMatching(inputs, [zodInputs[0]])).toBeGreaterThan(0)
		// Ids convert to an own zod/mini schema, so convex-helpers' Zod adapter stays out.
		expect(bytesMatching(inputs, [zodInputs[1]])).toBe(0)
	})

	it('build the interop entry on zod/mini, well under the classic bundle', async () => {
		const inputs = await bundleInputs('interop-size', ['src/k.ts'], ['src/zod.ts'])
		// Classic Zod is over 700 KB here; zod/mini alone is 83,324 bytes, of which the tuple and never
		// constructors are about 4,300.
		const zodBytes = bytesMatching(inputs, [zodInputs[0]])
		console.info(`Zod interop entry: ${zodBytes} bytes`)
		expect(zodBytes).toBeLessThan(85_000)
		expect(bytesMatching(inputs, [/node_modules\/zod\/v4\/classic\//])).toBe(0)
		expect(bytesMatching(inputs, [/node_modules\/convex-helpers\//])).toBe(0)
		expect(bytesMatching(inputs, [/node_modules\/zod\/v4\/mini\//])).toBeGreaterThan(0)
		expect(bytesMatching(inputs, [/node_modules\/zod\/v4\/locales\//])).toBe(0)
	})

	it('tree-shakes classic output with zero non-English locale bytes', async () => {
		const base = `import { k } from '${join(checkout, 'src/k.ts')}';\n`
		const classic = await bundleInputs(
			'classic-entry',
			[],
			[],
			false,
			base +
				`import { toZod } from '${join(checkout, 'src/zod-classic.ts')}';\nexport const schema = toZod(k.object({ name: k.string() }));`,
		)
		const injected = await bundleInputs(
			'classic-namespace',
			[],
			[],
			false,
			base +
				`import { toZod } from '${join(checkout, 'src/zod.ts')}';\nimport * as z from '${join(checkout, 'node_modules/zod/index.js')}';\nexport const schema = toZod(k.object({ name: k.string() }), { zod: z });`,
		)
		const classicBytes = bytesMatching(classic, [zodInputs[0]])
		const injectedBytes = bytesMatching(injected, [zodInputs[0]])
		console.info(
			`Classic entry: ${classicBytes} Zod bytes; namespace option: ${injectedBytes} Zod bytes`,
		)
		// Classic Zod's own schemas import English; every other locale must be removed.
		expect(bytesMatching(classic, [/node_modules\/zod\/v4\/locales\/(?!en\.)/])).toBe(0)
		expect(classicBytes).toBeLessThan(injectedBytes)
		// Measured 219,220 Zod bytes; allow about 10% for dependency changes.
		expect(classicBytes).toBeLessThan(242_000)
	})

	it('keep the interop entry when it is imported only for its side effect', async () => {
		const inputs = await bundleInputs('side-effect', ['src/k.ts'], ['src/zod.ts'])
		expect(bytesMatching(inputs, [zodInputs[0]])).toBeGreaterThan(0)
		expect(bytesMatching(inputs, [/src\/zod\.ts$/])).toBeGreaterThan(0)
	})

	it.each(['src/index.ts', 'src/k.ts', 'dist/index.mjs', 'dist/k.mjs'])(
		'keeps JSON Schema converter bytes out of k-only imports from %s',
		async (entry) => {
			const inputs = await bundleInputs(
				entry.replaceAll('/', '_'),
				[],
				[],
				false,
				`import { k } from '${join(checkout, entry)}'; export const schema = k.object({ x: k.string() });`,
			)
			expect(bytesMatching(inputs, [/(?:src|dist)\/json-schema\.(?:ts|mjs)$/])).toBe(0)
		},
	)

	it('keep server code and Zod out of the browser-safe cvx-kit/filters entry', async () => {
		const inputs = await bundleInputs('filters', ['src/filters.ts'])
		expect(bytesMatching(inputs, zodInputs)).toBe(0)
		const server = [
			/node_modules\/convex\/dist\/esm\/server\//,
			/node_modules\/convex-helpers\//,
			/node_modules\/@noble\//,
			/src\/querying\/(?!shared\/)/,
			/src\/(table|registration|zod[^/]*)\.ts$/,
		]
		expect(inputs.filter(({ input }) => server.some((pattern) => pattern.test(input)))).toEqual([])
		expect(bytesMatching(inputs, [/src\/querying\/shared\/contract\.ts$/])).toBeGreaterThan(0)
	})
})

describe('v1 removal', () => {
	/** Every TypeScript source file under src/, relative to the checkout. */
	function sourceFiles(folder = join(checkout, 'src')) {
		return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
			const path = join(folder, entry.name)
			if (entry.isDirectory()) return sourceFiles(path)
			return /\.tsx?$/.test(entry.name) ? [relative(checkout, path)] : []
		})
	}
	const zodImport =
		/(?:from|import)\s*\(?\s*['"](?:zod(?:\/[^'"]*)?|convex-helpers\/server\/zod4)['"]/

	it('limits Zod imports to the opt-in interop modules', () => {
		const importing = sourceFiles().filter((file) =>
			zodImport.test(readFileSync(join(checkout, file), 'utf8')),
		)
		expect(importing.sort()).toEqual([
			'src/zod-classic-convert.ts',
			'src/zod-convert.ts',
			'src/zod-registry.ts',
		])
		const mini = readFileSync(join(checkout, 'src/zod-convert.ts'), 'utf8')
		expect(mini).toMatch(/import type \* as classic from 'zod'/)
		expect(mini).not.toMatch(/import (?!type)[^\n]+ from 'zod'/)
		const classic = readFileSync(join(checkout, 'src/zod-classic-convert.ts'), 'utf8')
		expect(classic).toMatch(/import \{[^}]+\} from 'zod'/s)
		expect(classic).not.toMatch(/import (?:\*|[\w]+[, ])[^\n]*from 'zod'/)
		expect(classic).not.toContain('zod/mini')
	})

	it('publishes no ./zod-table entry and keeps zod an optional peer', () => {
		expect(manifest.exports['./zod-table']).toBeUndefined()
		expect(manifest.peerDependenciesMeta.zod).toEqual({ optional: true })
	})
})
