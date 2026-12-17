import { readFileSync } from 'node:fs'
import path from 'node:path'

const REGISTRY_PATH = path.resolve(
  process.cwd(),
  'config/effect-boundaries.json',
)

const RUNTIME_NAMES = new Set([
  'runPromise',
  'runPromiseExit',
  'runSync',
  'runSyncExit',
  'runFork',
  'runCallback',
])

const PROMISE_STATIC_METHODS = new Set([
  'all',
  'allSettled',
  'any',
  'race',
  'reject',
  'resolve',
  'withResolvers',
])

const PROMISE_CHAIN_METHODS = new Set(['then', 'catch', 'finally'])

function loadRegistry() {
  try {
    const raw = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))
    const byFile = new Map()
    let entries = []
    if (Array.isArray(raw.exceptions)) {
      entries = raw.exceptions
    }
    for (const entry of entries) {
      const normalized = String(entry.file).replaceAll('\\', '/')
      const current = byFile.get(normalized) ?? {
        'try-promise': 0,
        'async-boundary': 0,
        'native-promise': 0,
      }
      current[entry.kind] =
        (current[entry.kind] ?? 0) + Number(entry.expectedCount ?? 0)
      byFile.set(normalized, current)
    }
    return byFile
  } catch {
    return new Map()
  }
}

const REGISTRY_BY_FILE = loadRegistry()

function relativeRepoPath(filename) {
  return path.relative(process.cwd(), filename).replaceAll('\\', '/')
}

function isProductionOrFixtureFile(relPath) {
  if (relPath.startsWith('tests/fixtures/')) {
    return true
  }
  if (!relPath.startsWith('packages/') && !relPath.startsWith('apps/')) {
    return false
  }
  return !relPath.endsWith('.test.ts') && !relPath.includes('/__tests__/')
}

function extractMemberName(memberExpr) {
  if (
    memberExpr.computed === false &&
    memberExpr.property?.type === 'Identifier'
  ) {
    return memberExpr.property.name
  }
  if (
    memberExpr.computed === true &&
    memberExpr.property?.type === 'Literal' &&
    typeof memberExpr.property.value === 'string'
  ) {
    return memberExpr.property.value
  }
  return undefined
}

function walkAst(node, visit, visited = new WeakSet()) {
  if (!node || typeof node !== 'object' || visited.has(node)) return
  visited.add(node)
  visit(node)
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        walkAst(item, visit, visited)
      }
    } else if (child && typeof child === 'object') {
      walkAst(child, visit, visited)
    }
  }
}

function collectEffectBindings(program) {
  const rootEffectNamespaces = new Set()
  const effectNamespaces = new Set()
  const effectNamed = new Map()

  for (const stmt of program.body ?? []) {
    if (stmt.type !== 'ImportDeclaration') continue
    const source = stmt.source?.value
    if (source !== 'effect' && source !== 'effect/Effect') continue
    for (const spec of stmt.specifiers ?? []) {
      const local = spec.local?.name
      if (typeof local !== 'string') continue
      if (
        source === 'effect/Effect' &&
        (spec.type === 'ImportNamespaceSpecifier' ||
          spec.type === 'ImportDefaultSpecifier')
      ) {
        effectNamespaces.add(local)
      } else if (
        source === 'effect/Effect' &&
        spec.type === 'ImportSpecifier'
      ) {
        effectNamed.set(local, spec.imported?.name)
      } else if (
        source === 'effect' &&
        spec.type === 'ImportNamespaceSpecifier'
      ) {
        rootEffectNamespaces.add(local)
      } else if (
        source === 'effect' &&
        spec.type === 'ImportSpecifier' &&
        spec.imported?.name === 'Effect'
      ) {
        effectNamespaces.add(local)
      }
    }
  }

  const isEffectNamespaceExpr = (expr) => {
    if (!expr) return false
    if (expr.type === 'Identifier' && effectNamespaces.has(expr.name)) {
      return true
    }
    if (
      expr.type === 'MemberExpression' &&
      expr.object?.type === 'Identifier' &&
      rootEffectNamespaces.has(expr.object.name) &&
      extractMemberName(expr) === 'Effect'
    ) {
      return true
    }
    return false
  }

  walkAst(program, (node) => {
    if (node.type !== 'VariableDeclarator' || !node.init) return
    if (node.id?.type === 'Identifier' && isEffectNamespaceExpr(node.init)) {
      effectNamespaces.add(node.id.name)
      return
    }
    if (node.id?.type === 'ObjectPattern' && isEffectNamespaceExpr(node.init)) {
      for (const prop of node.id.properties ?? []) {
        if (prop.type !== 'Property') continue
        let keyName
        if (prop.key?.type === 'Identifier') {
          keyName = prop.key.name
        } else if (
          prop.key?.type === 'Literal' &&
          typeof prop.key.value === 'string'
        ) {
          keyName = prop.key.value
        }
        let localName
        if (prop.value?.type === 'Identifier') {
          localName = prop.value.name
        }
        if (typeof keyName === 'string' && typeof localName === 'string') {
          effectNamed.set(localName, keyName)
        }
      }
    }
    if (
      node.id?.type === 'ObjectPattern' &&
      node.init.type === 'Identifier' &&
      rootEffectNamespaces.has(node.init.name)
    ) {
      for (const prop of node.id.properties ?? []) {
        if (
          prop.type === 'Property' &&
          prop.key?.type === 'Identifier' &&
          prop.key.name === 'Effect' &&
          prop.value?.type === 'Identifier'
        ) {
          effectNamespaces.add(prop.value.name)
        }
      }
    }
  })

  return {
    callName(node) {
      if (node.type !== 'CallExpression') return undefined
      const { callee } = node
      if (callee.type === 'Identifier') {
        return effectNamed.get(callee.name)
      }
      if (
        callee.type === 'MemberExpression' &&
        isEffectNamespaceExpr(callee.object)
      ) {
        return extractMemberName(callee)
      }
      return undefined
    },
  }
}

