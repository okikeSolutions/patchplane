/**
 * Custom Oxlint JS plugin ported from `repos/arbeo` enforcing Patchplane's mandatory testing standard:
 * - Only property-based tests (`it.prop` / `it.effect.prop` / `it.live.prop` / `Story.check` / `Story.explore`)
 *   or structured Given-When-Then behavior scenarios executing real `given(...)`, `when(...)`, and `then(...)`
 *   steps are allowed. Standard example-based unit tests and renamed titles without real GWT steps are banned.
 * - Direct UI display-text and serialized tree-JSON assertions are banned.
 * - Pure `bun:test` imports are banned (all tests run on `@effect/vitest`).
 */

const GWT_PATTERN = /\bgiven\b[\s\S]*\bwhen\b[\s\S]*\bthen\b/i
const TEST_ROOT_NAMES = new Set(['it', 'test'])
const SCENARIO_ROOT_NAMES = new Set([
  'scenario',
  'effectScenario',
  'liveScenario',
])
const ALLOWED_MODIFIERS = new Set([
  'effect',
  'live',
  'scoped',
  'only',
  'skip',
  'todo',
  'concurrent',
  'sequential',
  'fails',
])
const TEXT_QUERY_METHODS = new Set([
  'getByText',
  'getAllByText',
  'findByText',
  'findAllByText',
  'queryByText',
  'queryAllByText',
])
const TEXT_ASSERT_MATCHERS = new Set(['toHaveText', 'toHaveTextContent'])
const STRING_ASSERT_MATCHERS = new Set([
  'toContain',
  'toBe',
  'toEqual',
  'toMatch',
])
const RENDERED_TEXT_HELPERS = new Set([
  'text',
  'renderedText',
  'screenText',
  'allText',
  'collectedText',
  'treeText',
])

function unwrapTsExpr(node) {
  let cur = node
  while (
    cur &&
    (cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'ParenthesizedExpression')
  ) {
    cur = cur.expression
  }
  return cur
}

function flattenCallee(node) {
  const cur = unwrapTsExpr(node)
  if (!cur) return null
  if (cur.type === 'Identifier') {
    return [cur.name]
  }
  if (
    cur.type === 'MemberExpression' &&
    !cur.computed &&
    cur.property?.type === 'Identifier'
  ) {
    const left = flattenCallee(cur.object)
    if (left === null) return null
    return [...left, cur.property.name]
  }
  if (cur.type === 'CallExpression') {
    return flattenCallee(cur.callee)
  }
  return null
}

function extractStaticString(node) {
  if (!node) return null
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value
  }
  if (node.type === 'TemplateLiteral') {
    return node.quasis.map((q) => q.value.cooked ?? q.value.raw ?? '').join('')
  }
  return null
}

function collectStructuredGwtPhases(
  node,
  found = new Set(),
  visited = new WeakSet(),
) {
  if (!node || typeof node !== 'object' || visited.has(node)) return found
  visited.add(node)

  if (node.type === 'CallExpression') {
    const parts = flattenCallee(node.callee)
    if (parts !== null && parts.length > 0) {
      const last = parts[parts.length - 1]
      if (
        (parts.length === 1 || parts.length === 2) &&
        (last === 'given' || last === 'when' || last === 'then')
      ) {
        found.add(last)
      }
    }
  }

  for (const key of Object.keys(node)) {
    if (key === 'parent') continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        collectStructuredGwtPhases(item, found, visited)
      }
    } else if (child && typeof child === 'object') {
      collectStructuredGwtPhases(child, found, visited)
    }
  }
  return found
}

function hasStructuredGwtBody(node) {
  if (!node) return false
  const phases = collectStructuredGwtPhases(node)
  return phases.has('given') && phases.has('when') && phases.has('then')
}

function containsPropertyCheckCall(node, visited = new WeakSet()) {
  if (!node || typeof node !== 'object' || visited.has(node)) return false
  visited.add(node)

  if (node.type === 'CallExpression') {
    const parts = flattenCallee(node.callee)
    if (parts !== null) {
      const joined = parts.join('.')
      if (
        joined === 'Story.check' ||
        joined === 'Story.explore' ||
        joined === 'Arbitrary.checkEffect'
      ) {
        return true
      }
    }
  }

  for (const key of Object.keys(node)) {
    if (key === 'parent') continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) {
        if (containsPropertyCheckCall(item, visited)) return true
      }
    } else if (child && typeof child === 'object') {
      if (containsPropertyCheckCall(child, visited)) return true
    }
  }
  return false
}

function isJsonStringifyToJson(node) {
  const cur = unwrapTsExpr(node)
  if (!cur || cur.type !== 'CallExpression') return false
  const parts = flattenCallee(cur.callee)
  if (parts?.join('.') !== 'JSON.stringify') return false
  const firstArg = unwrapTsExpr(cur.arguments?.[0])
  if (!firstArg || firstArg.type !== 'CallExpression') return false
  const innerParts = flattenCallee(firstArg.callee)
  return innerParts !== null && innerParts[innerParts.length - 1] === 'toJSON'
}

function isDotTextCall(node) {
  const cur = unwrapTsExpr(node)
  if (!cur) return false
  if (cur.type === 'Identifier' && RENDERED_TEXT_HELPERS.has(cur.name)) {
    return true
  }
  if (cur.type !== 'CallExpression') return false
  const parts = flattenCallee(cur.callee)
  if (parts === null || (cur.arguments?.length ?? 0) !== 0) return false
  const last = parts[parts.length - 1]
  return (
    (parts.length >= 2 && last === 'text') ||
    (parts.length === 1 && RENDERED_TEXT_HELPERS.has(last))
  )
}

