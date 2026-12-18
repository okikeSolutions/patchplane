/**
 * Custom Oxlint JS plugin ported from `repos/arbeo` enforcing Effect Match branching style:
 * - `patchplane-effect/no-ternary`: Bans all ternary and nested ternary expressions in favor of
 *   `Match.value(...)` from `effect/Match`, `Boolean.match(...)`, `Option.match(...)`, or explicit `if / else`.
 * - `patchplane-effect/prefer-match`: Bans `switch` statements, any `if / else if` chains,
 *   consecutive literal-equality `if (...) return` chains on the same subject (2+),
 *   and early-return `if (...) return` guard chains (3+, even when separated by pure `const` declarations),
 *   guiding code toward `effect/Match` or `Effect.filterOrFail(...)`.
 */

function unwrapExpr(node) {
  let cur = node
  while (
    cur &&
    (cur.type === 'TSNonNullExpression' ||
      cur.type === 'TSAsExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'TSSatisfiesExpression' ||
      cur.type === 'ParenthesizedExpression')
  ) {
    cur = cur.expression
  }
  return cur
}

function getSimpleExprKey(node) {
  const cur = unwrapExpr(node)
  if (!cur) return null
  if (cur.type === 'Identifier') {
    return cur.name
  }
  if (
    cur.type === 'MemberExpression' &&
    !cur.computed &&
    cur.property?.type === 'Identifier'
  ) {
    const objKey = getSimpleExprKey(cur.object)
    if (objKey !== null) {
      return `${objKey}.${cur.property.name}`
    }
    return null
  }
  if (cur.type === 'UnaryExpression' && cur.operator === 'typeof') {
    const argKey = getSimpleExprKey(cur.argument)
    if (argKey !== null) {
      return `typeof:${argKey}`
    }
    return null
  }
  return null
}

function isSimpleLiteral(node) {
  const cur = unwrapExpr(node)
  if (!cur) return false
  if (cur.type === 'Literal') {
    return (
      typeof cur.value === 'string' ||
      typeof cur.value === 'number' ||
      typeof cur.value === 'boolean'
    )
  }
  if (
    cur.type === 'UnaryExpression' &&
    cur.operator === '-' &&
    cur.argument?.type === 'Literal' &&
    typeof cur.argument.value === 'number'
  ) {
    return true
  }
  return false
}

/**
 * Extracts a single subject key when a test expression is purely comparing
 * one subject against literals (e.g. `x === "a"`, `x === "a" || x === "b"`,
 * `raw.length === 0 || raw === "—"`). Returns null otherwise.
 */
function extractLiteralDispatchSubject(node) {
  const cur = unwrapExpr(node)
  if (!cur) return null

  if (cur.type === 'LogicalExpression' && cur.operator === '||') {
    const left = extractLiteralDispatchSubject(cur.left)
    const right = extractLiteralDispatchSubject(cur.right)
    if (left !== null && left === right) {
      return left
    }
    return null
  }

  if (
    cur.type === 'BinaryExpression' &&
    (cur.operator === '===' || cur.operator === '==')
  ) {
    const leftKey = getSimpleExprKey(cur.left)
    const rightKey = getSimpleExprKey(cur.right)
    if (leftKey !== null && isSimpleLiteral(cur.right)) {
      if (leftKey.endsWith('.length')) {
        return leftKey.slice(0, -7)
      }
      return leftKey
    }
    if (rightKey !== null && isSimpleLiteral(cur.left)) {
      if (rightKey.endsWith('.length')) {
        return rightKey.slice(0, -7)
      }
      return rightKey
    }
  }

  return null
}

function isSingleReturnBranch(stmt) {
  if (!stmt) return false
  if (stmt.type === 'ReturnStatement') return true
  if (
    stmt.type === 'BlockStatement' &&
    stmt.body.length > 0 &&
    stmt.body[stmt.body.length - 1]?.type === 'ReturnStatement'
  ) {
    return true
  }
  return false
}

function countIfChainBranches(node) {
  let count = 1
  let cur = node
  while (cur.alternate) {
    if (cur.alternate.type === 'IfStatement') {
      count += 1
      cur = cur.alternate
    } else {
      count += 1
      break
    }
  }
  return count
}

function containsYieldExpression(node) {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'YieldExpression' || node.type === 'AwaitExpression') {
    return true
  }
  if (
    node.type === 'FunctionExpression' ||
    node.type === 'FunctionDeclaration' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    return false
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'loc' || key === 'range') continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (containsYieldExpression(item)) return true
      }
    } else if (value && typeof value === 'object' && 'type' in value) {
      if (containsYieldExpression(value)) return true
    }
  }
  return false
}

