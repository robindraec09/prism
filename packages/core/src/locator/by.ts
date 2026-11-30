import { PrismError } from '../driver/errors.js';
import type {
  CssLocator,
  LabelLocator,
  Locator,
  LocatorOptions,
  PlatformLocator,
  RegexSpec,
  RoleLocator,
  TestIdLocator,
  TextLocator,
  TextMatch,
} from '../driver/locator.js';
import { isKnownRole, type KnownRole } from '../driver/tree.js';
import { normaliseText } from './text.js';

/**
 * Text to match: a string (case-insensitive substring unless `exact`) or a
 * regular expression (flag `i` only).
 *
 * @example
 * ```ts
 * import type { TextQuery } from '@prismtest/core';
 *
 * const plain: TextQuery = 'Sign in';
 * const pattern: TextQuery = /^order #\d+$/i;
 * ```
 */
export type TextQuery = string | RegExp;

/**
 * Options of `by.text` and `by.label`.
 *
 * @example
 * ```ts
 * import { by, type TextOptions } from '@prismtest/core';
 *
 * const opts: TextOptions = { exact: true, filter: { visible: true } };
 * by.text('OK', opts);
 * ```
 */
export interface TextOptions extends LocatorOptions {
  /**
   * `true`: whole string, case-sensitive (after whitespace normalisation).
   * Default: case-insensitive substring. Not allowed with a `RegExp`.
   */
  readonly exact?: boolean;
}

/**
 * Options of `by.role`.
 *
 * @example
 * ```ts
 * import { by, type RoleOptions } from '@prismtest/core';
 *
 * const opts: RoleOptions = { name: 'Sign in', exact: true };
 * by.role('button', opts);
 * ```
 */
export interface RoleOptions extends LocatorOptions {
  /** Accessible name to match. */
  readonly name?: TextQuery;
  /** Applies to `name`, as in {@link TextOptions.exact}. */
  readonly exact?: boolean;
}

/**
 * The branches of `by.platform`: one locator per platform, plus `default` for
 * the others. At least one is required.
 *
 * @example
 * ```ts
 * import { by, type PlatformBranches } from '@prismtest/core';
 *
 * const branches: PlatformBranches = { web: by.css('a.back'), default: by.text('Back') };
 * ```
 */
export interface PlatformBranches {
  /** Used in browser pages and WebViews (`web:*` contexts). */
  readonly web?: Locator;
  /** Used in the native context on Android. */
  readonly android?: Locator;
  /** Used in the native context on iOS. */
  readonly ios?: Locator;
  /** Used when the context's own branch is absent. */
  readonly default?: Locator;
}

function invalid(message: string, details: Record<string, unknown>): PrismError {
  return new PrismError({ code: 'invalid-request', message, details });
}

/** Copies only the locator options that are set, so the AST stays minimal. */
function pickOptions(options: LocatorOptions | undefined, call: string): LocatorOptions {
  if (options === undefined) return {};
  const { nth, includeWebContent, filter } = options;
  if (nth !== undefined && !Number.isInteger(nth)) {
    throw invalid(
      `${call}: nth must be an integer (0-based, negative counts from the end); got ${String(nth)}.`,
      {
        nth,
      },
    );
  }
  return {
    ...(nth === undefined ? {} : { nth }),
    ...(includeWebContent === undefined ? {} : { includeWebContent }),
    ...(filter === undefined ? {} : { filter }),
  };
}

function toRegexSpec(re: RegExp, call: string): RegexSpec {
  if (re.flags !== '' && re.flags !== 'i') {
    throw invalid(
      `${call}: regex ${String(re)} uses flags "${re.flags}", but locators allow only "i" so that drivers on every platform agree (protocol.md §3.4). Remove the other flags.`,
      { source: re.source, flags: re.flags },
    );
  }
  return re.flags === 'i' ? { source: re.source, flags: 'i' } : { source: re.source };
}

