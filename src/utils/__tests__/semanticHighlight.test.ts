import { describe, expect, it } from 'vitest'
import { highlightTerminalChunk } from '../terminalHighlight'
import { createTableHighlightState, colorizeDockerTables } from '../dockerTableHighlight'

/** 走完整管线（语义着色 + 默认关键字规则），一个终端实例连着收几块输出 */
function run(chunks: string[], owner: object = {}): string {
  return chunks.map((c) => highlightTerminalChunk(c, undefined, owner)).join('')
}

/** 断言某段文字被指定 SGR 包住 */
function expectColored(out: string, text: string, sgr: string): void {
  expect(out).toContain(`${sgr}${text}\x1b[0m`)
}

describe('kubectl get 表格语义着色', () => {
  const HEADER = 'NAME                          READY   STATUS             RESTARTS   AGE'
  const rows = [
    'nginx-7c5b6d8f4-abcde         1/1     Running            0          5d',
    'worker-6f9d7c8b5-fghij        0/1     Pending            0          2m',
    'api-5d8c7b6a4-klmno           0/1     CrashLoopBackOff   7          12m',
    'init-7f6e5d4c3-pqrst          0/1     Init:0/1           0          10s',
  ]

  it('表头后的行：STATUS 按状态上色、READY 进绿色/黄色、资源名加粗', () => {
    const out = run([HEADER + '\r\n' + rows.join('\r\n') + '\r\n'])
    expectColored(out, 'nginx-7c5b6d8f4-abcde', '\x1b[1;34m')
    expectColored(out, 'Running', '\x1b[32m')
    expectColored(out, 'Pending', '\x1b[33m')
    expectColored(out, 'CrashLoopBackOff', '\x1b[1;31m')
    expectColored(out, 'Init:0/1', '\x1b[33m')
    // READY 列：满的绿色、不满的黄色
    expectColored(out, '1/1', '\x1b[32m')
    expectColored(out, '0/1', '\x1b[33m')
  })

  it('表头按资源类型变化：没有 STATUS 列时（deploy）只按 READY 上色', () => {
    const out = run([
      'NAME                   READY   UP-TO-DATE   AVAILABLE   AGE\r\n' +
      'web-6b9f8d7c5-x1y2z    2/2     2            2           14d\r\n' +
      'web-6b9f8d7c5-x3y4z    1/2     2            1           14d\r\n',
    ])
    expectColored(out, 'web-6b9f8d7c5-x1y2z', '\x1b[1;34m')
    expectColored(out, '2/2', '\x1b[32m')
    expectColored(out, '1/2', '\x1b[33m')
    // 没有 STATUS 列就不要给 UP-TO-DATE 等数字乱上色
    expect(out).not.toContain('\x1b[32m2\x1b[0m')
  })

  it('表格到提示符行结束，提示符不被上色', () => {
    const out = run([HEADER + '\r\n' + rows[0] + '\r\n[admin@ems-dm ~]$ '])
    expectColored(out, 'Running', '\x1b[32m')
    expect(out.endsWith('[admin@ems-dm ~]$ ')).toBe(true)
  })

  it('输出块把一行切开时也会在补齐后整行上色', () => {
    const out = run([
      HEADER + '\r\n' + 'nginx-7c5b6d8f4-abcde         1/1     Run',
      'ning            0          5d\r\n',
    ])
    expectColored(out, 'Running', '\x1b[32m')
    expectColored(out, 'nginx-7c5b6d8f4-abcde', '\x1b[1;34m')
  })

  it('节点表与带 IP 列的 -o wide 也认', () => {
    const out = run([
      'NAME        STATUS     ROLES    AGE   VERSION\r\n' +
      'node-1      Ready      worker   30d   v1.29.2\r\n' +
      'node-2      NotReady   worker   30d   v1.29.2\r\n',
    ])
    expectColored(out, 'Ready', '\x1b[32m')
    expectColored(out, 'NotReady', '\x1b[1;31m')

    const wide = run([
      'NAME                  READY   STATUS    RESTARTS   AGE   IP             NODE\r\n' +
      'nginx-abcde           1/1     Running   0          5d    10.244.1.23    node-1\r\n',
    ])
    expectColored(wide, '10.244.1.23', '\x1b[36m')
  })
})

describe('git status 语义着色', () => {
  it('分支、变更区段与文件状态', () => {
    const out = run([
      'On branch main\r\nYour branch is up to date with \'origin/main\'.\r\n\r\n' +
      'Changes to be committed:\r\n' +
      '\tmodified:   src/app.ts\r\n' +
      '\tnew file:   src/new.ts\r\n' +
      '\tdeleted:    src/old.ts\r\n\r\n' +
      'Changes not staged for commit:\r\n' +
      '\tmodified:   README.md\r\n\r\n' +
      'Untracked files:\r\n' +
      '\tnotes.txt\r\n',
    ])
    expectColored(out, 'main', '\x1b[36m')
    expectColored(out, 'up to date', '\x1b[32m')
    expectColored(out, 'Changes to be committed:', '\x1b[32m')
    expectColored(out, 'Changes not staged for commit:', '\x1b[33m')
    expectColored(out, 'Untracked files:', '\x1b[1;31m')
    expectColored(out, 'modified', '\x1b[33m')
    expectColored(out, 'new file', '\x1b[32m')
    expectColored(out, 'deleted', '\x1b[1;31m')
  })
})