const noUnregisteredPromiseBoundary = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Reject unregistered Promise orchestration, Effect.tryPromise, and async/await in production files.',
    },
    schema: [],
  },
  create(context) {
    const relPath = relativeRepoPath(context.filename)
    if (!isProductionOrFixtureFile(relPath)) return {}

    const allowed = REGISTRY_BY_FILE.get(relPath) ?? {
      'try-promise': 0,
      'async-boundary': 0,
      'native-promise': 0,
    }
    const counts = {
      'try-promise': 0,
      'async-boundary': 0,
      'native-promise': 0,
    }
    /** @type {{ callName: (node: unknown) => string | undefined }} */
    let bindings = { callName: () => undefined }

    const reportIfExceeded = (kind, node, message) => {
      counts[kind] += 1
      if (counts[kind] > (allowed[kind] ?? 0)) {
        context.report({ node, message })
      }
    }

    const inspectFn = (node) => {
      if (node.async === true) {
        reportIfExceeded(
          'async-boundary',
          node,
          'Unregistered async function. Use Effect.gen / Effect.fn or register a boundary exception in config/effect-boundaries.json.',
        )
      }
    }

    return {
      Program(node) {
        bindings = collectEffectBindings(node)
      },
      FunctionDeclaration: inspectFn,
      FunctionExpression: inspectFn,
      ArrowFunctionExpression: inspectFn,
      NewExpression(node) {
        if (
          node.callee?.type === 'Identifier' &&
          node.callee.name === 'Promise'
        ) {
          reportIfExceeded(
            'native-promise',
            node,
            'Unregistered `new Promise(...)`. Use Effect.callback or register a boundary exception.',
          )
        }
      },
      CallExpression(node) {
        const effName = bindings.callName(node)
        if (effName === 'promise') {
          context.report({
            node,
            message:
              'Effect.promise is disallowed in production code. Use native Effect APIs or a registered Effect.tryPromise boundary with typed catch.',
          })
          return
        }
        if (effName === 'tryPromise') {
          reportIfExceeded(
            'try-promise',
            node,
            'Unregistered Effect.tryPromise boundary. Register it in config/effect-boundaries.json with typed error mapping and interruption behavior.',
          )
          return
        }
        if (
          node.callee?.type === 'MemberExpression' &&
          node.callee.computed === false &&
          node.callee.property?.type === 'Identifier'
        ) {
          const prop = node.callee.property.name
          if (
            node.callee.object?.type === 'Identifier' &&
            node.callee.object.name === 'Promise' &&
            PROMISE_STATIC_METHODS.has(prop)
          ) {
            reportIfExceeded(
              'native-promise',
              node,
              `Unregistered Promise.${prop} call. Use Effect combinators instead.`,
            )
          } else if (
            effName === undefined &&
            PROMISE_CHAIN_METHODS.has(prop) &&
            !(
              node.callee.object?.type === 'Identifier' &&
              (node.callee.object.name === 'Effect' ||
                node.callee.object.name === 'Stream')
            )
          ) {
            reportIfExceeded(
              'native-promise',
              node,
              `Unregistered Promise .${prop}() chain. Keep async orchestration in Effect.`,
            )
          }
        }
      },
    }
  },
}

