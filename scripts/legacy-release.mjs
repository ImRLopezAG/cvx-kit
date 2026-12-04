// Historical test inputs come from immutable npm artifacts, never local Git history.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'

const releases = {
	'2.0.0-rc.21':
		'sha512-Fd8C7ZjeoiSpn0YEgB+adCNc946w8bh7mGq1725b/zrn6VczukQs/gwGa4iB8SyT9v2NNYiN9/XJIQH177pqaA==',
	'0.1.35':
		'sha512-FucgCeb/9NgNlRkuloy7vF7DZgnQcjvY3+6EWfn8PtO2CgIytu/3ymnmgcU4Qqw4lCQ/leo4ECS2vt4aLzhn9Q==',
}

/** Verify cached bytes too: a cache hit must not bypass the release pin. */
export function extractPublishedRelease(
	version,
	{ cacheDir = join(tmpdir(), 'cvx-kit-legacy-releases'), sources = false } = {},
) {
	const integrity = releases[version]
	if (!integrity) throw new Error(`No pinned legacy release: ${version}`)
	mkdirSync(cacheDir, { recursive: true })
	const tarball = join(cacheDir, `cvx-kit-${version}.tgz`)
	function verify(bytes) {
		if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity)
			throw new Error(`Legacy cvx-kit@${version} integrity mismatch`)
	}
	if (!existsSync(tarball)) {
		const download = mkdtempSync(join(cacheDir, 'download-'))
		try {
			const file = join(download, 'release.tgz')
			execFileSync('curl', [
				'--fail',
				'--silent',
				'--show-error',
				'--location',
				'--max-time',
				'120',
				`https://registry.npmjs.org/cvx-kit/-/cvx-kit-${version}.tgz`,
				'--output',
				file,
			])
			verify(readFileSync(file))
			renameSync(file, tarball)
		} finally {
			rmSync(download, { recursive: true, force: true })
		}
	}
	verify(readFileSync(tarball))
	const temporary = mkdtempSync(join(tmpdir(), 'cvx-kit-legacy-'))
	const root = join(temporary, 'package')
	const cleanup = () => rmSync(temporary, { recursive: true, force: true })
	try {
		execFileSync('tar', ['-x', '-f', tarball, '-C', temporary])
		// The v1 request benchmark needs source-level attribution; its published
		// maps preserve the original sources. Runtime compatibility proofs use dist.
		function restore(directory) {
			for (const file of readdirSync(directory, { withFileTypes: true })) {
				const path = join(directory, file.name)
				if (file.isDirectory()) restore(path)
				else if (file.name.endsWith('.map')) {
					const map = JSON.parse(readFileSync(path, 'utf8'))
					for (const [i, source] of map.sources.entries()) {
						const target = resolve(dirname(path), source)
						if (
							!target.startsWith(join(root, 'src') + sep) ||
							map.sourcesContent?.[i] == null
						)
							continue
						mkdirSync(dirname(target), { recursive: true })
						writeFileSync(target, map.sourcesContent[i])
					}
				}
			}
		}
		if (sources) restore(join(root, 'dist'))
		symlinkSync(resolve(import.meta.dirname, '../node_modules'), join(root, 'node_modules'), 'dir')
		return { root, integrity, cleanup }
	} catch (cause) {
		cleanup()
		throw cause
	}
}