function isPureConstDeclaration(stmt) {
  return (
    stmt.type === 'VariableDeclaration' &&
    stmt.kind === 'const' &&
    !containsYieldExpression(stmt)
  )
}

const plugin = {
  meta: {
    name: 'patchplane-effect',
    version: '1.0.0',
  },
  rules: {
    'no-ternary': {
      meta: {
        type: 'suggestion',
        docs: {
          description:
            'Disallow ternary and nested ternary expressions; prefer effect/Match (`Match.value(...)`), `Boolean.match(...)`, `Option.match(...)`, or explicit `if / else`.',
        },
        schema: [],
      },
      create(context) {
        return {
          ConditionalExpression(node) {
            const cons = unwrapExpr(node.consequent)
            const alt = unwrapExpr(node.alternate)
            const isNested =
              cons?.type === 'ConditionalExpression' ||
              alt?.type === 'ConditionalExpression'
            if (isNested) {
              context.report({
                node,
                message:
                  'Do not nest ternary expressions. Use `Match.value(...)` from `effect/Match` instead.',
              })
              return
            }
            context.report({
              node,
              message:
                'Do not use ternary expressions. Use `Match.value(...)` from `effect/Match`, `Boolean.match(...)`, `Option.match(...)`, or an explicit `if / else` instead.',
            })
          },
        }
      },
    },

    'prefer-match': {
      meta: {
        type: 'suggestion',
        docs: {
          description:
            'Prefer `Match.value(...)` from `effect/Match` or `Effect.filterOrFail(...)` over `switch`, `if / else if` chains, consecutive literal-equality `if (...) return` chains (2+), and early-return `if (...) return` guard chains (3+, even across pure `const` declarations).',
        },
        schema: [],
      },
      create(context) {
        function checkBlockStatements(statements) {
          if (!Array.isArray(statements) || statements.length < 2) return
          let runSubject = null
          let runStartNode = null
          let runLength = 0
          let guardStartNode = null
          let guardLength = 0

          const flushLiteralRun = () => {
            if (runLength >= 2 && runStartNode !== null) {
              context.report({
                node: runStartNode,
                message: `Replace consecutive literal-equality \`if (${runSubject} === ...)\` return branches with \`Match.value(${runSubject})\` from \`effect/Match\`.`,
              })
            }
            runSubject = null
            runStartNode = null
            runLength = 0
          }

          const flushGuardRun = () => {
            if (guardLength >= 3 && guardStartNode !== null) {
              context.report({
                node: guardStartNode,
                message:
                  'Replace early-return `if (...) return` guard chains (3+) with `Match.value(...)` or `Effect.filterOrFail(...)`.',
              })
            }
            guardStartNode = null
            guardLength = 0
          }

          for (const stmt of statements) {
            if (
              stmt.type === 'IfStatement' &&
              stmt.alternate === null &&
              isSingleReturnBranch(stmt.consequent)
            ) {
              if (guardStartNode === null) {
                guardStartNode = stmt
                guardLength = 1
              } else {
                guardLength += 1
              }
              const subject = extractLiteralDispatchSubject(stmt.test)
              if (subject !== null) {
                if (subject === runSubject) {
                  runLength += 1
                } else {
                  flushLiteralRun()
                  runSubject = subject
                  runStartNode = stmt
                  runLength = 1
                }
              } else {
                flushLiteralRun()
              }
              continue
            }
            if (isPureConstDeclaration(stmt)) {
              flushLiteralRun()
              continue
            }
            flushLiteralRun()
            flushGuardRun()
          }
          flushLiteralRun()
          flushGuardRun()
        }

        return {
          SwitchStatement(node) {
            context.report({
              node,
              message:
                'Prefer `Match.value(...)` with `Match.when(...)` and `Match.exhaustive` / `Match.orElse(...)` from `effect/Match` instead of `switch`.',
            })
          },

          IfStatement(node) {
            // Only inspect the head of an `if / else if` chain.
            if (
              node.parent?.type === 'IfStatement' &&
              node.parent.alternate === node
            ) {
              return
            }
            if (node.alternate?.type !== 'IfStatement') {
              return
            }
            const branchCount = countIfChainBranches(node)
            if (branchCount >= 2) {
              context.report({
                node,
                message:
                  'Prefer `Match.value(...)` from `effect/Match` instead of an `if / else if` chain.',
              })
            }
          },

          BlockStatement(node) {
            checkBlockStatements(node.body)
          },
        }
      },
    },
  },
}

export default plugin
