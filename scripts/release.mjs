#!/usr/bin/env node
/**
 * 发一版：涨版本 → 重建 dist（版本/提交会被打进面板页脚）→ 写 CHANGELOG → 打 tag → 推。
 *
 *   npm run release -- patch          # 0.2.0 → 0.2.1
 *   npm run release -- minor          # 0.2.1 → 0.3.0
 *   npm run release -- major          # 0.3.0 → 1.0.0
 *   npm run release -- 0.4.2          # 指定版本
 *
 * 为什么值得这么做：Git 安装的插件靠版本号和 tag 分辨「装的是哪一版」。
 * Orca 装 Git 仓库时优先取最新的 vX.Y.Z tag，不涨版本就永远只能看提交。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const manifestPath = path.join(root, 'orca-plugin.json')
const packagePath = path.join(root, 'package.json')
const changelogPath = path.join(root, 'CHANGELOG.md')

function git(args, options = {}) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', ...options }).trim()
}

function fail(message) {
  console.error(`✗ ${message}`)
  process.exit(1)
}

const arg = process.argv[2]
if (!arg || ['-h', '--help'].includes(arg)) {
  console.log('用法：npm run release -- <patch|minor|major|x.y.z>')
  process.exit(arg ? 0 : 2)
}

// --- 预检：得在一个干净、已推送的分支上发版 ----------------------------------------------
if (git(['status', '--porcelain'])) fail('工作区有未提交的改动，先提交或 stash 再发版')
const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'])
if (branch !== 'main') fail(`当前在 ${branch}，发版请在 main 上`)
try {
  git(['fetch', '--quiet', 'origin', 'main'])
} catch {
  console.log('⚠ fetch origin 失败（网络/代理？），跳过「是否已推送」检查')
}
const head = git(['rev-parse', 'HEAD'])
const remote = git(['rev-parse', 'origin/main'])
if (head !== remote) fail(`HEAD ${head.slice(0, 7)} 还没推到 origin/main，先 push`)

// --- 算新版本 ------------------------------------------------------------------------------
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const current = String(manifest.version ?? '0.0.0')
const [major, minor, patch] = current.split('.').map((part) => Number.parseInt(part, 10))
let next
if (arg === 'patch') next = `${major}.${minor}.${patch + 1}`
else if (arg === 'minor') next = `${major}.${minor + 1}.0`
else if (arg === 'major') next = `${major + 1}.0.0`
else if (/^\d+\.\d+\.\d+$/.test(arg)) next = arg
else fail(`看不懂的版本参数：${arg}（要 patch / minor / major / x.y.z）`)

if (next === current) fail(`版本没变：${current}`)
const tag = `v${next}`
try {
  git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`])
  fail(`tag ${tag} 已经存在`)
} catch {
  // 期望的行为：tag 不存在
}

// --- 改版本 → 重建 -------------------------------------------------------------------------
manifest.version = next
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
pkg.version = next
writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`)
console.log(`版本 ${current} → ${next}，重建 dist…`)
execFileSync('npm', ['run', 'build'], { cwd: root, stdio: 'inherit' })

// --- CHANGELOG ----------------------------------------------------------------------------
let lastTag = ''
try {
  lastTag = git(['describe', '--tags', '--abbrev=0'])
} catch {
  lastTag = ''
}
const range = lastTag ? `${lastTag}..HEAD` : 'HEAD'
const commits = git(['log', '--no-merges', '--pretty=%s', range]).split('\n').filter(Boolean)
const date = new Date().toISOString().slice(0, 10)
const section = [`## ${tag} — ${date}`, '', ...commits.map((line) => `- ${line}`), ''].join('\n')
const existing = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : '# 更新记录\n\n'
writeFileSync(changelogPath, `${existing.trimEnd()}\n\n${section}`)

// --- 提交、打标签、推送 ---------------------------------------------------------------------
git(['add', '-A'])
git(['commit', '-m', `chore(release): ${tag}`])
git(['tag', '-a', tag, '-m', `${tag}\n\n${commits.slice(0, 20).join('\n')}`])
console.log(`已提交并打标签 ${tag}`)

const proxy = process.env.HTTPS_PROXY ?? 'http://127.0.0.1:7890'
const env = { ...process.env, HTTPS_PROXY: proxy }
git(['push', 'origin', 'main'], { env })
git(['push', 'origin', tag], { env })
console.log(`已推送 ${tag}`)
console.log('')
console.log('下一步（装到本机）：')
console.log('  npm run update-plugin        # 会取最新的 v' + next + ' tag')
