import { describe, it, expect } from 'vitest'
import { buildDockerExecCommand, stateLabel, stateTagColor } from '../DockerPanel'

describe('Docker 容器状态标签', () => {
  it('常见 docker state 映射为中文', () => {
    expect(stateLabel('running')).toBe('运行中')
    expect(stateLabel('exited')).toBe('已退出')
    expect(stateLabel('paused')).toBe('已暂停')
    expect(stateLabel('restarting')).toBe('重启中')
    expect(stateLabel('created')).toBe('创建中')
    expect(stateLabel('dead')).toBe('已死亡')
    expect(stateLabel('removing')).toBe('移除中')
  })

  it('未知/空状态不丢信息', () => {
    expect(stateLabel('some-new-state')).toBe('some-new-state')
    expect(stateLabel('')).toBe('未知')
  })

  it('颜色语义保持：running 绿 / exited 灰 / dead 红 / 其他黄', () => {
    expect(stateTagColor('running')).toBe('success')
    expect(stateTagColor('exited')).toBe('default')
    expect(stateTagColor('dead')).toBe('error')
    expect(stateTagColor('paused')).toBe('warning')
    expect(stateTagColor('restarting')).toBe('warning')
  })
})

describe('进入容器终端的命令', () => {
  it('优先 bash，缺失时退回 sh', () => {
    const cmd = buildDockerExecCommand('web')
    expect(cmd).toBe(
      "docker exec -it 'web' sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'",
    )
  })

  it('容器名按 POSIX 单引号转义，不能注入额外命令', () => {
    const evil = "a'; rm -rf / #"
    const cmd = buildDockerExecCommand(evil)
    expect(cmd).toBe(
      "docker exec -it 'a'\\''; rm -rf / #' sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'",
    )
  })
})