function toTextMatch(query: TextQuery, exact: boolean | undefined, call: string): TextMatch {
  if (query instanceof RegExp) {
    if (exact !== undefined) {
      throw invalid(
        `${call}: "exact" cannot be combined with a regex. Anchor the regex with ^ and $ instead.`,
        {
          source: query.source,
        },
      );
    }
    return { regex: toRegexSpec(query, call) };
  }
  if (typeof query !== 'string') {
    throw invalid(`${call}: expected a string or RegExp, got ${typeof query}.`, { query });
  }
  if (normaliseText(query) === '') {
    throw invalid(
      `${call}: the text is empty after whitespace normalisation, so it would match every node with text. Pass the text to look for.`,
      { query },
    );
  }
  return exact === undefined ? { text: query } : { text: query, exact };
}

/**
 * Locator builders: `by.*` calls return plain locator data (the AST of
 * protocol.md §3.1) that every driver understands. Builders validate their
 * input and throw `PrismError` with code `invalid-request` on mistakes.
 *
 * @example
 * ```ts
 * import { by } from '@prismtest/core';
 *
 * by.role('button', { name: 'Sign in' });
 * by.text('My orders');
 * by.testId('sign_in');
 * by.css('form button[type=submit]');
 * by.platform({ android: by.testId('sign_in'), ios: by.testId('signInButton') });
 * ```
 */
