#!/usr/bin/env node
// 生成在线更新清单 latest.json：应用启动时向它查询有没有新版本，并按平台拿到更新包的地址和签名。
// 只列出确实生成了签名的平台；三个主要平台缺任何一个就直接失败，不发出坏清单。
//
// 用法：node scripts/build-update-manifest.mjs <产物目录> <tag> <更新记录文件>  > latest.json
import fs from 'node:fs'
import path from 'node:path'

const [artifactsDir, tag, notesFile] = process.argv.slice(2)
if (!artifactsDir || !tag || !notesFile) {
  console.error('用法: node scripts/build-update-manifest.mjs <产物目录> <tag> <更新记录文件>')
  process.exit(1)
}

const repo = process.env.GITHUB_REPOSITORY || 'iTophua/iterminal'
const baseUrl = `https://github.com/${repo}/releases/download/${tag}/`
const version = tag.replace(/^v/, '')

// 清单里的平台名 → 发版构建产出的更新包。macOS 是 .app.tar.gz，Linux AppImage 直接用
// .AppImage，Windows 用 NSIS 的 setup.exe；用 deb 装的应用找带 -deb 后缀的那一项，可以没有
const PLATFORMS = [
  { target: 'darwin-aarch64', file: 'iTerminal.app.tar.gz', required: true },
  { target: 'linux-x86_64', file: /^iTerminal_.*_amd64\.AppImage$/, required: true },
  { target: 'windows-x86_64', file: /^iTerminal_.*_x64-setup\.exe$/, required: true },
  { target: 'linux-x86_64-deb', file: /^iTerminal_.*_amd64\.deb$/, required: false },
]

// 各平台的产物在下载后可能分在自己的子目录里（macos/、nsis/…），所以连子目录一起找
const files = fs.readdirSync(artifactsDir, { recursive: true }).map(String)
const platforms = {}
const missing = []

for (const { target, file, required } of PLATFORMS) {
  const name = files.find(f => (typeof file === 'string' ? f === file || path.basename(f) === file : file.test(path.basename(f))))
  const sigPath = name && path.join(artifactsDir, `${name}.sig`)
  if (!name || !fs.existsSync(sigPath)) {
    if (required) missing.push(target)
    continue
  }
  // 更新器把清单里的签名做一次 base64 解码再用。Tauri CLI 写出的 .sig 文件本身就已经是
  // base64（和解码后的 minisign 内容相比），所以原样取用，不能再编码一次
  platforms[target] = {
    url: baseUrl + encodeURIComponent(path.basename(name)),
    signature: fs.readFileSync(sigPath, 'utf8').trim(),
  }
}

if (missing.length > 0) {
  console.error(`这些平台没有带签名的更新包：${missing.join('、')}`)
  console.error(`检查发版构建是否开启了 createUpdaterArtifacts、是否设置了 TAURI_SIGNING_PRIVATE_KEY`)
  process.exit(1)
}

const manifest = {
  version,
  notes: fs.readFileSync(notesFile, 'utf8').trim(),
  pub_date: new Date().toISOString(),
  platforms,
}

process.stdout.write(JSON.stringify(manifest, null, 2) + '\n')
