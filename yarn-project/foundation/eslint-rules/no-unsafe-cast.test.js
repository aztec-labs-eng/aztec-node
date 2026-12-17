import rule from './no-unsafe-cast.js';
import { typedCase, typedRuleTester } from './test-utils.js';

const declarations = 'interface Foo { bar: number } declare const x: { baz: string }; ';

function castToAny(code) {
  return { ...typedCase(declarations + code), errors: [{ messageId: 'castToAny' }] };
}

function doubleCast(code, through) {
  return { ...typedCase(declarations + code), errors: [{ messageId: 'doubleCast', data: { through } }] };
}

typedRuleTester.run('no-unsafe-cast', rule, {
  valid: [
    'x as Foo;',
    '<Foo>x;',
    'x as unknown;',
    'x as const;',
    'x as any[];',
    'x as Record<string, any>;',
    'x as Foo as object;',
    'x satisfies unknown as Foo;',
    'const y: any = x;',
    'function f(y: any): any { return y; }',
    'f(x as unknown) as Foo;',
    '(x as { baz: string }).baz;',
  ].map(code => typedCase(declarations + code)),
  invalid: [
    ...[
      'x as any;',
      '<any>x;',
      '(x as any).bar;',
      'f(x as any);',
      'x as Foo as any;',
      'f(x as any) as Foo;',
      '(x as any).bar as Foo;',
      'const y = { ...(x as any) };',
    ].map(castToAny),
    ...[
      ['x as unknown as Foo;', 'unknown'],
      ['x as any as Foo;', 'any'],
      ['x as never as Foo;', 'never'],
      ['x as unknown as any;', 'unknown'],
      ['<Foo><unknown>x;', 'unknown'],
      ['<Foo>(x as unknown);', 'unknown'],
      ['(x as unknown)! as Foo;', 'unknown'],
      ['((x as any)!) as Foo;', 'any'],
      ['x as any as Foo as object;', 'any'],
    ].map(([code, through]) => doubleCast(code, through)),
  ],
});
