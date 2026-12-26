/* eslint-disable no-control-regex -- 断言的是终端输出里的 ANSI 转义序列，需要匹配控制字符（ESC 等） */
import { describe, expect, it } from 'vitest'
import { highlightTerminalChunk } from '../terminalHighlight'

// 照真实环境复原的一张 docker ps 表（用户截图里的样子）：
// 终端只有 140 列、表却有 300 列宽，一行会被终端折成两行显示，但数据流里每行仍是完整的一行；
// 命令列里全是省略号（多字节字符），网络分块随时可能把它们切开
const pad = (s: string, w: number) => s.padEnd(w)
const W = { id: 12, image: 103, command: 27, created: 12, status: 14, ports: 106, names: 28 }
const images = [
  'harbor.yn.bjgykj.cn/base_image/nacos-server:v2.4.2.1',
  'harbor.yn.bjgykj.cn/gy_release/gy-service-web-its:PROD-buildx373-release-v1.35.0',
  'harbor.yn.bjgykj.cn/base_image/redis:latest',
  'harbor.yn.bjgykj.cn/base_image/xxl-job:build62-release-v2.7.1-GY',
  'harbor.yn.bjgykj.cn/gy_release/gy-service-energy-core:PROD-buildx712-feature-DEV-19743',
]
const commands = ['"bin/docker-startup…"', '', '"/docker-entrypoint…"', '"/bin/sh -c \'sh ./ru…"', '"./run.sh /bin/bash …"']
const statuses = ['Up 5 weeks', 'Up 2 months', 'Up 4 weeks', 'Exited (137) 2 hours ago', 'Restarting (1) 12 seconds ago', 'Exited (0)']
const portsList = ['', '0.0.0.0:8081->80/tcp', '0.0.0.0:8834->8848/tcp, 0.0.0.0:9834->9848/tcp, 0.0.0.0:9835->9849/tcp',
  '4369/tcp, 5671/tcp, 15691-15692/tcp, 25672/tcp, 0.0.0.0:2756->5672/tcp, 0.0.0.0:12756->15672/tcp']
const names = ['nacos', 'gy-service-its-web', 'redis', 'xxljob', 'gy-service-energy-core', 'gy-service-carbon-emission']
const ROWS = Array.from({ length: 20 }, (_, i) =>
  pad((100000000000 + i * 7919).toString(16).padStart(12, '0') + '   ', W.id + 3)
  + pad(images[i % images.length] + '   ', W.image + 3)
  + pad(commands[i % commands.length] + '   ', W.command + 3)
  + pad('2 months ago' + '   ', W.created + 3)
  + pad(statuses[i % statuses.length] + '   ', W.status + 3)
  + pad(portsList[i % portsList.length] + '   ', W.ports + 3)
  + names[i % names.length])
const HEADER = pad('CONTAINER ID   ', W.id + 3) + pad('IMAGE   ', W.image + 3) + pad('COMMAND   ', W.command + 3)
  + pad('CREATED   ', W.created + 3) + pad('STATUS   ', W.status + 3) + pad('PORTS   ', W.ports + 3) + 'NAMES'
const STREAM = HEADER + '\r\n' + ROWS.join('\r\n') + '\r\n\r\n'

const STATUS_SGR = /\x1b\[(?:32|1;31|1;33|2|33)m(Up \d+ (?:weeks|months)|Exited \(137\)|Restarting \(1\)|Exited \(0\))/g

describe('宽表 + 任意分块回放', () => {
  for (const [min, max] of [[5, 300], [200, 4000], [2000, 9000]]) {
    it(`分块 ${min}-${max} 字节：逐字符键入命令后输出，20 行全部上色、内容一字不差`, () => {
      const enc = new TextEncoder()
      // 非 fatal 解码：后端是 from_utf8_lossy，多字节字符被切块切开时会变成替换符
      const dec = new TextDecoder('utf-8')
      const bytes = enc.encode(STREAM)
      for (let seed = 1; seed <= 120; seed++) {
        let x = seed
        const rand = (a: number, b: number) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return a + (x >> 8) % (b - a) }
        const owner = {}
        const out: string[] = []
        const sent: string[] = []
        const send = (s: string) => { sent.push(s); out.push(highlightTerminalChunk(s, undefined, owner)) }
        send('\x1b[?2004h[admin@localhost ~]$ ')
        for (const ch of 'docker ps') send(ch)
        send('\x1b[?2004l\r\n')
        let pos = 0
        while (pos < bytes.length) {
          const step = rand(min, max)
          send(dec.decode(bytes.subarray(pos, Math.min(bytes.length, pos + step))))
          pos += step
        }
        const joined = out.join('')
        expect(joined.replace(/\x1b\[[0-9;]*m/g, '')).toBe(sent.join(''))
        const colored = joined.match(STATUS_SGR) || []
        expect(colored, `seed ${seed}`).toHaveLength(20)
      }
    })
  }
})
