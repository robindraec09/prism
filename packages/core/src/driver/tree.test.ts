import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  KNOWN_ROLES,
  isContextId,
  isKnownRole,
  isWebContext,
  normaliseRole,
  type ContextId,
  type KnownRole,
  type MatchedNode,
  type Role,
  type UiNode,
} from '../index.js';

describe('isKnownRole', () => {
  it.each([...KNOWN_ROLES])('accepts the protocol 1.0 role %s', (role) => {
    expect(isKnownRole(role)).toBe(true);
  });

  it.each(['treeitem', 'Button', '', 'menuitemcheckbox'])('rejects %j', (role) => {
    expect(isKnownRole(role)).toBe(false);
  });
});

describe('normaliseRole', () => {
  it('keeps known roles', () => {
    expect(normaliseRole('switch')).toBe('switch');
  });

  it('maps unknown roles to generic (protocol.md §2.3 rule 2)', () => {
    expect(normaliseRole('carousel')).toBe('generic');
    expect(normaliseRole('')).toBe('generic');
  });

  it('narrows to KnownRole', () => {
    expectTypeOf(normaliseRole('x')).toEqualTypeOf<KnownRole>();
  });
});

// The schema's pattern for NodeBase.context: ^(native|web:[^/]+(/.+)?)$
const validWeb = ['web:9A3F', 'web:9A3F/frame-2', 'web:9A3F/frame/nested', 'web:a b'];
const invalid = [
  '',
  'webview',
  'web:',
  'web:/frame-2',
  'web:9A3F/',
  'Native',
  'native:x',
  ' native',
];

describe('isWebContext', () => {
  it.each(validWeb)('accepts %j', (context) => {
    expect(isWebContext(context)).toBe(true);
  });

  it.each(['native', ...invalid])('rejects %j', (context) => {
    expect(isWebContext(context)).toBe(false);
  });
});

describe('isContextId', () => {
  it.each(['native', ...validWeb])('accepts %j', (context) => {
    expect(isContextId(context)).toBe(true);
  });

  it.each(invalid)('rejects %j', (context) => {
    expect(isContextId(context)).toBe(false);
  });

  it('agrees with the schema pattern', () => {
    const schemaPattern = /^(native|web:[^/]+(\/.+)?)$/;
    for (const context of ['native', ...validWeb, ...invalid]) {
      expect(isContextId(context)).toBe(schemaPattern.test(context));
    }
  });
});

describe('tree types', () => {
  it('keeps roles open but autocompletes known ones', () => {
    const known: Role = 'button';
    const future: Role = 'treeitem';
    expect([known, future]).toHaveLength(2);
    expectTypeOf<KnownRole>().toMatchTypeOf<Role>();
  });

  it('restricts context IDs to native and web:*', () => {
    const ok: ContextId[] = ['native', 'web:abc', 'web:abc/f1'];
    // @ts-expect-error -- 'webview' is a role, not a context ID
    const bad: ContextId = 'webview';
    expect([ok, bad]).toHaveLength(2);
  });

  it('gives find matches childCount instead of children', () => {
    expectTypeOf<MatchedNode['childCount']>().toEqualTypeOf<number>();
    expectTypeOf<UiNode['children']>().toEqualTypeOf<readonly UiNode[]>();
    expectTypeOf<MatchedNode['children']>().toEqualTypeOf<undefined>();
    const node = { childCount: 0 } as MatchedNode;
    // @ts-expect-error -- matches carry no children
    const withChildren: MatchedNode = { ...node, children: [] };
    expect(withChildren.childCount).toBe(0);
  });
});