const noDetachedEffectFork = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow Effect.forkDetach / Effect.runFork in production code outside registered entrypoints.',
    },
    schema: [],
  },
  create(context) {
    const relPath = relativeRepoPath(context.filename)
    if (!isProductionOrFixtureFile(relPath)) return {}
    /** @type {{ callName: (node: unknown) => string | undefined }} */
    let bindings = { callName: () => undefined }
    return {
      Program(node) {
        bindings = collectEffectBindings(node)
      },
      CallExpression(node) {
        const name = bindings.callName(node)
        if (name === 'forkDetach' || name === 'runFork') {
          context.report({
            node,
            message: `Effect.${name} creates detached background work. Use Effect.forkScoped or structured concurrency.`,
          })
        }
      },
    }
  },
}

const noThrowInEffectSync = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow throwing inside Effect.sync; use Effect.try with typed errors.',
    },
    schema: [],
  },
  create(context) {
    const relPath = relativeRepoPath(context.filename)
    if (!isProductionOrFixtureFile(relPath)) return {}
    /** @type {{ callName: (node: unknown) => string | undefined }} */
    let bindings = { callName: () => undefined }
    const syncStack = []
    return {
      Program(node) {
        bindings = collectEffectBindings(node)
      },
      CallExpression(node) {
        if (bindings.callName(node) === 'sync') {
          syncStack.push(node)
        }
      },
      'CallExpression:exit'(node) {
        if (syncStack[syncStack.length - 1] === node) {
          syncStack.pop()
        }
      },
      ThrowStatement(node) {
        if (syncStack.length > 0) {
          context.report({
            node,
            message:
              'Do not throw inside Effect.sync (it creates an untyped defect). Use Effect.try with a typed error.',
          })
        }
      },
    }
  },
}

const noUntilExecutedVerificationQueue = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Ban deduplicate: "untilExecuted" on PersistedQueue offers (ADR 0011 / S-15: erases prior failure records).',
    },
    schema: [],
  },
  create(context) {
    const relPath = relativeRepoPath(context.filename)
    if (!isProductionOrFixtureFile(relPath)) return {}
    return {
      Property(node) {
        let val = node.value
        while (
          val &&
          (val.type === 'TSAsExpression' ||
            val.type === 'TSSatisfiesExpression' ||
            val.type === 'ParenthesizedExpression')
        ) {
          val = val.expression
        }
        if (
          node.computed === false &&
          node.key?.type === 'Identifier' &&
          node.key.name === 'deduplicate' &&
          val?.type === 'Literal' &&
          val.value === 'untilExecuted'
        ) {
          context.report({
            node,
            message:
              'deduplicate: "untilExecuted" is banned on Patchplane queues (erases prior failure records). Track queue offers and dead-letter escalation in PostgreSQL.',
          })
        }
      },
    }
  },
}

const noRawEffectRun = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Unconditionally ban raw Effect.runPromise / runPromiseExit / runSync / runSyncExit / runFork / runCallback across the repository; use ManagedRuntime, BunRuntime.runMain, or @effect/vitest.',
    },
    schema: [],
  },
  create(context) {
    /** @type {{ callName: (node: unknown) => string | undefined }} */
    let bindings = { callName: () => undefined }
    return {
      Program(node) {
        bindings = collectEffectBindings(node)
      },
      CallExpression(node) {
        const effName = bindings.callName(node)
        if (typeof effName === 'string' && RUNTIME_NAMES.has(effName)) {
          context.report({
            node,
            message: `Raw Effect.${effName} is banned. Use a scoped ManagedRuntime (ManagedRuntime.make(...)), BunRuntime.runMain(...), or @effect/vitest instead.`,
          })
        }
      },
    }
  },
}

export default {
  meta: {
    name: 'patchplane',
  },
  rules: {
    'no-raw-effect-run': noRawEffectRun,
    'no-unregistered-promise-boundary': noUnregisteredPromiseBoundary,
    'no-detached-effect-fork': noDetachedEffectFork,
    'no-throw-in-effect-sync': noThrowInEffectSync,
    'no-until-executed-verification-queue': noUntilExecutedVerificationQueue,
  },
}
