/* eslint-disable no-control-regex -- 断言的是终端输出里的 ANSI 转义序列，需要匹配控制字符（ESC/BEL 等） */
import { describe, expect, it, vi } from 'vitest'
import {
  colorizeDockerTables,
  createTableHighlightState,
  dockerStatusStyle,
  isDockerTableHighlightEnabled,
  parseTableHeader,
  setDockerTableHighlightEnabled,
  type ChunkPart,
  type TableHighlightState,
} from '../dockerTableHighlight'
import { DEFAULT_HIGHLIGHT_RULES, highlightTerminalChunk, takeHeldTableText } from '../terminalHighlight'

// 各列宽度（不含列间 3 格留白），表头和数据行按它对齐，跟终端里 docker 的输出一致
const DOCKER_WIDTHS = [12, 14, 24, 14, 26, 42, 10, 0]
const COMPOSE_WIDTHS = [12, 14, 24, 12, 14, 26]

function tableRow(cells: string[], widths: number[]): string {
  return cells.map((cell, i) => (i === cells.length - 1 ? cell : cell.padEnd(widths[i] + 3))).join('')
}

const dockerRow = (cells: string[]) => tableRow(cells, DOCKER_WIDTHS)
const composeRow = (cells: string[]) => tableRow(cells, COMPOSE_WIDTHS)

const DOCKER_HEADER = dockerRow(['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES'])
const COMPOSE_HEADER = composeRow(['NAME', 'IMAGE', 'COMMAND', 'SERVICE', 'CREATED', 'STATUS', 'PORTS'])
// 一张各种状态都有的 docker ps 表（不含表头）
const ROWS = [
  dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"/docker-entrypoint.…"', '2 weeks ago', 'Up 3 days', '0.0.0.0:80->80/tcp', 'gateway']),
  dockerRow(['a1b2c3d4e5f6', 'redis:7', '"redis-server"', '3 months ago', 'Up 3 days (healthy)', '6379/tcp', 'cache']),
  dockerRow(['9e8d7c6b5a49', 'postgres:16', '"docker-entrypoint.s…"', '5 days ago', 'Exited (137) 2 hours ago', '', 'db']),
  dockerRow(['7c0d1e2f3a4b', 'worker:latest', '"python worker.py"', '2 days ago', 'Restarting (1) 12 seconds ago', '', 'worker']),
  dockerRow(['0a1b2c3d4e5f', 'jobs:latest', '"rake jobs"', '1 minute ago', 'Created', '', 'jobs']),
]

const ANSI_TOKEN_RE = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_])/g
const toParts = (chunk: string): ChunkPart[] => chunk.split(ANSI_TOKEN_RE).map((text, i) => ({ text, isAnsi: i % 2 === 1 }))
const fromParts = (parts: ChunkPart[]) => parts.map(p => p.text).join('')

/** 走完整管线（表格着色 + 默认关键字规则），一个终端实例连着收几块输出 */
function run(chunks: string[], owner: object = {}): string {
  return chunks.map(c => highlightTerminalChunk(c, undefined, owner)).join('')
}