describe('systemctl status 语义着色', () => {
  it('Active 行按状态上色', () => {
    const running = run(['   Active: active (running) since Mon 2026-12-28 10:00:00 CST; 2h ago\r\n'])
    expectColored(running, 'active (running)', '\x1b[32m')
    const failed = run(['   Active: failed (Result: exit-code) since Mon 2026-12-28 10:00:00 CST\r\n'])
    expectColored(failed, 'failed', '\x1b[1;31m')
    const dead = run(['   Active: inactive (dead)\r\n'])
    expectColored(dead, 'inactive (dead)', '\x1b[2m')
  })
})

describe('npm / pnpm 日志语义着色', () => {
  it('npm ERR!/WARN/notice 前缀', () => {
    const out = run([
      'npm ERR! code ENOENT\r\n' +
      'npm WARN deprecated foo@1.0.0\r\n' +
      'npm notice New major version of npm available\r\n',
    ])
    expectColored(out, 'npm ERR!', '\x1b[1;31m')
    expectColored(out, 'npm WARN', '\x1b[1;33m')
    expectColored(out, 'npm notice', '\x1b[36m')
  })

  it('pnpm 的 ERR_PNPM_*、Packages 进度与 Done in', () => {
    const out = run([
      ' ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND  No package.json found in /home/app\r\n' +
      'Packages: +12 -0\r\n' +
      'added 12 packages, and audited 13 packages in 1s\r\n' +
      'Done in 1.2s\r\n',
    ])
    expectColored(out, 'ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND', '\x1b[1;31m')
    expectColored(out, 'Packages:', '\x1b[36m')
    expectColored(out, 'added 12 packages, and audited 13 packages in 1s', '\x1b[32m')
    expectColored(out, 'Done in 1.2s', '\x1b[2m')
  })
})

describe('日志级别语义着色', () => {
  it('ISO 时间戳压暗，ERROR/WARN/INFO/DEBUG 按级别上色', () => {
    const out = run([
      '2026-12-28T10:00:01.123Z ERROR failed to connect upstream\r\n' +
      '2026-12-28 10:00:02 [WARN] retrying in 2s\r\n' +
      '2026-12-28 10:00:03 INFO service started\r\n' +
      '2026-12-28 10:00:04 DEBUG cache hit\r\n',
    ])
    expectColored(out, '2026-12-28T10:00:01.123Z', '\x1b[2m')
    expectColored(out, 'ERROR', '\x1b[1;31m')
    expectColored(out, 'WARN', '\x1b[1;33m')
    expectColored(out, 'INFO', '\x1b[36m')
    expectColored(out, 'DEBUG', '\x1b[2m')
  })

  it('docker compose 的 service 前缀、syslog 时间戳与 JSON level 也认', () => {
    const compose = run(['web-1  | 2026-12-28 10:00:05 FATAL boom\r\n'])
    expectColored(compose, '2026-12-28 10:00:05', '\x1b[2m')
    expectColored(compose, 'FATAL', '\x1b[1;31m')

    const syslog = run(['Dec 28 10:00:06 host app[42]: ERROR disk full\r\n'])
    expectColored(syslog, 'Dec 28 10:00:06', '\x1b[2m')
    expectColored(syslog, 'ERROR', '\x1b[1;31m')

    const json = run(['2026-12-28T10:00:07Z {"level":"warn","msg":"slow query"}\r\n'])
    expectColored(json, 'warn', '\x1b[1;33m')
  })

  it('没有时间戳的普通文本（哪怕带 ERROR 字样）原样不动', () => {
    // 只看语义着色本身（关键字规则本来就会把 ERROR 标红）
    const semantic = (text: string) => colorizeDockerTables([{ text, isAnsi: false }], createTableHighlightState()).map(p => p.text).join('')
    const text = 'ERROR: something happened\r\nplease check the error log\r\n'
    expect(semantic(text)).toBe(text)
  })

  it('只有时间戳没有级别词的行原样不动', () => {
    const semantic = (text: string) => colorizeDockerTables([{ text, isAnsi: false }], createTableHighlightState()).map(p => p.text).join('')
    const text = '2026-12-28 10:00:08 ls -la /tmp\r\n'
    expect(semantic(text)).toBe(text)
  })

  it('URL、路径、主机名里的 INFO / ERROR 不算日志级别', () => {
    const semantic = (text: string) => colorizeDockerTables([{ text, isAnsi: false }], createTableHighlightState()).map(p => p.text).join('')
    const text = '2026-12-28 10:00:08 GET /api/INFO 200\r\n' +
      '2026-12-28 10:00:09 ls -la /tmp/ERROR.log\r\n' +
      'Dec 28 10:00:10 INFO-PROD app[1]: ready\r\n'
    expect(semantic(text)).toBe(text)
  })
})

describe('不误伤普通输出', () => {
  it('普通文本原样返回，绝不加 ANSI', () => {
    const text = 'hello world\r\nbuild finished in 3.2s\r\ntotal 42 files\r\n'
    expect(run([text])).toBe(text)
  })

  it('没命中语义行时 colorizeDockerTables 原样返回同一个数组', () => {
    const state = createTableHighlightState()
    const parts = [{ text: 'just some plain output\n', isAnsi: false }]
    expect(colorizeDockerTables(parts, state)).toBe(parts)
  })
})