export const by = {
  /**
   * Matches nodes by role and, optionally, accessible name. Roles are the
   * protocol's cross-platform vocabulary (`button`, `textbox`, `link`, …), so
   * one locator finds an Android `Button`, an iOS `XCUIElementTypeButton`
   * and an HTML `<button>`.
   *
   * @param role - A protocol 1.0 role (see `KNOWN_ROLES`).
   * @param options - `name` (string or RegExp), `exact`, `nth`, `filter`, `includeWebContent`.
   * @returns A `role` locator.
   * @throws PrismError `invalid-request` for an unknown role or a bad name.
   *
   * @example
   * ```ts
   * import { by } from '@prismtest/core';
   *
   * by.role('button', { name: 'Sign in' });
   * by.role('heading', { name: /^orders$/i });
   * by.role('textbox', { nth: 0 });
   * ```
   */
  role(role: KnownRole, options?: RoleOptions): RoleLocator {
    if (typeof role !== 'string' || !isKnownRole(role)) {
      throw invalid(
        `by.role: "${String(role)}" is not a protocol 1.0 role, so it would never match. Use one of KNOWN_ROLES, for example "button", "textbox" or "link".`,
        { role },
      );
    }
    if (options?.exact !== undefined && options.name === undefined) {
      throw invalid('by.role: "exact" applies to "name", but no name was given.', { role });
    }
    return {
      kind: 'role',
      role,
      ...(options?.name === undefined
        ? {}
        : { name: toTextMatch(options.name, options.exact, 'by.role name') }),
      ...pickOptions(options, 'by.role'),
    };
  },

  /**
   * Matches nodes by the text they render; if no node's text matches, by
   * accessible name. When a node and its descendant both match, only the
   * innermost is kept (actions then retarget to the tappable ancestor).
   *
   * @param text - Case-insensitive substring by default, or a RegExp.
   * @param options - `exact`, `nth`, `filter`, `includeWebContent`.
   * @returns A `text` locator.
   * @throws PrismError `invalid-request` for empty text or bad regex flags.
   *
   * @example
   * ```ts
   * import { by } from '@prismtest/core';
   *
   * by.text('My orders');
   * by.text('Sign in', { exact: true });
   * by.text(/^Order #\d+$/);
   * ```
   */
  text(text: TextQuery, options?: TextOptions): TextLocator {
    return {
      kind: 'text',
      ...toTextMatch(text, options?.exact, 'by.text'),
      ...pickOptions(options, 'by.text'),
    };
  },

  /**
   * Matches nodes by accessible name only (what a screen reader announces):
   * form fields by their label, icon buttons by their content description.
   *
   * @param text - Case-insensitive substring by default, or a RegExp.
   * @param options - `exact`, `nth`, `filter`, `includeWebContent`.
   * @returns A `label` locator.
   * @throws PrismError `invalid-request` for empty text or bad regex flags.
   *
   * @example
   * ```ts
   * import { by } from '@prismtest/core';
   *
   * by.label('Email');
   * by.label(/e-?mail/i);
   * ```
   */
  label(text: TextQuery, options?: TextOptions): LabelLocator {
    return {
      kind: 'label',
      ...toTextMatch(text, options?.exact, 'by.label'),
      ...pickOptions(options, 'by.label'),
    };
  },

  /**
   * Matches nodes by test ID: `data-testid` on web (or the configured
   * attribute), `accessibilityIdentifier` on iOS, `resource-id` on Android.
   * On Android, `'sign_in'` also matches `com.shop:id/sign_in`.
   *
   * @param value - The exact test ID (case-sensitive).
   * @param options - `nth`, `filter`, `includeWebContent`.
   * @returns A `testId` locator.
   * @throws PrismError `invalid-request` for an empty value.
   *
   * @example
   * ```ts
   * import { by } from '@prismtest/core';
   *
   * by.testId('sign_in');
   * ```
   */
  testId(value: string, options?: LocatorOptions): TestIdLocator {
    if (typeof value !== 'string' || value === '') {
      throw invalid(
        'by.testId: the test ID is empty. Nodes never have an empty test ID, so this would never match.',
        {
          value,
        },
      );
    }
    return { kind: 'testId', value, ...pickOptions(options, 'by.testId') };
  },

  /**
   * Matches elements with a CSS selector, evaluated by the browser. Works in
   * browser pages and WebViews only; in a native context it fails with
   * `unsupported`. For one locator that works everywhere, wrap it:
   * `by.platform({ web: by.css(…), default: by.testId(…) })`.
   *
   * @param selector - Any selector the browser accepts.
   * @param options - `nth`, `filter`. `includeWebContent` is rejected: it
   *   selects native accessibility nodes of WebViews, which CSS never sees.
   * @returns A `css` locator.
   * @throws PrismError `invalid-request` for an empty selector or
   *   `includeWebContent`.
   *
   * @example
   * ```ts
   * import { by } from '@prismtest/core';
   *
   * by.css('form button[type=submit]');
   * by.css('li.order', { nth: -1, filter: { visible: true } });
   * ```
   */
  css(selector: string, options?: LocatorOptions): CssLocator {
    if (typeof selector !== 'string' || selector.trim() === '') {
      throw invalid(
        'by.css: the selector is empty. Pass a CSS selector such as "button[type=submit]".',
        { selector },
      );
    }
    if (options?.includeWebContent !== undefined) {
      throw invalid(
        'by.css: includeWebContent selects the native accessibility nodes of a WebView, but CSS is evaluated by the browser on the DOM, so it has no effect. Remove it.',
        { selector },
      );
    }
    return { kind: 'css', selector, ...pickOptions(options, 'by.css') };
  },

  /**
   * Per-platform overrides in one definition (CORE-3). Prism picks the branch
   * for the context it searches: `web` in browser pages and WebViews,
   * `android` or `ios` in native apps, else `default`.
   *
   * @param branches - At least one of `web`, `android`, `ios`, `default`.
   * @param options - `nth`, `filter`, `includeWebContent`, applied to the chosen branch's matches.
   * @returns A `platform` locator.
   * @throws PrismError `invalid-request` when no branch is given.
   *
   * @example
   * ```ts
   * import { by } from '@prismtest/core';
   *
   * const signIn = by.platform({
   *   web: by.role('button', { name: 'Sign in' }),
   *   android: by.testId('sign_in'),
   *   ios: by.testId('signInButton'),
   * });
   * ```
   */
  platform(branches: PlatformBranches, options?: LocatorOptions): PlatformLocator {
    const keys = (['web', 'android', 'ios', 'default'] as const).filter(
      (k) => branches[k] !== undefined,
    );
    if (keys.length === 0) {
      throw invalid(
        'by.platform: no branch given. Pass at least one of web, android, ios or default.',
        {},
      );
    }
    const picked: Record<string, Locator> = {};
    for (const key of keys) picked[key] = branches[key] as Locator;
    return {
      kind: 'platform',
      ...picked,
      ...pickOptions(options, 'by.platform'),
    } as PlatformLocator;
  },
} as const;