describe('parseTableHeader', () => {
  it('认出 docker ps 表头，记下列的起始位置', () => {
    const table = parseTableHeader(DOCKER_HEADER)
    expect(table?.kind).toBe('docker')
    expect(table?.tabular).toBe(false)
    expect(table?.order).toEqual(['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES'])
    expect(table?.offsets.STATUS).toBe(DOCKER_HEADER.indexOf('STATUS'))
    expect(table?.offsets.NAMES).toBe(DOCKER_HEADER.indexOf('NAMES'))
  })

  it('没有 PORTS 列（都没映射端口）、带 SIZE 列（--size）也认', () => {
    const noPorts = dockerRow(['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'NAMES'])
    expect(parseTableHeader(noPorts)?.order).toEqual(['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'NAMES'])

    const withSize = dockerRow(['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES', 'SIZE'])
    expect(parseTableHeader(withSize)?.order).toContain('SIZE')
  })

  it('认出 docker compose ps 表头（NAME 在最前、多一列 SERVICE）', () => {
    const table = parseTableHeader(COMPOSE_HEADER)
    expect(table?.kind).toBe('compose')
    expect(table?.order).toEqual(['NAME', 'IMAGE', 'COMMAND', 'SERVICE', 'CREATED', 'STATUS', 'PORTS'])
  })

  it('列之间是制表符时（--format 的自定义表格）也认；docker ps 接了管道仍是空格对齐，不走这条', () => {
    const table = parseTableHeader('CONTAINER ID\tIMAGE\tCOMMAND\tCREATED\tSTATUS\tPORTS\tNAMES')
    expect(table?.kind).toBe('docker')
    expect(table?.tabular).toBe(true)
    expect(table?.offsets.STATUS).toBe(4)
    expect(parseTableHeader('NAME\tIMAGE\tCOMMAND\tSERVICE\tCREATED\tSTATUS\tPORTS')?.kind).toBe('compose')
  })

  it('别的表头、普通输出都不认', () => {
    expect(parseTableHeader('NAME                STATUS                  CONFIG FILES')).toBeNull()
    expect(parseTableHeader('CONTAINER ID   IMAGE   COMMAND   CREATED')).toBeNull()
    expect(parseTableHeader('total 48')).toBeNull()
    expect(parseTableHeader('')).toBeNull()
  })
})

describe('dockerStatusStyle', () => {
  it('运行中绿色，带健康状态时按健康状态区分', () => {
    expect(dockerStatusStyle('Up 3 days')).toBe('\x1b[32m')
    expect(dockerStatusStyle('Up About a minute')).toBe('\x1b[32m')
    expect(dockerStatusStyle('Up 3 days (healthy)')).toBe('\x1b[32m')
    expect(dockerStatusStyle('Up 10 hours (health: starting)')).toBe('\x1b[33m')
    expect(dockerStatusStyle('Up 2 hours (Paused)')).toBe('\x1b[33m')
    expect(dockerStatusStyle('Up 10 hours (unhealthy)')).toBe('\x1b[1;31m')
  })

  it('正常停止变淡，退出码非 0 红色加粗', () => {
    expect(dockerStatusStyle('Exited (0) 2 hours ago')).toBe('\x1b[2m')
    expect(dockerStatusStyle('Exited (137)')).toBe('\x1b[1;31m')
    expect(dockerStatusStyle('Exited (1) 3 days ago')).toBe('\x1b[1;31m')
  })

  it('重启中黄色加粗；暂停 / 已创建黄色；Dead 红色', () => {
    expect(dockerStatusStyle('Restarting (1) 12 seconds ago')).toBe('\x1b[1;33m')
    expect(dockerStatusStyle('Paused')).toBe('\x1b[33m')
    expect(dockerStatusStyle('Created')).toBe('\x1b[33m')
    expect(dockerStatusStyle('Removal in progress')).toBe('\x1b[33m')
    expect(dockerStatusStyle('Dead')).toBe('\x1b[1;31m')
  })

  it('docker compose ps 用的小写状态词', () => {
    expect(dockerStatusStyle('running')).toBe('\x1b[32m')
    expect(dockerStatusStyle('exited (0)')).toBe('\x1b[2m')
    expect(dockerStatusStyle('exited')).toBe('\x1b[2m')
    expect(dockerStatusStyle('exited (137)')).toBe('\x1b[1;31m')
    expect(dockerStatusStyle('restarting')).toBe('\x1b[1;33m')
    expect(dockerStatusStyle('paused')).toBe('\x1b[33m')
    expect(dockerStatusStyle('created')).toBe('\x1b[33m')
    expect(dockerStatusStyle('dead')).toBe('\x1b[1;31m')
  })

  it('认不出的状态不上色', () => {
    expect(dockerStatusStyle('')).toBeNull()
    expect(dockerStatusStyle('2 weeks ago')).toBeNull()
    expect(dockerStatusStyle('Upgrade')).toBeNull()
  })

  it('末尾缺右括号（列偏了一格被切掉）也判得对', () => {
    expect(dockerStatusStyle('Exited (137')).toBe('\x1b[1;31m')
    expect(dockerStatusStyle('Exited (0')).toBe('\x1b[2m')
    expect(dockerStatusStyle('Up 10 hours (unhealthy')).toBe('\x1b[1;31m')
    expect(dockerStatusStyle('Up 4 days (health: starting')).toBe('\x1b[33m')
    expect(dockerStatusStyle('Up 4 days (Paused')).toBe('\x1b[33m')
  })
})

describe('docker ps 表格着色', () => {
  it('STATUS 列按状态上色、NAMES 列加粗上色，其余列原样', () => {
    const out = run(['$ docker ps\r\n' + [DOCKER_HEADER, ...ROWS].join('\r\n') + '\r\n'])
    expect(out).toContain('\x1b[32mUp 3 days\x1b[0m')
    expect(out).toContain('\x1b[32mUp 3 days (healthy)\x1b[0m')
    expect(out).toContain('\x1b[1;31mExited (137) 2 hours ago\x1b[0m')
    expect(out).toContain('\x1b[1;33mRestarting (1) 12 seconds ago\x1b[0m')
    expect(out).toContain('\x1b[33mCreated\x1b[0m')
    for (const name of ['gateway', 'cache', 'db', 'worker', 'jobs']) {
      expect(out).toContain(`\x1b[1;34m${name}\x1b[0m`)
    }
    expect(out).toMatch(/\x1b\[33mCreated\x1b\[0m\s+\x1b\[1;34mjobs\x1b\[0m/)
    // 表头、ID、镜像、命令、创建时间没被动过
    expect(out).toContain(DOCKER_HEADER + '\r\n')
    expect(out).toContain(ROWS[0].slice(0, ROWS[0].indexOf('Up 3 days')))
  })

  it('正常停止不会被通用 EXITED 规则标红，异常退出也不会被重复包裹', () => {
    const okRow = dockerRow(['111111111111', 'app:1', '"sh"', '2 days ago', 'Exited (0) 2 hours ago', '', 'app'])
    const out = run([DOCKER_HEADER + '\r\n' + okRow + '\r\n' + ROWS[2] + '\r\n'])
    expect(out).toContain('\x1b[2mExited (0) 2 hours ago\x1b[0m')
    expect(out).not.toContain('\x1b[1;31mExited (0)')
    expect(out).not.toMatch(/\x1b\[1;31mExited \(0\)/)
    expect(out).toContain('\x1b[1;31mExited (137) 2 hours ago\x1b[0m')
    // 整段只包了一层：状态文字后面紧跟的就是复位
    expect(out.match(/Exited \(137\) 2 hours ago/g)).toHaveLength(1)
  })

  it('没上色的列照常走关键字规则（端口列里的 IP）', () => {
    const out = run([DOCKER_HEADER + '\r\n' + ROWS[0] + '\r\n'])
    expect(out).toContain('\x1b[36m0.0.0.0\x1b[0m:80->80/tcp')
  })

  it('空行之后表格结束，后面的输出不再上色', () => {
    // 表格结束后关键字规则恢复生效：这行里的 Exited 才会被通用规则标红
    const out = run([DOCKER_HEADER + '\r\n' + ROWS[2] + '\r\n\r\nExited (137) is what the docs say\r\n3f9a1c2b8d77   Up 3 days   not a table\r\n'])
    expect(out.endsWith('\x1b[1;31mExited\x1b[0m (137) is what the docs say\r\n3f9a1c2b8d77   Up 3 days   not a table\r\n')).toBe(true)
  })

  it('表头后面紧跟的不是这个表格的行（daemon 没起来）就什么都不做', () => {
    const text = DOCKER_HEADER + '\r\nCannot connect to the Docker daemon at unix:///var/run/docker.sock. \r\n'
    expect(run([text])).toBe(text)
  })

  it('表格结束得干净：docker ps; docker compose ps 连着两张表各自上色', () => {
    const compose = [
      composeRow(['app-1', 'app', '"python app.py"', 'app', '2 minutes ago', 'Up 2 minutes', '']),
      composeRow(['batch-1', 'batch', '"run.sh"', 'batch', '3 days ago', 'Exited (0) 2 hours ago', '']),
    ]
    const out = run([[DOCKER_HEADER, ...ROWS.slice(0, 1), COMPOSE_HEADER, ...compose].join('\r\n') + '\r\n'])
    expect(out).toContain('\x1b[32mUp 3 days\x1b[0m')
    expect(out).toContain('\x1b[32mUp 2 minutes\x1b[0m')
    expect(out).toContain('\x1b[2mExited (0) 2 hours ago\x1b[0m')
    expect(out).toContain('\x1b[1;34mapp-1\x1b[0m')
    expect(out).toContain('\x1b[1;34mbatch-1\x1b[0m')
  })

  it('列之间是制表符时按列上色', () => {
    const text = [
      'CONTAINER ID\tIMAGE\tCOMMAND\tCREATED\tSTATUS\tPORTS\tNAMES',
      '3f9a1c2b8d77\tnginx:1.25\t"/docker-entrypoint.…"\t2 weeks ago\tUp 3 days\t80/tcp\tgateway',
      '9e8d7c6b5a49\tpostgres:16\t"docker-entrypoint.s…"\t5 days ago\tExited (137)\t\tdb',
    ].join('\n') + '\n'
    const out = run([text])
    expect(out).toContain('\t\x1b[32mUp 3 days\x1b[0m\t80/tcp\t\x1b[1;34mgateway\x1b[0m\n')
    expect(out).toContain('\t\x1b[1;31mExited (137)\x1b[0m\t\t\x1b[1;34mdb\x1b[0m\n')
  })

  it('没有 PORTS 列时 NAMES 紧跟在 STATUS 后面，两列各自上色', () => {
    const header = dockerRow(['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'NAMES'])
    const row = dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"nginx -g daemon off;"', '2 weeks ago', 'Up 3 days', 'gateway'])
    const out = run([header + '\r\n' + row + '\r\n'])
    expect(out).toMatch(/\x1b\[32mUp 3 days\x1b\[0m\s+\x1b\[1;34mgateway\x1b\[0m\r\n/)
  })
})

describe('docker compose ps 表格着色', () => {
  it('行首是容器名：加粗 NAME 列、STATUS 列上色，小写状态词也认', () => {
    const text = [
      COMPOSE_HEADER,
      composeRow(['app-1', 'app', '"python app.py"', 'app', '2 minutes ago', 'running', '']),
      composeRow(['db-1', 'postgres', '"docker-entrypoint.s…"', 'db', '2 minutes ago', 'Up 2 minutes (healthy)', '5432/tcp']),
      composeRow(['worker-1', 'worker', '"python worker.py"', 'worker', '5 days ago', 'Restarting (1) 20 seconds ago', '']),
      composeRow(['batch-1', 'batch', '"run.sh"', 'batch', '3 days ago', 'Exited (0) 2 hours ago', '']),
      composeRow(['crash-1', 'crash', '"sh"', 'crash', '3 days ago', 'exited (137)', '']),
    ].join('\r\n') + '\r\n'
    const out = run([text])
    expect(out).toContain('\x1b[1;34mapp-1\x1b[0m')
    expect(out).toContain('\x1b[32mrunning\x1b[0m')
    expect(out).toContain('\x1b[32mUp 2 minutes (healthy)\x1b[0m')
    expect(out).toContain('\x1b[1;33mRestarting (1) 20 seconds ago\x1b[0m')
    expect(out).toContain('\x1b[2mExited (0) 2 hours ago\x1b[0m')
    expect(out).toContain('\x1b[1;31mexited (137)\x1b[0m')
    expect(out).toContain(COMPOSE_HEADER + '\r\n')
  })

  it('表头后面是普通文字时不误判成行', () => {
    const text = COMPOSE_HEADER + '\r\nno services found\r\n'
    expect(run([text])).toBe(text)
  })
})

describe('跨输出块', () => {
  it('表头被切成两块也能认出来，后面的行照常上色', () => {
    const owner = {}
    const cut = DOCKER_HEADER.indexOf('COMMAND') + 3
    const first = run(['$ docker ps\r\n' + DOCKER_HEADER.slice(0, cut)], owner)
    const second = run([DOCKER_HEADER.slice(cut) + '\r\n' + dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway']) + '\r\n'], owner)
    expect(first).not.toContain('\x1b[32m')
    expect(second.startsWith(DOCKER_HEADER.slice(cut) + '\r\n')).toBe(true)
    expect(second).toContain('\x1b[32mUp 3 days\x1b[0m')
    expect(second).toContain('\x1b[1;34mgateway\x1b[0m')
  })

  it('一行被切成两块：先到的半行先扣着不发，下一块到了拼成整行再整行上色', () => {
    const owner = {}
    const row = dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway'])
    const cut = DOCKER_HEADER.indexOf('STATUS')
    const first = run([DOCKER_HEADER + '\r\n' + row.slice(0, cut)], owner)
    expect(first).toBe(DOCKER_HEADER + '\r\n')
    const second = run([row.slice(cut) + '\r\n' + dockerRow(['a1b2c3d4e5f6', 'redis:7', '"sh"', '2 weeks ago', 'Exited (0)', '', 'cache']) + '\r\n'], owner)
    expect(second.startsWith(row.slice(0, cut) + '\x1b[32mUp 3 days\x1b[0m')).toBe(true)
    expect(second).toContain('\x1b[2mExited (0)\x1b[0m')
  })

  it('扣着的半行等不到下一块（连接结束）：原样补发', () => {
    const owner = {}
    const row = dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway'])
    run([DOCKER_HEADER + '\r\n' + row.slice(0, 40)], owner)
    expect(takeHeldTableText(owner)).toBe(row.slice(0, 40))
    // 取过就清掉，不会重复补发
    expect(takeHeldTableText(owner)).toBe('')
    expect(takeHeldTableText({})).toBe('')
  })

  it('扣着半行的时候开关被关掉：下一块输出先把扣着的补出去', () => {
    const owner = {}
    const row = dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway'])
    try {
      run([DOCKER_HEADER + '\r\n' + row.slice(0, 40)], owner)
      setDockerTableHighlightEnabled(false)
      const out = run([row.slice(40) + '\r\n'], owner)
      expect(out.startsWith(row)).toBe(true)
      expect(out).not.toContain('\x1b[32m')
    } finally {
      setDockerTableHighlightEnabled(true)
    }
  })

  it('输出块正好切在 \\r 和 \\n 之间：不会多出一个回车', () => {
    const owner = {}
    const text = DOCKER_HEADER + '\r\n' + ROWS[0] + '\r\n' + ROWS[2] + '\r\n'
    const cut = text.indexOf('gateway') + 'gateway'.length + 1   // 落在 \r 后面
    const out = run([text.slice(0, cut), text.slice(cut)], owner)
    expect(out.replace(/\x1b\[[0-9;]*m/g, '')).toBe(text)
    expect(out).toContain('\x1b[32mUp 3 days\x1b[0m')
  })

  it('开关状态不在模块里缓存：两份模块实例（热更新 / 独立窗口）看到的是同一个值', async () => {
    expect(isDockerTableHighlightEnabled()).toBe(true)
    vi.resetModules()
    const other = await import('../dockerTableHighlight')
    other.setDockerTableHighlightEnabled(false)
    try {
      expect(isDockerTableHighlightEnabled()).toBe(false)
      expect(other.isDockerTableHighlightEnabled()).toBe(false)
    } finally {
      setDockerTableHighlightEnabled(true)
    }
  })

  it('状态词末尾被切掉一个字符时仍判得对（列位置有偏差的兜底）', () => {
    // 按表头位置切状态列，前面的列里有全角字符等显示宽度和字符数不一致的内容时会偏一点
    const row = dockerRow(['9e8d7c6b5a49', 'app:1', '"echo 中"', '5 days ago', 'Exited (137) 2 hours ago', '', 'db'])
    const shifted = row.replace('Exited (137) 2 hours ago', 'Exited (137) 2 hours ag')
    const out = run([DOCKER_HEADER + '\r\n' + shifted + '\r\n'])
    expect(out).toContain('\x1b[1;31m')
    expect(out).not.toContain('\x1b[2mExited')
  })

  it('输出块切在容器 ID 中间：表格不结束，后面的行照常上色', () => {
    const owner = {}
    run([DOCKER_HEADER + '\r\n3f9a1c2b'], owner)
    const rest = run(['8d77' + ROWS[0].slice(12) + '\r\n' + ROWS[2] + '\r\n' + ROWS[3] + '\r\n'], owner)
    expect(rest).toContain('\x1b[32mUp 3 days\x1b[0m')
    expect(rest).toContain('\x1b[1;31mExited (137) 2 hours ago\x1b[0m')
    expect(rest).toContain('\x1b[1;33mRestarting (1) 12 seconds ago\x1b[0m')
  })

  it('输出块切在 ID 后的第一个空格后面：同样不下结论', () => {
    const owner = {}
    const cut = ROWS[0].indexOf('   ') + 1
    run([DOCKER_HEADER + '\r\n' + ROWS[0].slice(0, cut)], owner)
    const rest = run([ROWS[0].slice(cut) + '\r\n' + ROWS[2] + '\r\n'], owner)
    expect(rest).toContain('\x1b[32mUp 3 days\x1b[0m')
    expect(rest).toContain('\x1b[1;31mExited (137) 2 hours ago\x1b[0m')
  })

  it('半行已经能确定不是表格的行（比如提示符）时表格照常结束', () => {
    const owner = {}
    run([DOCKER_HEADER + '\r\n'], owner)
    const rest = run(['deploy@prod-gw'], owner) + run([':~$ \r\n' + ROWS[0] + '\r\n'], owner)
    expect(rest).not.toContain('\x1b[32m')
  })

  it('compose 的行名被切开也不结束', () => {
    const owner = {}
    run([COMPOSE_HEADER + '\r\nap'], owner)
    const rest = run(['p-1   app   "py"   app   2 minutes ago   running   \r\n'], owner)
    expect(rest).toContain('\x1b[32mrunning\x1b[0m')
  })

  it('每个终端各有一份状态，互不串扰', () => {
    const a = {}
    run([DOCKER_HEADER + '\r\n'], a)
    const out = run([dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway']) + '\r\n'], {})
    expect(out).not.toContain('\x1b[32m')
  })
})

describe('控制码与开关', () => {
  it('提示符、OSC 133 标记原样保留', () => {
    const prompt = '\x1b]133;D;0\x07\x1b[1;32mdeploy@prod-gw\x1b[0m:\x1b[1;34m~\x1b[0m$ '
    const out = run(['\x1b]133;C\x07docker ps\r\n' + DOCKER_HEADER + '\r\n' + dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Exited (0)', '', 'gateway']) + '\r\n\r\n' + prompt])
    expect(out.endsWith('\r\n\r\n' + prompt)).toBe(true)
    expect(out).toContain('\x1b]133;C\x07docker ps\r\n' + DOCKER_HEADER)
    expect(out).toContain('\x1b[2mExited (0)\x1b[0m')
  })

  it('默认开启；关掉后表格不着色，关键字规则照常', () => {
    expect(isDockerTableHighlightEnabled()).toBe(true)
    try {
      setDockerTableHighlightEnabled(false)
      const text = DOCKER_HEADER + '\r\n' + dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway']) + '\r\n'
      const out = run([text])
      expect(out).not.toContain('\x1b[32mUp 3 days')
      expect(out).not.toContain('\x1b[1;34mgateway')
    } finally {
      setDockerTableHighlightEnabled(true)
    }
    expect(run([DOCKER_HEADER + '\r\n' + dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway']) + '\r\n'])).toContain('\x1b[32mUp 3 days\x1b[0m')
  })

  it('规则预览（传了自定义规则）和没传终端实例时只做关键字高亮', () => {
    const text = DOCKER_HEADER + '\r\n' + dockerRow(['3f9a1c2b8d77', 'nginx:1.25', '"sh"', '2 weeks ago', 'Up 3 days', '', 'gateway']) + '\r\n'
    expect(highlightTerminalChunk(text, DEFAULT_HIGHLIGHT_RULES)).not.toContain('\x1b[32mUp 3 days')
    expect(highlightTerminalChunk(text)).not.toContain('\x1b[32mUp 3 days')
  })

  it('colorizeDockerTables 没碰到表格时返回原数组', () => {
    const state: TableHighlightState = createTableHighlightState()
    const parts = toParts('hello ERROR world\n')
    expect(colorizeDockerTables(parts, state)).toBe(parts)
    expect(state.table).toBeNull()
  })

  it('没有进行中的表格、也起不了表头的输出走快速路径：原样返回并记下半行', () => {
    const state: TableHighlightState = createTableHighlightState()
    const parts = toParts('line one\nline two\npartial tail')
    expect(colorizeDockerTables(parts, state)).toBe(parts)
    expect(state.pending).toBe('partial tail')
    // 半行最多记 1024 个字符
    const long = toParts('x'.repeat(2000))
    expect(colorizeDockerTables(long, state)).toBe(long)
    expect(state.pending).toHaveLength(1024)
  })

  it('大段没有表格的输出原样通过，不改动内容', () => {
    const text = Array.from({ length: 2000 }, (_, i) => `2026-12-16 line ${i} of some log`).join('\r\n') + '\r\n'
    expect(run([text])).toBe(text)
  })

  it('状态词出现在行中间也能按列位置找到（列宽被压缩过的窄终端）', () => {
    // 窄终端里 docker 会把列压到最小，对不上表头位置：退回在整行里找状态词
    const state = createTableHighlightState()
    const parts = toParts('CONTAINER ID   IMAGE   COMMAND   CREATED   STATUS   PORTS   NAMES\r\n3f9a1c2b8d77   nginx:1.25   "/docker-entr…"   2 weeks ago   Up 3 days   80/tcp   gateway\r\n')
    const out = fromParts(colorizeDockerTables(parts, state))
    expect(out).toContain('\x1b[32mUp 3 days\x1b[0m')
  })
})
