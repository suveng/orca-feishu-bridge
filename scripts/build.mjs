import * as esbuild from 'esbuild'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const watch = process.argv.includes('--watch')

/**
 * The plugin worker runs the Feishu WebSocket client and the Orca CLI, so it needs Node
 * modules that Orca does not provide. `dist/worker.mjs` is therefore committed: installing
 * the plugin from a Git URL must not require a build step on the user's machine.
 */
const config = {
  entryPoints: [path.join(root, 'src/worker.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: path.join(root, 'dist/worker.mjs'),
  minify: false,
  keepNames: true,
  sourcemap: false,
  logLevel: 'info',
  banner: {
    js: [
      "import { createRequire as __bundleCreateRequire } from 'node:module';",
      "import { fileURLToPath as __bundleFileURLToPath } from 'node:url';",
      "import __bundlePath from 'node:path';",
      'const require = __bundleCreateRequire(import.meta.url);',
      'const __filename = __bundleFileURLToPath(import.meta.url);',
      'const __dirname = __bundlePath.dirname(__filename);'
    ].join('\n')
  }
}

if (watch) {
  const ctx = await esbuild.context(config)
  await ctx.watch()
  console.log('[build] watching src/worker.ts → dist/worker.mjs')
} else {
  await esbuild.build(config)
  console.log('[build] dist/worker.mjs')
}
