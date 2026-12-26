// ESLint 配置（flat config）。运行：pnpm lint（CI 带 --max-warnings 0，警告同样视为失败）
//
// 规则取舍的原则：
// - 开启能发现真实缺陷、且基线已清零的规则。清零时逐条修掉真问题；刻意为之的写法用行内注释写明原因
// - 关闭的规则在下面写明原因，条件成熟时逐条打开
import { createRequire } from 'node:module'
import js from '@eslint/js'
import { defineConfig, globalIgnores } from 'eslint/config'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import react from 'eslint-plugin-react'

// eslint-plugin-react 的 version: 'detect' 会调用 ESLint 10 已移除的 context.getFilename()，
// 这里自己读已安装的 react 版本，效果相同
const reactVersion = createRequire(import.meta.url)('react/package.json').version

// 需要做类型分析的规则只作用于源码：这些文件都在 tsconfig.json / tsconfig.node.json 里
const TYPE_AWARE_FILES = ['src/**/*.{ts,tsx}', 'vite.config.ts', 'vitest.config.ts']
// Node 脚本与配置文件（构建、截图、发版工具）
const NODE_FILES = ['*.{js,mjs,cjs,ts}', 'scripts/**/*.{js,mjs,cjs}']
const TEST_FILES = ['src/**/__tests__/**', 'src/**/*.test.{ts,tsx}', 'vitest.config.ts']

const recommendedTypeCheckedRules = Object.assign(
  {},
  ...tseslint.configs.recommendedTypeChecked.map(config => config.rules ?? {}),
)

export default defineConfig(
  {
    linterOptions: {
      // 规则清零之后，失效的 disable 指令就是垃圾（还会掩盖真实问题），按错误处理
      reportUnusedDisableDirectives: 'error',
    },
  },
  globalIgnores([
    'dist/',
    'src-tauri/',
    'node_modules/',
    'playwright-report/',
    'test-results/',
    'blob-report/',
    'public/',
  ]),

  js.configs.recommended,
  ...tseslint.configs.recommended,

  // 所有 TS / JS 文件
  {
    rules: {
      // == null 是「null 或 undefined」的惯用写法，放行
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // 与 tsc 的 noUnusedLocals / noUnusedParameters 一致：下划线开头的参数和变量视为有意不使用
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },

  // Node 脚本与配置文件
  {
    files: NODE_FILES,
    languageOptions: { globals: { ...globals.node } },
    rules: {
      // 命令行脚本的输出就是它的工作
      'no-console': 'off',
    },
  },

  // 前端源码与测试
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    settings: { react: { version: reactVersion } },
    plugins: { react, 'react-hooks': reactHooks },
    rules: {
      ...react.configs.flat.recommended.rules,
      // 新 JSX 转换（tsconfig jsx: react-jsx）不需要 import React
      'react/react-in-jsx-scope': 'off',
      // 属性类型由 TypeScript 检查，不需要 prop-types
      'react/prop-types': 'off',
      ...reactHooks.configs.recommended.rules,
      // 改这条需要重新设计 effect 的写法（在渲染期根据 props 调整 state，或用 key 重置），
      // 现有 30+ 处多是「加载前先置 loading」这类无害写法，留作专项
      'react-hooks/set-state-in-effect': 'off',
      // 默认是 warn；依赖漏写是闭包陈旧的主要来源，按错误处理
      'react-hooks/exhaustive-deps': 'error',
      // 应用内只允许 warn / error：log / debug 是遗留的调试输出，用户看不到也没有持久化
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },

  // 需要类型信息的规则
  {
    files: TYPE_AWARE_FILES,
    // 环境声明文件不参与任何模块的 import，project service 找不到它；它们也不需要类型级规则
    ignores: ['**/*.d.ts'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootPath: import.meta.dirname },
    },
    rules: {
      ...recommendedTypeCheckedRules,
      // JSX 属性上传 async 函数是 React 的常见写法，而且 antd 的 Form onFinish / Popconfirm onConfirm
      // 等回调会把返回的 Promise 当作语义使用（等待期间按钮自动 loading），包一层 void 反而会弄丢这个行为。
      // 参数位（useEffect / setTimeout / forEach …）和对象属性的检查保留，那才是真正的误用
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],

      // 以下两组先关闭：
      // 1) 未标类型的 invoke() / 事件载荷把 any 带进了调用链（接入时基线 600+ 处），
      //    要先给 Tauri 命令与事件补上类型契约才有意义，作为后续专项
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-enum-comparison': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/no-unsafe-unary-minus': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      // 2) 没有 await 的 async 函数只是写法问题，不构成缺陷
      '@typescript-eslint/require-await': 'off',

      // switch 漏分支在扩展联合类型时最容易出错
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },

  // 测试文件
  {
    files: TEST_FILES,
    rules: {
      // 测试桩与 mock 里允许 any：把桩类型写全会喧宾夺主
      '@typescript-eslint/no-explicit-any': 'off',
      // 断言里经常直接引用对象方法（spyOn / toHaveBeenCalled 的目标）
      '@typescript-eslint/unbound-method': 'off',
    },
  },
)
