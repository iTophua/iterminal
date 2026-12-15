import { Modal, message } from 'antd'
import type { MessageInstance } from 'antd/es/message/interface'
import type { HookAPI as ModalHookAPI } from 'antd/es/modal/useModal'

let modalInstance: ModalHookAPI | null = null
let messageInstance: MessageInstance | null = null

export function setAntdAppInstances(instances: { modal: ModalHookAPI; message: MessageInstance }) {
  modalInstance = instances.modal
  messageInstance = instances.message
}

/**
 * 供 store / 非组件代码调用的 Antd modal / message。
 * 在真实应用里由 ThemeProvider 内的 AntdApp 注入，自动继承当前明暗主题与主色；
 * 在未挂载 ThemeProvider 的单元测试里回退到静态 API。
 */
export function getAntdModal(): Pick<typeof Modal, 'confirm'> {
  return modalInstance ?? Modal
}

export function getAntdMessage(): Pick<typeof message, 'success' | 'error' | 'info' | 'warning'> {
  return messageInstance ?? message
}