function unwrapExpectArg(matcherCall) {
  let obj = matcherCall.callee?.object
  if (
    obj?.type === 'MemberExpression' &&
    !obj.computed &&
    obj.property?.type === 'Identifier' &&
    obj.property.name === 'not'
  ) {
    obj = obj.object
  }
  if (obj?.type !== 'CallExpression') return null
  const parts = flattenCallee(obj.callee)
  if (parts?.length !== 1 || parts[0] !== 'expect') return null
  return obj.arguments?.[0] ?? null
}

const onlyPropertyOrScenarioRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require every test to be either a property-based test (`it.prop` / `it.effect.prop` / `it.live.prop` / `Story.check`) or a structured Given-When-Then behavior scenario executing real `given(...)`, `when(...)`, and `then(...)` steps.',
    },
    messages: {
      bannedUnitTest:
        'Example-based unit tests are banned. Write a property-based test (`it.prop` / `it.effect.prop` / `it.live.prop` / `Story.explore`) or a Given-When-Then behavior scenario executing structured `given(...)`, `when(...)`, and `then(...)` steps.',
      missingGwtSteps:
        'Scenario tests must execute structured `given(...)`, `when(...)`, and `then(...)` steps (do not merely rename a test description to Given/When/Then).',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.parent?.type === 'CallExpression' &&
          node.parent.callee === node
        ) {
          return
        }
        const parts = flattenCallee(node.callee)
        if (parts === null || parts.length === 0) return

        if (
          SCENARIO_ROOT_NAMES.has(parts[0]) &&
          (parts.length === 1 ||
            (parts.length === 2 && ALLOWED_MODIFIERS.has(parts[1])))
        ) {
          const firstArg = node.arguments?.[0]
          const scenarioTitle = extractStaticString(firstArg)
          const scenarioBody = node.arguments?.[1]
          if (scenarioTitle !== null && !GWT_PATTERN.test(scenarioTitle)) {
            context.report({ node, messageId: 'bannedUnitTest' })
            return
          }
          if (scenarioBody && !hasStructuredGwtBody(scenarioBody)) {
            context.report({ node, messageId: 'missingGwtSteps' })
          }
          return
        }

        if (!TEST_ROOT_NAMES.has(parts[0])) return

        const modifiers = parts.slice(1)
        if (modifiers.includes('prop')) return

        if (
          modifiers.some(
            (m) => !ALLOWED_MODIFIERS.has(m) && m !== 'each' && m !== 'for',
          )
        ) {
          return
        }

        const args = node.arguments ?? []
        let callbackArg
        for (let i = args.length - 1; i >= 1; i -= 1) {
          const candidate = unwrapTsExpr(args[i])
          if (
            candidate?.type === 'ArrowFunctionExpression' ||
            candidate?.type === 'FunctionExpression'
          ) {
            callbackArg = candidate
            break
          }
        }
        if (callbackArg && containsPropertyCheckCall(callbackArg)) return

        const title = extractStaticString(args[0])
        if (title === null) {
          if (!hasStructuredGwtBody(callbackArg)) {
            context.report({ node, messageId: 'bannedUnitTest' })
          }
          return
        }

        if (!GWT_PATTERN.test(title)) {
          context.report({ node, messageId: 'bannedUnitTest' })
          return
        }

        if (!hasStructuredGwtBody(callbackArg)) {
          context.report({ node, messageId: 'missingGwtSteps' })
        }
      },
    }
  },
}

const noUiTextAssertionsRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow UI display-text and serialized tree-JSON assertions in tests; test observable behavior instead.',
    },
    messages: {
      noTreeJsonText:
        'Do not assert rendered UI text via `JSON.stringify(...toJSON())`. Test observable state transitions, models, headers, or persisted data instead.',
      noTextQuery:
        'Do not query or assert rendered UI text with `{{name}}`. Test observable behavior instead.',
      noRenderedTextAssert:
        'Do not assert rendered `.text()` output directly. Test observable behavior (model, state, security headers, requests, persistence) instead.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const parts = flattenCallee(node.callee)
        if (parts === null || parts.length === 0) return
        const last = parts[parts.length - 1]

        if (TEXT_QUERY_METHODS.has(last)) {
          context.report({
            node,
            messageId: 'noTextQuery',
            data: { name: last },
          })
          return
        }

        if (TEXT_ASSERT_MATCHERS.has(last)) {
          context.report({
            node,
            messageId: 'noTextQuery',
            data: { name: last },
          })
          return
        }

        if (STRING_ASSERT_MATCHERS.has(last)) {
          const arg = unwrapExpectArg(node)
          if (!arg) return
          if (isJsonStringifyToJson(arg)) {
            context.report({ node, messageId: 'noTreeJsonText' })
            return
          }
          if (isDotTextCall(arg)) {
            context.report({ node, messageId: 'noRenderedTextAssert' })
          }
        }
      },
    }
  },
}

const noBunTestRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow importing `bun:test`; all tests must run on `@effect/vitest`.',
    },
    messages: {
      noBunTest:
        'Direct `bun:test` imports are banned. Import from `@effect/vitest` and `@patchplane/testing` and run with Vitest.',
    },
    schema: [],
  },
  create(context) {
    return {
      ImportDeclaration(node) {
        if (node.source?.value === 'bun:test') {
          context.report({ node, messageId: 'noBunTest' })
        }
      },
    }
  },
}

export default {
  meta: {
    name: 'patchplane-tests',
    version: '1.0.0',
  },
  rules: {
    'only-property-or-scenario': onlyPropertyOrScenarioRule,
    'no-ui-text-assertions': noUiTextAssertionsRule,
    'no-bun-test': noBunTestRule,
  },
}
