// @ts-check

/**
 * @fileoverview Rule to disallow casts that switch type checking off: `x as any`, and the double casts
 * `x as unknown as T`, `x as any as T` and `x as never as T`.
 */

/** Types that any value can be cast to and that can then be cast to any other type. */
const CHECK_FREE_TYPES = new Map([
  ['TSAnyKeyword', 'any'],
  ['TSUnknownKeyword', 'unknown'],
  ['TSNeverKeyword', 'never'],
]);

const FIX =
  'Correct the type at its source, narrow with a type guard, or parse untrusted data with its zod schema. ' +
  'In tests, use mock<T>({ ... }), a real builder, or a test subclass.';

/** Whether a node is a cast, in either syntax. */
function isCast(node) {
  return node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion';
}

/** The operand of a cast, ignoring non-null assertions. The parser already drops parentheses. */
function getOperand(node) {
  let operand = node.expression;
  while (operand.type === 'TSNonNullExpression') {
    operand = operand.expression;
  }
  return operand;
}

/** Whether a cast is the operand of another cast, which is then the one to report. */
function isOperandOfCast(node) {
  let parent = node.parent;
  while (parent.type === 'TSNonNullExpression') {
    parent = parent.parent;
  }
  return isCast(parent);
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow casts to any and double casts through unknown, any or never',
      category: 'Best Practices',
      recommended: true,
    },
    messages: {
      castToAny: `Casting to any switches type checking off. ${FIX}`,
      doubleCast: `Casting through {{through}} switches type checking off. ${FIX}`,
    },
    schema: [],
  },

  create(context) {
    function check(node) {
      const operand = getOperand(node);
      const through = isCast(operand) && CHECK_FREE_TYPES.get(operand.typeAnnotation.type);
      if (through) {
        context.report({ node, messageId: 'doubleCast', data: { through } });
      } else if (node.typeAnnotation.type === 'TSAnyKeyword' && !isOperandOfCast(node)) {
        context.report({ node, messageId: 'castToAny' });
      }
    }

    return { TSAsExpression: check, TSTypeAssertion: check };
  },
};
