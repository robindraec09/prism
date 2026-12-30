# Design note: normalised UI tree and host↔agent protocol

| | |
| --- | --- |
| Task | P0-02, P0-02a, P0-02b, P0-20, P0-27a, P1-02 |
| Requirements | CORE-2, CORE-3, CORE-4, CORE-5, CORE-9, WEB-1, AND-2, IOS-1, IOS-4, HYB-1, HYB-2, API-8, HEAL-1, VIS-1..3, PERF-9 |
| Protocol version | **1.1.0** (proposed in P1-02, an additive minor version; hosts and agents that implement 1.0 keep working, §5.1). Protocol 1.x stays a draft until the Alpha gate (roadmap phase 1 decision D8, approved 2026-12-30, §15). Changes are logged in §15 |
| Status | Proposed, revision 8 (P1-02: protocol 1.1.0, §15), pending human sign-off (roadmap H-7) and merge. Revisions 4 (P0-02a), 5 (P0-02b), 6 (P0-20) and 7 (P0-27a) were merged; revision 3 was accepted: reviewer approved; open questions answered by the maintainer on 2026-11-27 (§14) |
| Machine-readable schema | [`protocol.schema.json`](./protocol.schema.json) (JSON Schema 2020-12) |
| Conformance fixtures | [`protocol-fixtures/`](./protocol-fixtures/README.md) (locator matching, §3.3, and wire normalisation, §2.2) |
| Consumers | `@prismtest/core`, `web`, `android`, `android-agent`, `ios`, `ios-runner`, `heal`, `visual`, `perf` |

The key words MUST, SHOULD and MAY are used as in RFC 2119. "Host" means the Node.js driver; "agent" means the on-device Android APK or the iOS XCTest runner.

## 1. Goals and non-goals

**Goals**

1. One element model. Every UI driver (web, Android, iOS, hybrid WebViews) produces the same **normalised UI tree**, so locators, auto-wait, healing, visual masks and reports are written once in `core`.
2. One wire protocol between host drivers and on-device agents, versioned so host and agent can be upgraded independently within a major version.
3. **Language-neutral.** Plain JSON over HTTP and WebSocket, specified by this note and a JSON Schema. Nothing depends on TypeScript, so Python/Java bindings (v1.x) can drive an agent directly.
4. Meet the PRD target: native find + tap median < 300 ms on an emulator/simulator (budget in §9.4).
5. Failures that explain themselves (PRD principle 4): every error carries what was tried, what was found, and what to do next.

**Non-goals (v1)**

- Agents do not run retry loops or wait policies. They execute one command, apply one-shot checks, and answer. Policy lives in the host.
- The web driver does not use the agent transport (§4.5).
- No remote exposure of agents by default (§11).
- No binary framing (Protobuf, CBOR). Large payloads go through the artifact endpoint or gzip.
- Multiple displays (Android external/virtual displays): v1 captures the default display only.
- Desktop and TV platforms (PRD non-goals).

## 2. Normalised UI tree

### 2.1 Snapshot

A `tree.get` call returns one **snapshot**: a capture of the UI at one moment.

| Field | Type | Req | Meaning |
| --- | --- | --- | --- |
| `snapshotId` | string | yes | `<instanceId>.s-<n>` (§5.3). Node IDs are only meaningful together with it. The web driver uses the same format with its own random instance ID. |
| `capturedAt` | string | yes | ISO 8601 UTC with milliseconds. |
| `platform` | string | yes | Known values `android`, `ios`, `web`. |
| `screen` | Screen | yes | See below. |
| `idle` | Idle | no | Idle signal at capture time (§9.1). |
| `root` | Node | yes | Synthetic `screen` node on native (§2.7); `document` on web. |
| `nodeCount` | integer | yes | Nodes in `root` after filters. |
| `truncated` | boolean | yes | `true` if `maxDepth` or `maxNodes` cut the tree. |
| `captureAttempts` | integer | no | Since 1.1. How many traversals the capture took: `1`, or `2` when the UI changed during the first one and the agent took the snapshot again (§9.1 guarantee 1). For diagnostics and the snapshot retry rate only; hosts MUST NOT change behaviour on it. Agents that do not retry omit it. |

**Screen:** `width`, `height` in DIP; `scale` (device pixels per DIP); `rotation` (`0`, `90`, `180`, `270`: degrees the UI content is rotated clockwise from the device's natural orientation); `orientation` (`portrait` or `landscape`, derived from width vs height, for readability only); optional `insets { top, right, bottom, left }` in DIP (status bar, cut-out, navigation bar, home indicator).

Rotation in degrees avoids the iOS naming trap where `UIDeviceOrientation.landscapeLeft` equals `UIInterfaceOrientation.landscapeRight`. Agents report the **interface** rotation (where the UI is drawn), not the physical device rotation.

### 2.2 Node fields

| Field | Type | Req | Meaning |
| --- | --- | --- | --- |
| `id` | string | yes | Unique within the snapshot. Not stable across snapshots unless the agent advertises `tree.persistentIds`. |
| `role` | string | yes | From the role vocabulary of the negotiated version (§2.3). |
| `name` | string \| null | yes | Accessible name (what a screen reader announces as the label). As the platform reports it, not normalised (see below). |
| `text` | string \| null | yes | Text the node renders (rules per platform in §2.5). Normalised as in §3.4; the only field that is (see below). |
| `value` | string \| null | yes | Current value: editable text, slider position, picker value. Always `null` when `password` is true. |
| `hint` | string \| null | no | Placeholder, hint or tooltip. |
| `testId` | string \| null | yes | `resource-id` (Android), `accessibilityIdentifier` (iOS), configured attribute (web, default `data-testid`). Empty strings are sent as `null`. |
| `nativeType` | string | yes | Android class name, `XCUIElementType…` name, or lower-case HTML tag. |
| `bounds` | Rect | yes | `{ x, y, width, height }` in DIP (§2.6). Fractions allowed. |
| `visible` | boolean | yes | Rendered with non-zero size. Exact meaning per platform in §2.6.1. |
| `onScreen` | boolean | yes | `visible` and intersects the screen (native) or the context's viewport (web). |
| `enabled` | boolean | yes | The node itself accepts input. Ancestors are not considered here; actionability checks are (§9.2). |
| `focused` | boolean | yes | Has input focus. Reliable only with capability `state.focused` (iOS: §2.5). |
| `selected` | boolean | yes | Selected (tab, list row, segmented item). |
| `checked` | `true` \| `false` \| `"mixed"` \| null | yes | `null` when the node is not checkable. |
| `expanded` | boolean \| null | no | `null` when not expandable. |
| `scrollable` | boolean | yes | Can scroll its content. |
| `password` | boolean | yes | Secure text entry. When true, `value` and `text` MUST be `null` and `raw` MUST NOT carry the value (§2.9, §11). |
| `webContent` | boolean | yes | Node is web content exposed through the native accessibility tree under a `webview` node (§2.8). |
| `level` | integer | no | Heading level. Web only in v1. |
| `context` | string | yes | `native` or a web context ID (§2.8). |
| `children` | Node[] | yes in snapshots | Back to front in z-order, then reading order. Empty for leaves. Omitted in `element.find` matches, which carry `childCount` instead. |
| `childCount` | integer | no | Number of children. Present when `children` is omitted. |
| `raw` | object | no | Platform attributes (§2.9). Omitted when `include.raw` is false. |

Booleans are always present (no "absent means false"), so any language can deserialise without defaults.

**Which strings are normalised on the wire** (clarified in 1.1, `android-agent.md` §3 F2). Producers MUST normalise `text` as in §3.4, and send `null` when the result is empty. `name`, `value` and `hint` are sent as the platform reports them: producers do not normalise them, and consumers MUST NOT assume they are normalised. Matching normalises both sides of every comparison (§3.4), so a `name` of `"  Pay   now "` matches `by.label('Pay now')`; the fixture [`wire-normalisation.json`](./protocol-fixtures/wire-normalisation.json) checks this. Producers SHOULD send an empty or whitespace-only `name` or `hint` as `null`. `value` keeps an empty string for an empty editable field (`""`), so an empty text field can be told apart from a node without a value (`null`). Reports and error messages show these strings as sent, which keeps them faithful to what the app exposes.

### 2.3 Role vocabulary (v1.0)

Roles use ARIA spelling where an ARIA role exists.

| Group | Roles |
| --- | --- |
| Structure | `screen` (native root only), `application`, `window`, `document`, `webview`, `dialog`, `alert`, `keyboard`, `generic`, `group`, `toolbar` |
| Collections | `list`, `listitem`, `grid`, `row`, `cell`, `tablist`, `tab`, `menu`, `menuitem`, `listbox`, `option` |
| Controls | `button`, `link`, `textbox`, `searchbox`, `checkbox`, `radio`, `switch`, `slider`, `spinbutton`, `combobox`, `progressbar` |
| Content | `text`, `heading`, `image` |

**Rules for evolving roles.** On the wire `role` is an open string. Adding a role is a minor version change, but it re-labels nodes that used to be `generic` (or another role), which changes what `by.role` matches. So:

1. Producers MUST emit only roles that exist in the **negotiated** version. A 1.3 agent talking to a 1.0 host maps 1.3-only roles back to their 1.0 fallback (`generic` unless the role's definition says otherwise).
2. Consumers MUST treat an unknown role as `generic`.
3. The schema keeps roles open (`string`) and lists the known ones in `KnownRole`; conformance tests check producers against `KnownRole` for the negotiated version.

**Mapping precedence** (all platforms): explicit semantics first (ARIA role, collection info, heading flag, window type), then the class/type tables below, then context rules (a direct child of `list` whose role would be `generic` becomes `listitem`; a `button` inside `tablist` becomes `tab`), else `generic`.

### 2.4 Role mapping per platform

**Android** (`AccessibilityNodeInfo`). Collection info is used before class names because Jetpack Compose lazy lists are not `RecyclerView`s and many Compose roles arrive as plain `android.view.View`.

| Signal | Role |
| --- | --- |
| `isHeading()` (API 28+) | `heading` |
| `getCollectionInfo()` non-null: `columnCount > 1` and `rowCount > 1` → `grid`; otherwise | `list` |
| `getCollectionItemInfo()` non-null, parent is `grid` / `list` | `cell` / `listitem` |
| `android.widget.Button`, `ImageButton`, Material `MaterialButton`, `FloatingActionButton` | `button` |
| `android.widget.ToggleButton` | `button` (with `checked`) |
| `android.widget.TextView`, `AppCompatTextView`, `MaterialTextView` | `text` |
| `android.widget.EditText`, `AppCompatEditText`, `TextInputEditText` | `textbox` |
| `android.widget.AutoCompleteTextView`, `android.widget.Spinner` (also Compose `Role.DropdownList`) | `combobox` |
| `SearchView$SearchAutoComplete` | `searchbox` |
| `android.widget.CheckBox`, `CheckedTextView` (when checkable) | `checkbox` |
| `android.widget.RadioButton` / `RadioGroup` | `radio` / `group` |
| `android.widget.Switch`, `SwitchCompat`, `SwitchMaterial` | `switch` |
| `android.view.View` that is checkable but has no more specific class (Compose `Role.Switch`) | `switch` (best effort, see below) |
| `android.widget.SeekBar`, `RatingBar` | `slider` |
| `android.widget.ProgressBar` | `progressbar` |
| `android.widget.NumberPicker` | `spinbutton` |
| `android.widget.ImageView` | `image` |
| `TabLayout`, `TabWidget` / `TabLayout$TabView` | `tablist` / `tab` |
| `android.widget.Toolbar`, `androidx.appcompat.widget.Toolbar` | `toolbar` |
| `android.webkit.WebView` | `webview` |
| `ScrollView`, `HorizontalScrollView`, `NestedScrollView`, `ViewPager`, layouts, `View`, `ViewGroup` | `generic` |

Agents MUST NOT derive roles from `roleDescription`, because it is localised (Compose `Role.Switch` and `Role.Tab` only expose a translated string). It is kept in `raw.roleDescription` for debugging. Known gap: Compose tabs map to `generic` or `button`, not `tab`.

**iOS** (`XCUIElement.elementType`). XCTest exposes no accessibility traits publicly, so iOS never emits `heading` and never sets `level` in v1.

| `XCUIElementType…` | Role |
| --- | --- |
| `Application` / `Window` | `application` / `window` |
| `Button` | `button` (`tab` inside `TabBar`/`SegmentedControl`) |
| `Link` | `link` |
| `StaticText` | `text` |
| `TextField`, `TextView`, `SecureTextField` | `textbox` (`SecureTextField` sets `password`) |
| `SearchField` | `searchbox` |
| `Switch`, `Toggle` | `switch` |
| `CheckBox` / `RadioButton` | `checkbox` / `radio` |
| `Slider` | `slider` |
| `Stepper`, `PickerWheel` | `spinbutton` |
| `Picker`, `DatePicker` | `group` |
| `ProgressIndicator`, `ActivityIndicator` | `progressbar` |
| `Image`, `Icon` | `image` |
| `Table`, `CollectionView`, `Outline` / `Cell` | `list` / `listitem` |
| `TabBar`, `SegmentedControl` | `tablist` |
| `NavigationBar`, `Toolbar` | `toolbar` |
| `Alert` | `alert` |
| `Sheet`, `Dialog`, `Popover` | `dialog` |
| `Menu` / `MenuItem` | `menu` / `menuitem` |
| `Keyboard` (`Key` → `button`) | `keyboard` |
| `WebView` | `webview` |
| `ScrollView`, `Other`, `Group`, `StatusBar`, anything else | `generic` |

**Web** (computed AX roles: Chromium `Accessibility.getFullAXTree` per frame, BiDi/WebKit equivalents per §4.5).

| Computed AX role | Role |
| --- | --- |
| `RootWebArea` | `document` |
| `button`, `link`, `textbox`, `searchbox`, `checkbox`, `radio`, `switch`, `slider`, `spinbutton`, `combobox`, `listbox`, `option`, `progressbar`, `list`, `listitem`, `row`, `tab`, `tablist`, `toolbar`, `menu`, `heading`, `dialog`, `alert`, `group` | same name |
| `menuitem`, `menuitemcheckbox`, `menuitemradio` | `menuitem` (`checked` set for the last two) |
| `grid`, `table`, `treegrid` / `cell`, `gridcell`, `columnheader`, `rowheader` | `grid` / `cell` |
| `alertdialog` | `dialog` |
| `img`, `image` | `image` |
| `figure` | `group` (keeps its children; `image` would hide them) |
| `StaticText` | `text` |
| `iframe` element | `generic`; its children carry the frame's context ID |
| `generic`, `none`, `presentation`, anything else | `generic` |

### 2.5 Field sources per platform

| Field | Android (`AccessibilityNodeInfo`) | iOS (`XCUIElement` snapshot) | Web (DOM + AX) |
| --- | --- | --- | --- |
| `name` | `contentDescription`, else `labeledBy` text, else `text` (non-editable); editables: `hintText`, then `labeledBy`, then `contentDescription` | `label` | AX name (accname algorithm) |
| `text` | `text` of non-editable nodes | `label` for `StaticText`, `Button`, `Link`, `MenuItem`; else `null` | Decision D2 (§13): direct text-node children, or full `innerText` for name-from-content roles |
| `value` | `text` of editables; `RangeInfo.current` for range nodes | `value` (stringified); switches use `checked` instead | AX value / `input.value` |
| `hint` | `hintText`, `tooltipText` | `placeholderValue` | `placeholder`, `title` |
| `testId` | `viewIdResourceName` (full, e.g. `com.shop:id/sign_in`) | `identifier` | configured attribute, default `data-testid` |
| `nativeType` | `className` | `XCUIElementType` name | tag name |
| `enabled` | `isEnabled` | `isEnabled` | not `disabled` / `aria-disabled` |
| `focused` | `isFocused` | `hasKeyboardFocus`, which is **private** (KVC on the snapshot). Without it: `false`, and `state.focused` is not advertised | `document.activeElement` (through shadow roots) |
| `selected` | `isSelected` | `isSelected` | AX `selected` |
| `checked` | `isCheckable ? isChecked : null` | switch `value` `"1"`/`"0"`, else `null` | AX `checked` (`mixed` supported) |
| `scrollable` | `isScrollable` | type is `ScrollView`/`Table`/`CollectionView`/`TextView` | computed overflow + scroll size |
| `password` | `isPassword` | type `SecureTextField` | `input[type=password]` |

### 2.6 Coordinates and scale

- All `bounds` and all coordinates in commands are **device-independent pixels (DIP)**: Android `px / displayMetrics.density`; iOS points; web CSS pixels.
- `screen.scale` converts DIP to device pixels (Android `density`, iOS `UIScreen.scale`, web `devicePixelRatio`). Screenshots are in device pixels (§10.2).
- Origin is the top-left of the screen as the UI is currently drawn (after `rotation`). Agents convert to their native injection space. iOS landscape frames have known quirks in XCTest; P0-10 MUST verify them on a rotated simulator.
- Web nodes in a standalone browser are relative to the top-level viewport. When the host merges WebView nodes into a native tree (§2.8), it converts them to screen DIP using the WebView node's `bounds` and the page zoom.

#### 2.6.1 `visible` and `onScreen` per platform

| Platform | `visible` | `onScreen` | Not detectable |
| --- | --- | --- | --- |
| Android | `isVisibleToUser()`. This is already clipped to the screen and window, so in practice `visible` implies `onScreen` | `visible` and bounds intersect the screen | Alpha 0 views are reported visible; views with no accessibility node do not exist |
| iOS | `frame` has non-zero width and height. Hidden views are not in the accessibility tree at all | `visible` and `frame` intersects the screen | XCTest exposes neither `isHidden` nor alpha; alpha-0 views may appear visible |
| Web | Non-empty box, not `display:none`, not `visibility:hidden`. `opacity:0` counts as visible, to match native | `visible` and the box intersects the context's viewport | — |

Off-screen rows of recycled lists (`RecyclerView`, Compose lazy lists, `UITableView`) **do not exist in any tree** until scrolled in. The scroll-search rule in §9.3 covers this.

### 2.7 Native root, windows and system UI

The native root is a synthetic node `{ role: "screen", nativeType: "prism.Screen" }` whose bounds are the screen. Its children are windows, back to front:

| Platform | Children of `screen` |
| --- | --- |
| Android | One synthetic node (`nativeType: "prism.Window"`, `name` = `AccessibilityWindowInfo.getTitle()`) per window from `UiAutomation.getWindows()` on the default display, sorted by layer: application windows → `window` (or `dialog`, best effort, when smaller than the screen and above another app window), `TYPE_INPUT_METHOD` → `keyboard`, system windows (status bar, notification shade, permission controller) → `window` with `raw.windowType: "system"`. Each window node's single child is the window's root view node (`getRoot()`), mapped normally. `getWindows()` only works if the agent sets `AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS` on its `UiAutomation` service info, so agents MUST set it. |
| iOS | The app under test (`application`). When a springboard alert is present (permission prompts, IOS-4), the agent grafts springboard's alert subtree as a later sibling (`role: "alert"`, `raw.source: "springboard"`), so z-order, `element.hitTest` and the unobscured check (§9.2) see it. The keyboard is inside the app's tree (`XCUIElementTypeKeyboard`). |

`raw.displayId` is set on Android windows. Other displays (`getWindowsOnAllDisplays`, API 30) are out of scope for v1.

### 2.8 Contexts, WebViews and hybrid apps

| Context ID | Meaning | Who assigns |
| --- | --- | --- |
| `native` | Native UI of the app and device | Fixed |
| `web:<target>` | One web page: browser tab, or a WebView in an app (`<target>` is a CDP target ID or WebKit page ID) | Host |
| `web:<target>/<frameId>` | An iframe inside that page (including out-of-process iframes) | Host |

Agents only ever emit `native`. The host reaches web content through a web backend (§4.5): CDP over ADB-forwarded sockets for Android WebViews, or the WebKit Inspector Protocol for iOS WKWebViews.

**From a `webview` node to a web context.** The agent lists the `webview` nodes of the current screen with `context.list` (§7.1), one **WebView descriptor** each:

| Field | Type | Req | Meaning |
| --- | --- | --- | --- |
| `nodeId` | string | yes | The `webview` node in the snapshot `snapshotId` |
| `snapshotId` | string | yes | The snapshot `context.list` took (the same for every descriptor of one answer). The host uses `{ snapshotId, nodeId }` as the `checks.within` ref of hybrid actions (§4.5, §7.1) |
| `bounds` | Rect | yes | The node's bounds in DIP (§2.6) |
| `appId` | string | yes | Package (Android, `AccessibilityNodeInfo.getPackageName()`) or bundle ID (iOS) of the app that owns the WebView's window |
| `pid` | integer | no | Process that hosts the WebView, when the agent knows it. The Android agent cannot read other apps' processes, so it omits `pid` and the host finds it (§4.5.1) |
| `onScreen` | boolean | no | Since 1.1. The node's `onScreen` (§2.6.1). The host uses it to pair a WebView with its page when two WebViews have the same bounds, for example pages of a pager |

The host pairs each descriptor with one page of its web backend and assigns that page the context ID `web:<target>`: Android in §4.5.1, iOS in phase 2 (risk R3). A WebView that has no page the host can attach to (debugging is off, §4.5) is still listed by `context.list`, so the host can say why it cannot reach it and fall back to its `webContent` nodes (rule 3 below).

**Web content inside native trees.** Android and iOS already expose WebView content as native accessibility nodes under the `webview` node. Policy:

1. Agents emit these nodes (they are the only way in when the WebView is not inspectable) with `webContent: true` and `context: "native"`.
2. Native-context locator resolution **skips** `webContent` nodes unless the locator sets `includeWebContent: true`. This avoids ambiguous matches against the real web context and stops the host from acting on web content through the native layer by accident.
3. When the host cannot attach to a WebView (not inspectable, see §4.5), it uses `includeWebContent: true` as a fallback and reports this as a warning (principle 5).
4. `tree.get` takes `webContent: "prune" | "include"`, **default `prune`**, and `element.find` never traverses into `webContent` subtrees unless `includeWebContent` is set. The host asks for `include` only for failure dumps, traces, the inspector, and the rule-3 fallback.
5. In a merged tree (Decision D3, §13), the host **replaces** the native `webContent` nodes under each `webview` node with the web context's nodes.

Pruning saves serialisation but not all the cost. Chromium builds its renderer accessibility tree whenever an accessibility client is active, and the agent's `UiAutomation` connection counts as one, so WebView-heavy pages may run slower under test. P0-09 MUST measure this.

### 2.9 `raw` conventions

Keys are camelCase. Consumers MUST NOT require any `raw` key; `raw` is for debugging, healing and native predicates. For `password` nodes, agents MUST omit the keys that can carry the value: `raw.text` (Android) and `raw.value` (iOS returns bullets there, which leak the length). `raw.label` stays, because on iOS it is the field's label ("Password"), not its content.

| Platform | Keys (when available) |
| --- | --- |
| Android | `className`, `resourceId`, `package`, `clickable`, `longClickable`, `focusable`, `checkable`, `editable`, `windowId`, `windowType`, `displayId`, `layer` (window nodes: `AccessibilityWindowInfo.getLayer()`, higher is in front), `drawingOrder`, `actions` (string array), `boundsPx` `[l,t,r,b]`, `roleDescription`, `collectionInfo`, `collectionItemInfo`, `webContentPruned` (`true` on a `webview` node whose children `webContent: "prune"` removed, §2.8; absent otherwise, so a `webview` without it and without children really has no content) |
| iOS | `elementType` (integer), `identifier`, `label`, `value`, `placeholderValue`, `frame` (points), `source` (`app`/`springboard`) |
| Web | `tag`, `domId`, `classList`, `name`, `type`, `href`, `backendNodeId`, `frameId`, `axRole`, `shadowHost` (boolean) |

## 3. Locator resolution

### 3.1 Locator wire format

`by.*` calls compile to a JSON **locator AST**, shared by host and agents.

| `kind` | Fields | Matches |
| --- | --- | --- |
| `role` | `role`, optional `name` (TextMatch) | `role` equal, and `name` matches if given |
| `text` | TextMatch fields | Nodes whose `text` matches; if none in the leaf's pool match, nodes whose `name` matches (§3.3.2). Innermost rule applies (§3.3.1) |
| `label` | TextMatch fields | `name` matches (`by.label`). Innermost rule applies (§3.3.1) |
| `testId` | `value` | `testId` equal; on Android, in the `native` context only, also equal to the part after `:id/` (web `data-testid` values have no package prefix) |
| `css` | `selector` | Web contexts only, evaluated by the browser. Every driver that exposes a `web:*` context MUST resolve it there (§3.2) |
| `xpath` | `expr` | Web: by the browser on the DOM. Native: host-side on the XML projection (§3.5) |
| `native` | `engine` (`uiautomator`, `nspredicate`, `classchain`), `query` | Agent-side only |
| `and` / `or` | `of: Locator[]` | Nodes matched by all / any |
| `within` | `scope: Locator`, `target: Locator` | `target` matches that are descendants of **any** `scope` match (union, no duplicates) |
| `platform` | `web?`, `android?`, `ios?`, `default?` | Per-platform override (CORE-3); resolved by the host, never sent to an agent |

Every locator MAY carry `filter: { visible?, enabled?, onScreen? }`, `nth` (0-based; negative counts from the end) and `includeWebContent` (§2.8).

**TextMatch** is either `{ "text": string, "exact"?: boolean }` or `{ "regex": { "source": string, "flags"?: "i" | "" } }`.

### 3.2 Where resolution runs

| Locator | Phase 0 | Phase 1+ | Notes |
| --- | --- | --- | --- |
| `role`, `text`, `testId`, `label`, `and`, `or`, `within` | Host, on a snapshot | Agent (`element.find`) when it advertises `find.agent`; host otherwise | One canonical implementation in `core` (P0-04, `findInSnapshot`); agents MUST give identical results, checked by the shared conformance fixtures in [`protocol-fixtures/`](./protocol-fixtures/README.md) |
| `text`/`label` with `regex` | Host | Agent only with `find.regex` and a pattern in the portable subset (§3.4); otherwise host | |
| `xpath` (native) | Host | Host | Avoids three XPath engines with different quirks |
| `xpath`, `css` (web) | Browser | Browser | **Every driver that exposes a `web:*` context MUST implement `find` for a `css` or `xpath` locator, with its `filter` and `nth`, in each such context**: web drivers for browser pages and their frames, and Android and iOS host drivers, through their web backend (§4.5), for the web contexts of hybrid apps (HYB-1), because the host cannot evaluate them on a snapshot and has no fallback (`driver-interface.md` §4). A locator that combines them with other kinds (`within(css, role)`) is sent to the driver whole; the driver MAY answer `unsupported`, and the call then fails with `unsupported`. Shadow DOM piercing is the web driver's job |
| `native` | — | Agent only | `uiautomator` = `UiSelector`/`By` syntax; `nspredicate`, `classchain` = XCTest query syntax |
| `platform` | Host | Host | Picks a branch, then resolves that branch as above |

**Agent fast paths.** `element.find` MAY narrow candidates with native queries before applying canonical matching, so a full serialised snapshot is not needed: Android `findAccessibilityNodeInfosByViewId` (testId), `findAccessibilityNodeInfosByText` (text/label); iOS `descendants(matching: .any).matching(identifier:)` (testId) and `NSPredicate` `label CONTAINS[c]` (text). A fast path is only a pre-filter. The agent MUST apply §3.3 to the candidates, and to their subtrees for the innermost rule. A `text` leaf may fall back to `name` only once the agent knows that no node in the leaf's pool (§3.3.2) has a matching `text`; a pre-filter that can miss `text` matches cannot establish that, so the agent checks the pool in full first.

Fast paths are **not** supersets of canonical matches:

- `findAccessibilityNodeInfosByText` and `CONTAINS[c]` skip the §3.4 normalisation (NBSP, zero-width characters, case folding).
- They ignore names that come from `labeledBy` or `hintText`.
- Compose may not implement find-by-text at all.
- `findAccessibilityNodeInfosByViewId` needs the full `package:id/name`, so the agent qualifies a short testId with the target app's package. Ids from libraries in other packages can still be missed.

So: **if a fast path yields no match after canonical filtering, the agent MUST run a full traversal before answering `element-not-found`.** On iOS, `XCUIElementQuery` resolution takes a snapshot of the app anyway, so the fast path saves serialisation and matching, not traversal (risk R2).

**Fallback.** If an agent answers `element.find` with `unsupported`, the host calls `tree.get` and matches locally.

**Override selection (CORE-3).** The host picks the branch by the context being searched: a `web:*` context uses `web`; `native` uses `android` or `ios` by device platform; if that key is absent, `default`; if neither exists, `unsupported` names the missing key. `nth`, `filter` and `includeWebContent` set on the `platform` node itself apply to the chosen branch's result: the host sends the branch wrapped in a one-operand `and` that carries them, so agents never see a `platform` node. The wrapper is transparent to the innermost rule: it carries the branch's `or` provenance (§3.3.1 rule 5), so the options change nothing but what they say. With automatic context switching in hybrid apps (HYB-2), the host searches `native` first, then each web context, unless the locator is web-only (`css`) or native-only (`native`).

### 3.3 Matching order

For one context, each locator is evaluated in this order:

1. **Candidates:** every node of the searched context in pre-order (document order). A search with no explicit context covers the snapshot root's kind: `native`, or every `web:*` context (the page and all its frames). `webContent` nodes are skipped where a leaf is evaluated, unless `includeWebContent` is in effect for that leaf: set on the leaf itself or on any locator that contains it (an `and`, an `or`, or a `within`, whose flag reaches the leaves of both its `scope` and its `target`). An operand's own flag is never lost under a combinator, and the flag of a `scope` applies to the scope only.
2. **Match** by `kind`. For `text`, the `name` fallback is decided here, before `filter`, over the leaf's pool (§3.3.2). So a `text` match that `filter` later drops still blocks the fallback.
3. **Filter:** drop matches failing `filter`.
4. **Innermost:** applied once, by the owner of the subtree (§3.3.1). So `by.text('Sign in')` returns the `StaticText` inside an iOS button, not both. Actions retarget it to the button (§9.2), so on both platforms checks run against the element that actually receives the tap.
5. **`nth`** picks one match from what is left.

**No match.** When nothing is left, or `nth` is out of range, the result is "no match":

- On the wire, `element.find` answers `element-not-found` (§6.3), and a `{ locator }` target fails the action the same way.
- The host's matching API (`findInSnapshot` and `findElements` in `@prismtest/core`) returns an empty result (`total: 0`, no matches) and does not throw. `findElements` maps a driver's `element-not-found` to the same empty result, so both resolution paths (§3.2) return one shape. Auto-wait (§9.3) turns "nothing yet" into `element-not-found`, with `details.nearest`, when its timeout expires.

`searched` in the `element.find` result counts the candidates of step 1. It includes `webContent` nodes only when some locator in the tree sets `includeWebContent`.

#### 3.3.1 The innermost rule and combinators

A locator **holds a text leaf** when it is `text` or `label`, an `and` or `or` with an operand that holds one, or a `within` whose `target` holds one. A `within` scope does not count: it only delimits a region.

1. A locator that holds a text leaf tells its operands (and a `within` target) to defer the innermost step. A `within` scope is evaluated as an independent locator: it is not told to defer, it is not restricted (§3.3.2), and it inherits only `includeWebContent`.
2. The **owner** applies the innermost step: a locator that holds a text leaf and either was not told to defer or has its own `nth`. So the owner is the outermost locator in a chain of `and`, `or` and `within`-target links without `nth`, and a locator with `nth` always owns its own subtree, because `nth` counts after the innermost step.
3. The owner drops each of its matches that has a descendant among **its own** matches. This happens after its `filter` and before its `nth`.
4. **Exception for `or`.** An `or` records, for each of its matches, whether it is **text-derived** (it came from an operand that holds a text leaf) or **other** (it came from an operand that holds none); a node matched by both kinds of operand is both. When the owner's result carries this provenance, a match that is other always survives, and a match that is only text-derived is dropped when it has a text-derived descendant among the owner's matches. An `and` with two or more operands carries no provenance and follows rule 3.
5. **Provenance passes through** (pending maintainer confirmation, §15): a one-operand `and` (the host's wrapper for options on a `platform` node, §3.2) and a `within` carry the provenance of their operand or `target`, and an `or` operand that carries provenance contributes it match by match instead of counting as text-holding as a whole. So wrapping a locator in a one-operand `and` or a `within` never changes which of its matches survive, and a nested `or` gives the same result as the flat one: `or(A, or(B, C))` equals `or(A, B, C)`.

On the iOS snapshot of §12.3 (button `n3` "Sign in" with its `StaticText` `n4`):

| Locator | Matches | Why |
| --- | --- | --- |
| `text 'Sign in'` | `n4` | The leaf owns itself; `n3` has the descendant `n4` among the matches |
| `and(role button, text 'Sign in')` | `n3` | The `and` owns the step; its own matches are only `n3` |
| `and(role button, or(text 'Sign in', text 'Anmelden'))` | `n3` | Nested combinators defer to the outer `and` |
| `and(role button, within(role application, text 'Sign in'))` | `n3` | A `within` target defers too |
| `or(text 'Sign in', testId 'signInButton')` | `n3`, `n4` | `n3` comes from the `testId` operand, which holds no text leaf (rule 4) |
| `or(text 'Sign in', label 'Sign in')` | `n4` | Both operands hold text leaves, so `n3` is dropped for its descendant `n4` |
| `and(role button, text('Sign in', { nth: 0 }))` | none | The `text` operand owns its subtree because of `nth`: its only match is `n4`, which is not a button |
| `and(or(text 'Sign in', testId 'signInButton'))` (one operand, as for `by.platform(…, { filter })`) | `n3`, `n4` | The one-operand `and` carries the `or`'s provenance (rule 5) |
| `within(role application, or(text 'Sign in', testId 'signInButton'))` | `n3`, `n4` | `within` carries its target's provenance (rule 5) |
| `or(label 'Sign in', or(text 'Sign in', testId 'signInButton'))` | `n3`, `n4` | Same as the flat `or(label, text, testId)`: `n3` is other through the nested `testId` (rule 5) |

#### 3.3.2 Where the `text` → `name` fallback is decided

A `text` leaf matches nodes whose `text` matches; only if **none of the nodes in its pool** match does it match nodes whose `name` matches. The pool is the set of nodes the leaf may match:

- At the top level: the candidates of step 1 (under `element.find { scope }`, the scope node's descendants; a `scope` delimits a region and is never restricted further).
- Under `within`: the descendants of any `scope` match. So `within(role dialog, text 'OK')` does not fail because some other node outside the dialog has the text "OK".
- Under `and`: operands that hold a text leaf and have no `nth` are evaluated last, and every leaf inside them considers only the nodes in the **intersection of the other operands' matches**. So `and(role button, text 'Save')` finds an Android `ImageButton` named "Save" even when a heading's text says "Unsaved changes". If every operand holds a text leaf (`and(text 'Pay', text 'now')`), there is nothing to restrict to, and each fallback is decided over the full pool the `and` sees. Text operands do not restrict each other.
- Under `or`: each operand uses the pool the `or` sees.
- A locator with its own `nth` ignores any restriction from an enclosing `and`, because `nth` counts its own matches.

The result never depends on operand order. The restriction only changes where the fallback is decided: the `and` intersects all operands' matches anyway.

### 3.4 Text normalisation, case folding and regex

Applied to both the node string and the locator string before comparing:

1. Unicode NFC.
2. Remove U+200B (zero-width space), U+2060 (word joiner) and U+FEFF (BOM).
3. Replace every Unicode `White_Space` character (including U+00A0 NBSP, U+2007, U+202F) with U+0020, collapse runs to one space, and trim.

Default comparison (`exact` absent or false): case-insensitive substring using **locale-independent Unicode simple case folding** (`CaseFolding.txt` status C and S; no Turkish special cases). `exact: true`: whole string, case-sensitive. Android implements folding with `android.icu.lang.UCharacter.foldCase(codePoint, true)`; Swift with a table generated from `CaseFolding.txt`. Conformance fixtures include these cases.

**Portable regex subset** (agents with `find.regex`): literals and escapes; `.`; classes `[...]`, `[^...]`; `\d \w \s \b` (ASCII meaning); anchors `^ $`; groups `( )`, `(?: )`; alternation `|`; quantifiers `* + ? {m,n}` and their lazy forms. Flag `i` only, which guarantees ASCII case-insensitivity. Not allowed: backreferences, lookaround, named groups, Unicode property escapes. The host checks the pattern against this subset before sending and resolves anything else itself.

### 3.5 XPath projection for native trees

Host-side XPath 1.0 runs on an XML view of the normalised tree: element name = `nativeType` (so `//android.widget.Button` and `//XCUIElementTypeButton` work as people expect); attributes = all scalar node fields plus scalar `raw` values (`@text`, `@testId`, `@resource-id` alias, `@name`, `@label` alias, `@enabled`, `@x`, `@y`, `@width`, `@height`). `webContent` nodes are included only with `includeWebContent`.

## 4. Transport

### 4.1 Endpoints

All agents expose the same HTTP/1.1 server. Bodies are UTF-8 JSON (`Content-Type: application/json`).

| Method + path | Purpose | Blocked by a running command? |
| --- | --- | --- |
| `GET /version` | **Unversioned**: `{ "protocol": { "min", "max" }, "agent": { "name", "version", "instanceId" } }`, so any host (including a future v2 host) can identify any agent | Never |
| `GET /v1/health` | `{ "ok": true, "instanceId", "uptimeMs", "session": string \| null, "running": { "id", "cmd", "forMs" } \| null }` | Never |
| `POST /v1/command` | Every command, including `hello` (§6) | — |
| `GET /v1/events` | WebSocket upgrade for events (§8) | Never |
| `GET /v1/artifacts/{artifactId}` | Binary download (screenshots on request, large trees, logs). `DELETE` frees it | Never |

All endpoints require the token (§11).

**Sizes and compression.** Request bodies are at most 1 MiB (`413` otherwise). Hosts MUST send `Accept-Encoding: gzip` and agents SHOULD honour it (a 2,000-node Android tree is roughly 0.5–1 MB of JSON before compression). `tree.get` with `delivery: "artifact"` returns `{ artifactId, bytes }` instead of an inline snapshot; hosts SHOULD use it for inspector and failure dumps.

### 4.2 Threading and concurrency

- The HTTP server runs on its own threads (Android: a non-main thread pool; iOS: a background GCD queue). `/version`, `/v1/health`, `/v1/events`, artifacts and `session.stop` are answered on server threads and never wait for the executor.
- Commands run one at a time per session on a single **executor**: a dedicated worker thread on Android, the main thread on iOS (XCTest requires it).
- XCTest calls cannot be pre-empted. If a command hits `timeoutMs`, the server thread answers `timeout`, but the executor stays occupied until the XCTest call returns. Until then, new commands get `busy` with `details: { runningId, runningCmd, runningForMs }`. The host waits for `/v1/health` to show `running: null` before retrying.
- **Sessions:** one active session per agent. `session.start` while a session is active fails with `session-active` (`details.session`), unless `params.replace: true`, which stops the old session first. `session.stop` marks the running command `cancelled` (its result is discarded) and returns once the executor is free or after its own `timeoutMs`, whichever comes first.

### 4.3 Android

1. The host installs **one APK**, the agent `io.prismtest.agent` (once per agent version, `adb install -r -t`). There is no separate test APK. The host then starts: `am instrument -w -e prismPort <devicePort> -e prismToken <token> io.prismtest.agent/io.prismtest.agent.PrismInstrumentation`. `-e prismIdleTimeoutMs <ms>` is optional (§11 rule 6). The component is a plain `android.app.Instrumentation` subclass declared in the agent APK's own manifest with `android:targetPackage="io.prismtest.agent"` (the agent targets itself, never the app under test, so starting or stopping the agent never restarts that app). It is not a JUnit runner, and the agent ships no test framework. `-w` is required: the instrumentation keeps running until the agent stops (idle timeout, §11 rule 6) or is force-stopped, and the `am` process exits with it.
2. The agent binds **127.0.0.1:`<devicePort>`** on the device (default 7100) and prints `PRISM_AGENT_READY port=<n> instance=<id> protocol=<version>` to the instrumentation output, where `<version>` is the highest protocol version it implements as `MAJOR.MINOR.PATCH` (`protocol=1.0.0` for a 1.0 agent). The host does not negotiate from this line; `hello` does (§5.1).
3. The host runs `adb forward tcp:0 tcp:<devicePort>` (adb picks a free host port) and talks to `http://127.0.0.1:<hostPort>`. The same works for USB and Wi-Fi ADB (AND-4).
4. The host removes the forward when the session ends. If the instrumentation process exits, the host reports `agent-crashed`.
5. To stop the agent, the host runs `am force-stop io.prismtest.agent`. An agent that cannot start (for example a missing or short `prismToken`) prints `PRISM_AGENT_FAILED <reason>` instead of the ready line and ends the instrumentation with result code `Activity.RESULT_CANCELED` (0; a normal stop ends with `RESULT_OK`, -1). `<reason>` never contains the token. The line appears only before the ready line, never after it: once the agent is ready, every ending (idle timeout, error) is a normal stop with `RESULT_OK`. The host treats the failure line like an exit before the ready line and fails at once, without waiting for the ready timeout.

### 4.4 iOS

- **Simulator:** the host launches the runner with `xcodebuild test-without-building`. `xcodebuild` forwards only `TEST_RUNNER_`-prefixed environment variables to the runner (with the prefix stripped), so the host sets `TEST_RUNNER_PRISM_PORT` and `TEST_RUNNER_PRISM_TOKEN`, or writes them into a temporary `.xctestrun` file (mode 0600, deleted after launch). Simulators share the Mac's network stack, so the runner binds `127.0.0.1:<port>` and the host connects directly. Each simulator gets its own port (EMU-4).
- **Real device (IOS-3, P1):** the host tunnels through usbmux (the usbmuxd socket on macOS), the way `iproxy` does. Whether usbmux reaches a loopback-only listener is verified in P0-10 (§14).

### 4.5 Web backends (no agent transport)

The web driver talks to browsers directly and **does not use this transport, envelope or handshake**. It MUST still produce the same snapshot and node types (§2), accept the same locator AST (§3), raise the same error codes (§6.3), and emit the same events where they apply.

| Backend | Used for | Tree source | Notes |
| --- | --- | --- | --- |
| CDP | Chromium (WEB-1), Android WebViews (HYB-1) | `Accessibility.getFullAXTree` per frame, joined to DOM | `getFullAXTree` does not cross out-of-process iframes: the driver uses `Target.setAutoAttach { flatten: true }`, fetches one tree per frame target and stitches them, giving each frame its own context ID |
| WebDriver BiDi | Firefox (WEB-2) | DOM + injected accessibility script | Owned by `web-driver-engineer` |
| **WebKit Inspector Protocol (WIP)** | iOS WKWebViews (HYB-1), Safari on the iOS simulator (WEB-6) | DOM domain + injected script that computes roles and names | WIP is **not CDP** and has no full AX tree (only `DOM.getAccessibilityPropertiesForNode`, one node per call). This is a third backend, in scope for phase 2 (risk R3, §13). On the simulator it is reached through the `webinspectord` socket. Real devices (IOS-3) need the lockdown `com.apple.webinspector` service over usbmux, which is separate work outside R3's simulator scope |

**Requirements on the app under test (hybrid):**

- Android: the app calls `WebView.setWebContentsDebuggingEnabled(true)` (a debuggable manifest alone does not enable it).
- iOS: apps built with the iOS 16.4+ SDK must set `WKWebView.isInspectable = true`. Apps built with older SDKs are inspectable only in development-signed builds.
- If neither holds, the WebView's native accessibility children (§2.8) are the only access, with reduced fidelity and no `css`/`xpath`.

**Actions in web contexts of hybrid apps are injected natively by the agent** (Decision D7). The web backend resolves the element and checks it inside the page. It scrolls the element into view in the page only if it is not already fully inside the viewport, with `element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })` (the explicit `behavior: 'instant'` overrides page CSS `scroll-behavior: smooth`; the settle step absorbs any remaining layout movement). It then **waits for the page to settle before reading anything**: it reads the element's rect once per animation frame (`requestAnimationFrame`) until two consecutive frames give the same rect. If no animation frame fires within 50 ms (hidden or throttled WebViews may not run rAF), it samples with a 16 ms timer instead. This in-page settle has **its own budget**, 100 ms by default (host configuration), separate from the agent's `settle.maxWaitMs` on the native action, so the two waits do not add up to twice the action's settle time. If the rect never repeats within the budget, the attempt fails as `not-interactable` with reason `unstable` and auto-wait retries (§9.3). Only then does it take the settled rect, check `enabled` and hit-test in the page (`elementFromPoint` through shadow roots) at the action point. Reading earlier would measure a rect that the scroll, a CSS transition or a layout shift is still moving, and the touch would land beside the element. The host then converts the action point to screen DIP using the `webview` node's bounds and the page zoom; the bounds and the `within` reference come from the latest `context.list`, refreshed as described under **Checks** in §7.1. The agent injects a real touch with `action.<verb> { target: { point }, checks: { within: <webview NodeRef>, unobscured: true } }`. With a point target, the agent checks that the point lies inside the `within` node and that no native window, system alert, keyboard or other native view covers it (§9.2). Text goes in through `action.type` without a target, after the tap has focused the field. Why: WIP has no usable input domain, so CDP-only injection would split the platforms; native touches are also what users produce, and they keep native alert and keyboard checks in the path. A standalone browser (no app) keeps using its backend's input APIs, and waits for input readiness of the frame at the action point before pressing (§7.1, **Settle for point targets and frames**).

#### 4.5.1 Attaching to Android WebViews (HYB-1)

How the Android host driver turns the descriptors of `context.list` (§2.8) into CDP sessions. Everything below runs on the host with adb, as the `shell` user; the agent only lists the `webview` nodes.

1. **List the WebViews.** `context.list` gives the descriptors and a `snapshotId`. The host keeps those whose `appId` is the app under test.
2. **Find the DevTools sockets.** A process with WebView debugging enabled (§4.5) listens on the abstract Unix socket `webview_devtools_remote_<pid>`, where `<pid>` is the process that hosts the WebViews; the renderer runs in a separate sandboxed process, but the socket belongs to the app's process. The host reads them from `adb shell cat /proc/net/unix` (lines whose path is `@webview_devtools_remote_<pid>`). A process without a WebView instance yet has no socket. Other sockets (`chrome_devtools_remote`, `<package>_devtools_remote`) belong to browsers and are ignored.
3. **Join by pid.** For each socket's `<pid>`, the host reads the process name (`adb shell cat /proc/<pid>/cmdline`, up to the first NUL). The socket belongs to the app when the name is `appId` or starts with `appId:` (a secondary process such as `com.example.shop:web`). When a descriptor carries `pid`, the socket's pid must equal it. A socket that matches no descriptor's `appId` is ignored.
4. **Forward and list pages.** `adb forward tcp:0 localabstract:webview_devtools_remote_<pid>`, then `GET http://127.0.0.1:<hostPort>/json/list`. One socket serves every WebView of its process. Each WebView is a target of `type: "page"` whose `description` is a JSON string with `attached`, `empty`, `visible`, `screenX`, `screenY`, `width` and `height`. P1-38 MUST confirm on API 29 and 34 that the rectangle is in device pixels relative to the screen, and record the result here.
5. **Pair pages with descriptors.** A page is a candidate for a descriptor when it is `attached` and its rectangle, divided by `screen.scale`, equals the descriptor's `bounds` within 1 DIP on each edge. If several descriptors have the same bounds, the page's `visible` must equal the descriptor's `onScreen`. A pair is made only when the page has exactly one candidate descriptor and the descriptor exactly one candidate page; the host never guesses. Each paired page becomes context `web:<target id>` (its frames `web:<target id>/<frameId>`, §2.8).
6. **Unpaired pages and WebViews.** A page without a pair is still a web context, so `find` works in it, but it has no `webview` node for `checks.within`, so an action in it fails with `context-not-found` (retryable: pairing often succeeds once the layout settles) whose message names the page and the WebViews it could not be told apart from. A descriptor whose app has no DevTools socket is a WebView the host cannot attach to; the driver reports it with the fix from §4.5 (call `WebView.setWebContentsDebuggingEnabled(true)`).
7. **Refresh and detach.** The host repeats steps 1, 4 and 5 when `webview.created` or `webview.destroyed` arrives (§8), when the refresh rule of §7.1 applies, and before it reports `context-not-found`. It closes the CDP session and removes the forward when the page goes away or the session ends.

The pairing uses only geometry, so it works whatever the page shows. It fails when two WebViews of one app have the same bounds and the same visibility (stacked WebViews of equal size); step 6 then reports that instead of acting in the wrong one.

#### 4.5.2 Cookies in web contexts (API-8, HYB-2)

`cookies.get`, `cookies.set` and `cookies.clear` (§7.5) move auth sessions between API and UI tests (`app.signInWith`, `api-testing.md` §6) in any `web:*` context, including the web contexts of hybrid apps. **They are executed by the host's web backend, not by the agent.** An agent runs in its own process (§4.3, §4.4) and cannot reach the cookie store of the app under test: on Android that store is the app process's `CookieManager`, on iOS the app's `WKHTTPCookieStore`. The web backend reaches it through the page it is attached to.

- **Store.** A command acts on the cookie store of the context's page, not on the page alone: on Android the store of the WebView's process (every WebView of that process shares it, and later WebViews of that process see the cookies too); in a standalone browser the browser context that holds the page (the Chromium driver uses its default context). The frame part of a context ID does not narrow the store.
- **Before any WebView exists** there is no web context, so a cookie command in a hybrid app fails with `context-not-found` (retryable), and auto-wait waits for the WebView as for any web locator. A page that loaded before the cookies were set does not see them until it reloads or navigates; `app.signInWith` therefore navigates or reloads after setting them.
- **Backends.** Android WebViews: CDP on the page target, for example `Network.getCookies`, `Network.setCookies` and `Network.deleteCookies` (none needs `Network.enable`); P1-40 chooses the methods and records them in `driver-interface.md`. Chromium: CDP `Storage.*` (P0-25b). iOS WKWebViews: WebKit Inspector Protocol `Page.getCookies`, `Page.setCookie` and `Page.deleteCookie` (phase 2, roadmap B-09).
- **Rules.** The cookie shape, the filter and the all-or-nothing rule of `cookies.set` are those of the driver interface's cookie members (`driver-interface.md` §4, Cookies): `Cookie` is core's `SessionCookie` and the filter is core's `CookieFilter`, checked and matched by core, so every backend behaves the same. Values are masked (§11 rule 10).

Because the agent never sees these commands, they do not depend on the version selected in `hello`: a 1.1 host offers them with a 1.0 agent.

## 5. Versioning and identity

### 5.1 Version numbers and negotiation

- The **protocol version** is semantic, `MAJOR.MINOR.PATCH`, independent of npm package versions. The current version is `1.1.0`. What each minor version adds is listed in §5.5.
- **Major** is in the URL (`/v1/`). A host learns an unknown agent's range from `GET /version` before using a versioned path.
- **Minor** is negotiated in `hello`. Both sides declare `{ min, max }` as `MAJOR.MINOR`; the selected version is the highest that both support. If there is no overlap, the answer is `version-mismatch` with both ranges.
- **Patch** changes are clarifications only and are ignored in negotiation.
- **Capabilities** (string list in `hello`) gate optional features that some platforms cannot implement (`action.pinch`, `tree.diff`, `state.focused`). The normative list is in §5.4. A capability can be added in a minor version, never removed without a major.

| Change | Version bump |
| --- | --- |
| Remove or rename a command, field, role, error code or event | Major |
| Change a field's type, unit, coordinate space or meaning | Major |
| Make an optional parameter required, or change a default so behaviour changes | Major |
| Add a command, optional parameter, result field, error code, event or capability | Minor |
| Add a role (re-labels nodes; producers follow §2.3 rule 1) | Minor |
| Clarify wording, fix examples | Patch |

### 5.2 Compatibility rules

1. **Must-ignore:** receivers ignore unknown fields in requests, results, events and frames.
2. **Unknown values vs unknown names:** unknown parameter **names** are ignored (rule 1). An unknown **value** for a known parameter (for example `mode: "prepend"`), or a missing required parameter, gives `invalid-request` naming the parameter and the allowed values.
3. **Open enumerations:** every enumerated string on the wire (role, platform, orientation, format, source, engine, error code, event name) is an open string. Unknown command → `unknown-command`. Unknown role → `generic`. Unknown error code → use its `retryable` flag. Unknown event → ignore.
4. A sender only uses commands, parameters, roles and capabilities that exist in the **selected** version.
5. Each host release bundles agent binaries for its own protocol version. On `version-mismatch` the host reinstalls its bundled agent (automatically on Android; on the iOS simulator by reinstalling the runner) and retries `hello` once. Otherwise it fails with both versions and the fix in the message.
6. Every request, response and event carries `v` (the selected `MAJOR.MINOR`), so traces describe themselves.

### 5.3 Agent instance ID

At start-up each agent process generates an `instanceId`: 8 random characters, lower-case base32. It appears in `GET /version`, `/v1/health`, the `hello` result and the ready line. Every `snapshotId` and session ID is prefixed with it (`k7q2xm4p.s-3`, `k7q2xm4p.sess-1`). This lets the host:

- detect an agent restart (a new `instanceId` in `/v1/health`) and fail fast with `agent-crashed` instead of a confusing `stale-snapshot`;
- reject IDs from a previous agent process locally;
- know that a restart in event `seq` numbering comes with a new session ID.

### 5.4 Capabilities

This list is normative for 1.0 and 1.1 (1.1 adds no capability); the schema lists the same names in `KnownCapability`. Rules:

1. An agent (or the web driver) MUST advertise a capability only if it implements the whole feature, and only if the capability exists in the selected version.
2. A host MUST NOT use a gated feature that was not advertised. For capabilities that gate a command, a parameter or a locator kind (`find.agent`, `find.regex`, `scroll.until`, `action.pinch`, `locator.native.*`, `tree.diff`), the agent answers such a request with `unsupported` naming the feature. The other capabilities (`alerts.system`, `idle.signal`, `idle.noImplicit`, `state.focused`, `tree.persistentIds`) describe behaviour, not requests, so there is nothing to refuse; the host reads them as the "Without it" column says.
3. Capability names are open strings (§5.2 rule 3): receivers ignore names they do not know. `hello.want` is informational; agents MAY ignore it.

| Capability | Gates | Without it |
| --- | --- | --- |
| `find.agent` | `element.find` and `{ locator }` targets, resolved by the agent (§3.2) | The host resolves on a `tree.get` snapshot and sends `{ node }` or `{ point }` targets |
| `find.regex` | Regex `TextMatch` in the portable subset, resolved by the agent (§3.4) | The host resolves regex locators |
| `scroll.until` | `action.scroll { until }` (§7.3) | The host loops `action.scroll` and `element.find` |
| `action.pinch` | `action.pinch` | No pinch |
| `locator.native.uiautomator` | `native` locators with engine `uiautomator` (Android) | `native` locators with that engine give `unsupported` |
| `locator.native.nspredicate` | `native` locators with engine `nspredicate` (iOS) | As above |
| `locator.native.classchain` | `native` locators with engine `classchain` (iOS) | As above |
| `alerts.system` | System alerts (Android permission controller, iOS springboard) appear in the tree (§2.7), in the `alert.*` commands and in `alert.appeared` events (IOS-4) | Only in-app alerts are visible |
| `idle.signal` | `settle` and `idle.wait` report a real idle signal (§9.1) | The host does not trust `idle.settled` and always samples `checks.stableMs` |
| `idle.noImplicit` | The platform's implicit waits are switched off (§9.1) | Forced waits are reported in `timing.implicitWaitMs` and `agent.warning` |
| `state.focused` | `focused` is reliable (§2.5) | `focused` is always `false` |
| `tree.persistentIds` | Node IDs are stable across snapshots (§2.2) | IDs are meaningful only with their `snapshotId` |
| `tree.diff` | `tree.get { since }` returns diffs (§7.2). Requires `tree.persistentIds` | Full snapshots only |

### 5.5 Minor versions

| Version | Adds | A host that selected the previous version |
| --- | --- | --- |
| 1.0 | Everything not listed below | — |
| 1.1 (P1-02) | `captureAttempts` on snapshots (§2.1); the WebView descriptor's `onScreen` (§2.8); the `{ snapshotId, webviews }` result of `context.list` (§7.1); host-executed cookie commands `cookies.get`, `cookies.set`, `cookies.clear` in web contexts (§4.5.2, §7.5). Clarified, valid for 1.0 as well: which strings are normalised on the wire (§2.2), the Android `raw` keys `layer` and `webContentPruned` (§2.9), Android WebView attach (§4.5.1), Android staleness when a node's window has gone (§7.2), and that a clickable node is never retargeted (§9.2) | Ignores `captureAttempts` if a 1.0 agent sends it (§5.2 rule 1). No 1.0 agent implements `context.list` (the P0-09 and P0-10 agents answer `unsupported`), so the host finds no WebViews through it and says so; a 1.0 descriptor without `onScreen` is paired by bounds alone (§4.5.1 step 5). The cookie commands do not involve the agent, so they work with a 1.0 agent (§4.5.2) |

A 1.1 host sends `protocol: { min: "1.0", max: "1.1" }` in `hello`, so 1.0 agents (the P0-09 Android agent and the P0-10 iOS runner) keep working: they select `1.0`, and the host sends `v: "1.0"` from then on (§12.8).

## 6. Message envelope

### 6.1 Request

| Field | Type | Req | Meaning |
| --- | --- | --- | --- |
| `v` | string | yes | Selected `MAJOR.MINOR` (`hello` uses the host's max) |
| `id` | string | yes | Request ID chosen by the host, unique per connection; echoed in the response and in logs |
| `cmd` | string | yes | Command name (§7) |
| `session` | string | yes, except `hello`, `session.start`, `device.info` and the host-executed `cookies.*` (§7.5) | Session ID |
| `params` | object | yes | Command parameters (`{}` if none) |
| `timeoutMs` | integer | no | Budget for this command. The agent MUST answer before it expires (with `timeout` if needed). Defaults in §9.5 |

### 6.2 Response

| Field | Type | Req | Meaning |
| --- | --- | --- | --- |
| `v`, `id` | string | yes | Echoed |
| `ok` | boolean | yes | Discriminator |
| `result` | object | if `ok` | Command result |
| `error` | Error | if not `ok` | See below |
| `timing` | object | yes from agents | `{ startedAt, durationMs, implicitWaitMs? }` measured by the agent. `implicitWaitMs` is time spent in waits the platform forced (§9.1). Absent only on host-synthesised `agent-crashed` |

HTTP status is `200` for every protocol-level response, including errors. Non-200 means transport or auth trouble: `401` unauthorized, `403` rejected `Origin`/`Host`, `404` unknown major, `413` body too large, `500` agent bug with no JSON.

**Error object:** `code` (string, §6.3); `message` (one human sentence covering what was tried, what was found and what to do next); `retryable` (boolean); optional `details` (object, for example: `locator`, `found`, `searched`, `truncated`, `nearest` candidates with scores, `reason`, `param` (the request parameter the error is about, for example `checks.within`), `feature` (the unsupported feature, §5.4), `expected`/`actual` fingerprints or versions, `runningId`, native exception class and message).

### 6.3 Error codes

`Retryable` is the boolean the agent sends; the agent sets it **per command and situation**, as shown. "Host guidance" says how often and under what conditions the host retries.

| Code | Meaning | Retryable | Host guidance |
| --- | --- | --- | --- |
| `invalid-request` | Malformed envelope or params | false | Host bug; report |
| `unknown-command` | Command not in the selected version | false | Use a fallback or fail as `unsupported` |
| `unsupported` | Command, locator or option not available on this platform or agent | false | Use the host fallback if one exists (§3.2), else fail naming the feature |
| `unauthorized` | Missing or wrong token (HTTP 401, no details) | false | Restart the agent with a new token |
| `version-mismatch` | No common protocol version | false | Reinstall the bundled agent once (§5.2) |
| `session-not-found` | Unknown or ended session | false | Check `instanceId`; start a new session |
| `session-active` | `session.start` while another session is active | false | Stop it, or send `replace: true` |
| `busy` | The executor is still running another command (`details.runningId`, `runningCmd`, `runningForMs`) | true | Poll `/v1/health` until `running` is null (no fixed backoff), then retry; give up at the command's timeout |
| `cancelled` | Stopped by `session.stop` | false | Expected during teardown |
| `element-not-found` | Locator matched nothing; or `action.type` without a target found no focused element (`details.focused: null`, §7.4) | true | Auto-wait retries until the action timeout, then fails with `details.nearest` (for a locator) or says that nothing took focus (for `details.focused: null`). Consumers of `element-not-found` that look for a locator or candidates (auto-wait's `nearest` suggestions, HEAL-2 healing) MUST check `details.focused === null` first: that error has no locator to heal and no candidates to rank |
| `ambiguous` | An action's locator matched more than one node | false | Strictness error; fail listing the matches |
| `stale-node` | The node no longer exists, or its fingerprint changed (§7.2) | true | Re-resolve the locator, then retry |
| `stale-snapshot` | Snapshot evicted from the agent cache, or from another `instanceId` | true | Take a new snapshot / re-find |
| `not-interactable` | Found but failed an actionability check. `details.reason` (precedence in §9.2): `off-screen`, `not-visible`, `zero-size`, `disabled`, `keyboard-covering`, `system-alert`, `obscured`, `unstable`, `outside-within`, `not-editable`, `keyboard-unavailable`. `not-editable`: `action.type` resolved its target, or found a focused element, and that node is not a text field (§7.4) | true, except `outside-within`, `not-editable` and `keyboard-unavailable` (false) | Auto-wait retries; `off-screen` → `element.scrollIntoView` first (§9.3) |
| `context-not-found` | Web context missing or gone | true | WebViews appear late; retry until timeout |
| `navigation-failed` | A navigation could not load the page: a network failure (DNS, refused or reset connection, TLS, no network) or a load failure the browser reports (aborted, blocked). Raised by `navigate` in any `web:*` context (standalone browsers and hybrid web contexts); no agent command produces it in 1.0. `details.url` (the requested URL, masked by §11 rule 9, as is the message) and `details.errorText` (the browser's error string, for example `net::ERR_CONNECTION_REFUSED`). **Not failures, so `navigate` succeeds:** an HTTP error status (404, 500), because the page loaded; a response that leaves the page in place, that is a download (Content-Disposition attachment or a type the browser does not render) or a 204/205 status, which Chromium reports as `net::ERR_ABORTED` and which the driver tells apart from a real abort by the response it saw. A malformed URL or unsupported scheme is `invalid-request`; a load that exceeds the call's budget is `timeout` | false | Fail at once with the URL and the browser's error. Auto-wait waits for UI state, not for servers: waiting for a server to come up belongs in the runner's configuration (a readiness check before the tests start). The message suggests checking that the server is running and the base URL |
| `timeout` | The command exceeded `timeoutMs` | per command: `true` for commands that do not change state (`tree.get`, `element.find`, `element.hitTest`, `screen.screenshot`, `device.info`, `alert.get`, `keyboard.state`, `idle.wait`); `false` for everything else (`action.*`, `app.*`, `alert.accept`, …), because the effect may already have happened | Retry at most once, and only when `retryable` is true |
| `app-not-running` | Target app not in the foreground or not launched | false | Fail; suggest `app.launch` |
| `app-crashed` | App process died during the command | false | Fail the test; attach the crash log from `details` |
| `agent-crashed` | **Host-synthesised**: agent process gone, connection refused, a new `instanceId`, or no answer by `timeoutMs` + 2 s grace | true | Restart the agent and session at most once per test; then fail with agent logs |
| `internal` | Unexpected agent exception | false | Fail; include the native stack in `details`; report a bug |

**Host-only codes (pending maintainer confirmation, P0-05).** Core raises some codes that never travel on the wire, so they are not in the table above, in `KnownErrorCode` or in the schema; agents MUST NOT send them. They are listed in `HOST_ERROR_CODES` in `@prismtest/core`, and a sync test keeps them out of the wire list.

- `assertion-failed`: a retrying `expect` matcher did not pass before its timeout ([`auto-wait.md`](./auto-wait.md) §3). Never retryable. Raised as `PrismAssertionError`, with `expected` and `actual` for reporters' diffs.

## 7. Command set v1

Commands are namespaced `area.verb`. **Phase** is when the command must work: **0** = spikes P0-09/P0-10 and the driver interface (P0-03); **1** = Android alpha; **2** = iOS beta; **3** = v1.0. Rows marked "host tool" are driver operations done with adb, `simctl` or `devicectl`. They are **not** protocol commands and are listed only so the driver interface stays complete.

### 7.1 Commands

| Command | Key params → result | Executed by | Phase |
| --- | --- | --- | --- |
| `hello` | `client`, `protocol {min,max}`, `want[]` → `protocol {selected,min,max}`, `agent {name,version,platform,instanceId}`, `capabilities[]`, `device` | Agent | 0 |
| `session.start` | `app? { id, activity?, args?, env? }`, `settings? { snapshotRetain }`, `replace?` → `{ session }` | Agent | 0 |
| `session.stop` | → `{}` | Agent | 0 |
| `device.info` | → `platform`, `osVersion`, `apiLevel?`, `model`, `emulator`, `screen`, `locale`, `timeZone`. `serial` (adb) and `udid` are **filled by the host**: the agent cannot know them (`Build.getSerial()` is restricted from API 29) | Agent + host | 0 |
| `tree.get` | `maxDepth?`, `maxNodes?` (default 5000), `root? NodeRef`, `filter? {visibleOnly}`, `include? {raw}`, `webContent? prune\|include` (default `prune`), `since?` (diff), `settle? {maxWaitMs, quietMs}`, `delivery? inline\|artifact` → Snapshot, Diff or `{artifactId}` | Agent | 0 (diff: 3) |
| `action.tap` | `target`, `offset?`, `checks?`, `settle?` → ActionResult | Agent | 0 (including `checks` and `settle`) |
| `screen.screenshot` | `format? png\|jpeg`, `quality?`, `region?` (DIP rect), `delivery? inline\|artifact` → Screenshot (§10.2) | Agent | 0 |
| `element.find` | `locator`, `scope? NodeRef`, `max?` (default 20), `ancestors?`, `settle? {maxWaitMs, quietMs}` → `{ snapshotId, matches[], total, truncated, searched, idle? }` | Agent | 1 |
| `element.scrollIntoView` | `target` (node or locator), `maxSwipes?` → `{ scrolled, direction?, onScreen }`; `direction` is the scroll direction as defined in §7.3 (the injected finger moves the opposite way). Android: `ACTION_SHOW_ON_SCREEN` (API 23+) on the node; if the node is still not on screen, swipe the nearest scrollable ancestor in the direction computed from the node's bounds vs the ancestor's. iOS: coordinate drag inside the nearest scrollable ancestor (`XCUICoordinate` press-and-drag), direction from the element's frame vs the ancestor's | Agent | 1 |
| `element.hitTest` | `point` → `{ snapshotId, match }`: topmost node at the point, computed as in §9.2; for diagnostics ("obscured by …") | Agent | 1 |
| `action.doubleTap` | `target`, `offset?`, `checks?`, `settle?` | Agent | 1 |
| `action.longPress` | `target`, `durationMs?` (default 800), `checks?`, `settle?` (no `offset`) | Agent | 1 |
| `action.type` | `target?`, `text`, `mode? append\|replace` (default `append`), `secret?` → ActionResult + `method: keys\|setText\|typeText` (§7.4) | Agent | 1 |
| `action.clear` | `target`, `checks?`, `settle?` (no `offset`) | Agent | 1 |
| `action.setValue` | `target` (`slider`, `spinbutton`, or another range node), `value` (**required**; number for ranges via Android `ACTION_SET_PROGRESS` / iOS `adjust(toNormalizedSliderPosition:)`, string for picker wheels via `adjust(toPickerWheelValue:)`), `checks?`, `settle?` (no `offset`) | Agent | 1 |
| `action.swipe` | `target?` or `from` point, `direction` (finger movement, §7.3), `distance?` (DIP, or 0..1 of target size), `durationMs?` | Agent | 1 |
| `action.scroll` | `target` (scroll container), `direction` (scroll direction, §7.3), `distance?`, `until? Locator`, `maxSwipes?` → `{ found, swipes, reachedEnd }` | Agent (`until` needs `scroll.until`; otherwise the host loops) | 1 |
| `action.drag` | `from`, `to` (target or point), `holdMs?`, `durationMs?` | Agent | 1 |
| `action.pinch` | `target?`, `scale` (<1 zooms out, >1 zooms in), `durationMs?` | Agent | 1 |
| `action.pressKey` | `key`: `enter`, `backspace`, `delete`, `tab`, `escape`, `search`, `volumeUp`, `volumeDown`, `power`, or `{ androidKeyCode }` | Agent | 1 |
| `action.back` | — (Android; iOS returns `unsupported`, and core may tap the navigation bar's back button) | Agent | 1 |
| `action.home` | — | Agent | 1 |
| `keyboard.state` | → `{ shown, bounds?, hardwareKeyboard? }` | Agent | 1 |
| `keyboard.hide` | → `{ hidden }`. Android: BACK, only if the IME window is present when checked just before pressing; iOS: taps the keyboard's dismiss/return key if one exists, else `unsupported` | Agent | 1 |
| `idle.wait` | `quietMs?`, `maxWaitMs` → Idle (§9.1) | Agent | 1 |
| `app.launch` | `id`, `activity?`, `args?`, `env?`, `deepLink?`, `coldStart?` → `{ pid?, launchMs? }` | Agent | 1 |
| `app.terminate` | `id` | Agent | 1 |
| `app.state` | `id` → `notInstalled` \| `notRunning` \| `background` \| `foreground` | Agent | 1 |
| `context.list` | → `{ snapshotId, webviews: WebViewDescriptor[] }` (§2.8; one descriptor per `webview` node of the default display, in document order, also when its content is pruned); a snapshot-producing command (§7.1, **Checks**). The host pairs the descriptors with CDP/WIP pages into contexts (Android: §4.5.1) | Agent + host | 1 |
| `alert.get` | → `{ present, alert? { title, message, buttons[], source: app\|springboard\|system } }` | Agent (iOS via springboard, IOS-4) | 1 |
| `alert.accept` / `alert.dismiss` | `button?` (label) | Agent | 1 |
| `metrics.start` | `appId`, `metrics[]` (`cpu`, `memory`, `fps`, `jank`), `intervalMs?` (default 1000) → `{ metricsId }`; samples arrive as events | Agent | 3 |
| `metrics.stop` | `metricsId` → summary (min/avg/max/p95 per metric, jank count) | Agent | 3 |
| install / uninstall / clear data | — | Host tool (`adb install`, `pm clear`; `simctl install`/`uninstall`) | 1 |
| screen recording | — | Host tool (Android `adb shell screenrecord`, chained past its 3-minute limit; iOS simulator `simctl io recordVideo`) | 1 |
| select an option (CORE-4) | — | Host composite on native (tap the `combobox`, find the option, tap it); browser-native on web | 1 |

**Targets.** Each action takes exactly one target:

| Shape | Meaning |
| --- | --- |
| `{ "node": { "snapshotId", "nodeId" } }` | A node from a snapshot or `find` result. Revalidated per §7.2 |
| `{ "locator": Locator }` | Agent resolves; exactly one match is required (`ambiguous` otherwise). Needs `find.agent`. The result includes `match`, so the host can record the HEAL-1 fingerprint without another round trip |
| `{ "point": { "x", "y" } }` | Raw DIP coordinates. Element checks do not apply. With `checks.within: NodeRef`, the agent checks that the point lies inside that node and is not covered by another window, alert, keyboard or native view (used for hybrid web actions, §4.5). The `within` node is revalidated as described under **Checks** below |

`offset` (only on `action.tap` and `action.doubleTap`) is a DIP point relative to the node's top-left; the default is the centre of the node's on-screen part. `action.longPress`, `action.clear` and `action.setValue` act on the whole node and take no `offset`; receivers ignore one if sent (§5.2 rule 1). **ActionResult** is `{ at: Point, durationMs, match?, actedOn? }`. `match` is the node the locator matched; `actedOn` is the retargeted ancestor when retargeting applied (§9.2), as `{ nodeId, role, nativeType, path }`.

**Checks** (`checks` on tap, double tap, long press, clear, set value, and on `type` when it has a target): `{ visible?, enabled?, onScreen?, unobscured?, stableMs?, within? }`. The agent evaluates them **once** just before injecting, as defined in §9.2, and answers `not-interactable` with the failing `reason` instead of acting. It never retries.

**`checks.within` revalidation and refresh.** `within` is valid only with a point target; with a node or locator target the agent answers `invalid-request` naming `checks.within`. `within` is a NodeRef and is revalidated **as part of re-resolution, before any §9.2 check runs**. The steps run in this order; the first failure is answered, and nothing further is checked or injected. Every failure carries `details.param: "checks.within"`:

1. Re-resolve the node and compare its fingerprint (§7.2): `stale-node` or `stale-snapshot`.
2. Compare the node's current bounds with its bounds in the referenced snapshot. If they differ: `not-interactable` with reason `unstable`, because the host converted the point with the old bounds. Agents therefore keep each cached node's bounds next to its fingerprint.
3. Check that P lies inside the node's current bounds. If not: `not-interactable` with reason `outside-within`, `retryable: false`. The message and `details` name the point (`details.point`) and the node's current bounds (`details.withinBounds`), so a conversion bug can be diagnosed. The bounds have just been confirmed unchanged, so P is outside because the host converted it wrongly or the in-page element is not inside the WebView's visible area; retrying cannot help.

Only after these steps do the point checks of §9.2 (`keyboard-covering`, `system-alert`, `obscured`) run, so they never judge a point computed from stale bounds. For example, the host never sends `keyboard.hide` because a stale point happened to fall on the keyboard.

**Refresh rule (host).** The host takes the `within` ref, and the `webview` bounds it converts with, from `context.list`. The cache keeps only `snapshotRetain` snapshots (default 4), and every `tree.get`, `element.find` and `context.list` adds one. So the host SHOULD call `context.list` again before the action whenever `snapshotRetain - 1` or more snapshot-producing commands have run since it took the ref. A command is snapshot-producing when its response carries a new `snapshotId`. The three retryable outcomes above, `stale-node`, `stale-snapshot` and `not-interactable` with reason `unstable`, each with `details.param: "checks.within"`, are handled the same way: call `context.list` again (if the WebView is gone, that gives `context-not-found`, retried per §6.3), repeat the in-page steps of §4.5 and retry inside the same auto-wait budget (§9.3 step 3). These errors take this path instead of the special cases of §9.3 step 3. `outside-within` is **not** retried: the host fails the action at once with the agent's message, as for any non-retryable error. 1.0 has no locator form of `within`; one may be added in a minor version behind a capability.

**Settle on actions:** `settle { maxWaitMs, quietMs }` makes the agent wait for idle (§9.1) before running checks. If idle is reached (`settled: true`), `checks.stableMs` counts as satisfied without a second bounds sample, because nothing moved during the quiet period. The result carries `idle`.

**Settle for point targets and frames (web backends that inject input themselves).** A `{ point }` target has no element to check, so what settle covers is the page and the route of input to P. With `settle`, the backend waits for idle as above. In addition, with or without `settle`, it MUST NOT inject a press (button-down or touch-start) until the browser routes input at P to the frame whose content is drawn there (**input readiness**); to test the route it MAY move the pointer to P (and next to P, so that each test is a real movement). An out-of-process (cross-origin) frame takes input only once the browser has its hit-test data, which neither the frame's `load` event nor its animation frames guarantee; until then, input at P reaches the document that holds the frame owner. The readiness wait gets what the idle wait left of `settle.maxWaitMs` (at least one check), or a budget of the backend's own without `settle` (1 s in the Chromium driver). If the frame still does not take input when the budget ends, the action fails with `not-interactable`, reason `unstable` (retryable, `details.frame: "not-taking-input"`) and no press is injected. The same applies to the action point of a node or locator target when a cross-origin frame is drawn there. The main frame and frames the backend sees as same-origin need no wait; a frame it cannot see into (for example a sandboxed frame without `allow-same-origin`, even when it shares the process) is treated as out of process and costs at least one test. A backend that cannot test the route in a script world the page cannot reach (the Chromium driver when it cannot create its isolated world) does not test it in the page's own world: readiness is then unknown, and it presses as it would without this rule, and documents that. `idle` in the result reports the idle wait only. Hybrid web contexts inject natively (§4.5, D7) and are not covered by this rule.

### 7.2 Node references, the snapshot cache and staleness

The agent keeps, for every node of the last `snapshotRetain` snapshots (default 4; `find` results count as snapshots), a native reference plus a **fingerprint**: `role`, `testId`, `nativeType`, `text`, `name`. When a `node` target is used:

| Platform | Native reference | Re-resolution |
| --- | --- | --- |
| Android | The `AccessibilityNodeInfo` | `refresh()`. `false` → `stale-node`. A node whose window is no longer among `UiAutomation.getWindows()` → `stale-node` too, even when `refresh()` succeeds (since revision 8, valid for 1.0): a view of an activity that went to the back stack can still refresh, but a tap at its old place would hit whatever is drawn there now. Both give `details.actual: null`. Otherwise recompute the fingerprint, because `RecyclerView` recycles views and `refresh()` succeeds on a row that now shows other data |
| iOS | `XCUIElement` is a query, not a handle. The agent stores the element type and the child-index path from the application root, plus `identifier` if it was non-empty and unique in that snapshot | Take **one** app snapshot (`XCUIApplication.snapshot()`, public, full traversal; risk R2) per action. Find the node in it by unique identifier, otherwise by index path, and recompute the fingerprint. The same app snapshot supplies the ancestor chain for the `enabled` check (§9.2), because an element snapshot has no public parent link |

If the recomputed fingerprint differs from the stored one, the agent answers `stale-node` with `details: { expected, actual }`. Bounds are not part of the fingerprint: elements may move. **Residual risk:** a recycled row showing identical data passes the check. Such a row is indistinguishable to a user too, so this is acceptable.

IDs with a different `instanceId` prefix, or from evicted snapshots, give `stale-snapshot`.

**Diffs (phase 3, capability `tree.diff`, which requires `tree.persistentIds`).** `tree.get { since }` returns `{ base, snapshotId, ops[] }` with ops `{op:"add", parentId, index, node}`, `{op:"remove", nodeId}` and `{op:"update", nodeId, set:{…}}`. Android can provide persistent IDs from accessibility node IDs; iOS probably cannot, so it returns full snapshots.

### 7.3 Scrolling

`action.scroll { until }` swipes the container until the locator matches an `onScreen` node, `maxSwipes` is reached (default 20), or the end is reached. The end is detected when the container's descendants are identical before and after a swipe. The result reports `found`, `swipes` and `reachedEnd`. See §9.3 for when the host calls it.

**Direction.** `direction` is `up`, `down`, `left` or `right` in screen coordinates as currently drawn (§2.6), regardless of layout direction (RTL) or device rotation. What moves depends on the command:

| Where | `direction` names | Example |
| --- | --- | --- |
| `action.swipe` | The **finger's** movement, from start point to end point | `swipe left` on a carousel moves the finger from right to left, which usually shows the next page |
| `action.scroll`, and `direction` in the `element.scrollIntoView` result | The **viewport's** movement over the content, as with a mouse wheel or `window.scrollBy` | `scroll down` reveals content further down; the agent's finger moves **up** |


### 7.4 Typing

| Platform | `append` | `replace` |
| --- | --- | --- |
| Android | If every character is in the virtual `KeyCharacterMap`: injected key events (`method: keys`). Otherwise: read the current value and `ACTION_SET_TEXT(current + text)` (`method: setText`). For `password` targets the current value cannot be read, so non-key-mappable text gives `unsupported` (message: use `mode: "replace"`) | `ACTION_SET_TEXT(text)` (`method: setText`) |
| iOS | `typeText` (`method: typeText`) on the focused element | Tap to focus (cursor at the end), type the delete key N times where N is the value's length (for secure fields: the number of bullet characters XCTest reports, read internally and never sent), check the value is empty (or the placeholder), then `typeText`. "Select all" through the edit menu is not used: it is slow and locale-dependent |

**Editable targets.** `action.type` needs a **text field**:

| Platform | Text field | Read-only text field |
| --- | --- | --- |
| Android | `isEditable()` (`raw.editable`) **or** `className` is `android.widget.EditText` or a subclass the agent recognises (`AppCompatEditText`, `TextInputEditText`, `AutoCompleteTextView`, `MultiAutoCompleteTextView`, `SearchView$SearchAutoComplete`, or any class name ending in `EditText`) | An `EditText` class whose node is not `isEditable()` |
| iOS | `XCUIElementType` `TextField`, `SecureTextField`, `TextView` or `SearchField` | XCTest exposes no read-only flag; P0-10 checks what `typeText` reports for a non-editable `TextView` |
| Web | `input` of a text type (`text`, `search`, `email`, `url`, `tel`, `password`, `number`, date and time types), `textarea`, or a `contenteditable` element | `readonly` attribute or `aria-readonly="true"` |

The checks run after re-resolution and retargeting (§9.2), in this order:

1. **Not a text field:** `not-interactable` with reason `not-editable`, `retryable: false`, naming the node in `details.found` (`role`, `nativeType`, `name`). Waiting cannot turn a checkbox into a text field.
2. **Disabled or read-only text field:** `not-interactable` with reason `disabled` (retryable, because it may become editable); a read-only field adds `details.readOnly: true`, so the final message can say "read-only" instead of "disabled".

Without a target, the agent types into the focused element. If that element is not a text field, rule 1 applies. If **nothing has focus yet**, the answer is `element-not-found` with `details.focused: null`, which is retryable. How "nothing has focus" is decided:

- **Android:** no input-focused node (`findFocus(FOCUS_INPUT)` returns `null`).
- **iOS:** only an agent that advertises `state.focused` checks focus before typing (no element with keyboard focus means nothing focused). An agent without `state.focused` cannot tell (§2.5), so it skips the check, calls `typeText` directly, and maps XCTest's failure "neither element nor any descendant has keyboard focus" to `element-not-found` with `details.focused: null`. For the same reason it cannot report `not-editable` for an untargeted `type`. Without that rule, every untargeted `type` on such an agent would wait out the auto-wait timeout and then fail.
- **Web:** start at the top document's `activeElement` and, while it is a frame (`iframe`, `frame`) whose document is same-origin, continue with that document's `activeElement`. Nothing has focus when the final element is `null`, or is `body` and `body.isContentEditable` is false. A `body` that `isContentEditable` (`designMode` is on, or the body is `contenteditable`) is the focused text field. A cross-origin frame as the final element counts as focused, because its document cannot be read from the parent: the driver checks and types through that frame's own context.

Focus focus often arrives asynchronously, after a tap or an animation, so auto-wait retries until its timeout (pending maintainer confirmation, §15). `element-not-found` is reused because the implicit target, "the focused element", resolved to nothing, which is what the code means and what auto-wait already retries; a new reason would be wrong under `not-interactable`, which means "found but failed a check".

`setText` does not fire per-key listeners, so input validation driven by the IME may behave differently; `method` makes this visible in reports. On iOS, `typeText` fails while the simulator's hardware keyboard is connected. The host disables it before boot (simulator preference `ConnectHardwareKeyboard = false`). If typing still cannot proceed, the agent answers `not-interactable` with reason `keyboard-unavailable`.

### 7.5 Web-context commands (host, since 1.1)

These commands act in a `web:*` context and are **executed by the host's web backend** (§4.5.2), never sent to an agent. They are specified here, with the same error codes, masking and wire shapes as agent commands, so that every web backend behaves the same and traces and other language bindings can record them in the §6 envelope. `params.context` names the context. In the TypeScript driver interface they are the optional members `getCookies`, `setCookies` and `clearCookies` (`driver-interface.md` §4).

| Command | Key params → result | Errors |
| --- | --- | --- |
| `cookies.get` | `context`, `urls?` (absolute `http`, `https`, `ws` or `wss` URLs), `domain?`, `name?` → `{ cookies: Cookie[] }`, the cookies of the store that match every given filter (RFC 6265 domain, path and `Secure` rules for `urls`; `domain` also selects subdomains; `SameSite` is not applied) | `context-not-found`; `invalid-request` for a malformed filter, naming the parameter |
| `cookies.set` | `context`, `cookies: Cookie[]` (at least one) → `{}`. All or nothing: when any cookie would not be stored, nothing changes and the answer is `invalid-request` naming the cookie (by `name` and `domain`) and the field, never the value. A cookie whose `expires` is in the past removes the stored cookie with the same name, domain and path, as an expired `Set-Cookie` does | `context-not-found`; `invalid-request` |
| `cookies.clear` | `context`, `urls?`, `domain?`, `name?` (same filter as `cookies.get`; none clears the whole store) → `{}` | `context-not-found`; `invalid-request` |

**Cookie** (core's `SessionCookie`): `name`, `value`, `domain` (host name without a port; a leading dot means a domain cookie unless `hostOnly` says otherwise), `hostOnly?`, `path?` (default `/`), `expires?` (epoch milliseconds, `>= 0`; absent for a session cookie), `secure?`, `httpOnly?`, `sameSite?` (`Strict`, `Lax` or `None`). Results never carry a leading dot on `domain` and always carry `hostOnly` and `path`. Examples in §12.7.

## 8. Events

The host opens `GET /v1/events` (WebSocket, same `Authorization` header) after `session.start`. Agent→host text frames are events:

| Field | Type | Meaning |
| --- | --- | --- |
| `v` | string | Selected version |
| `event` | string | Event name |
| `session` | string | Session ID (carries the `instanceId`) |
| `seq` | integer | Monotonic per session, starting at 1 |
| `time` | string | ISO 8601 |
| `source` | string | `agent`, or `host` when the host driver synthesised the event (for example from logcat) |
| `data` | object | Payload |

| Event | `data` | Phase |
| --- | --- | --- |
| `app.crashed` | `appId`, `pid?`, `kind: crash\|anr\|killed`, `message?`, `log?` (last 200 lines, secrets masked) | 1 |
| `app.stateChanged` | `appId`, `state` | 1 |
| `alert.appeared` / `alert.dismissed` | `alert` (as in `alert.get`) | 1 |
| `webview.created` / `webview.destroyed` | WebView descriptor as in `context.list` | 1 |
| `metrics.sample` | `metricsId`, `t` (ms since start), `cpuPct?`, `memoryMb?`, `fps?`, `jankFrames?` | 3 |
| `agent.warning` | `message`, `code?` (for example `slow-traversal`, `implicit-wait`) | 1 |

**Resume.** The agent keeps the last 256 events per session. After reconnecting, the host sends `{ "type": "resume", "session": s, "afterSeq": n }`. The agent replays newer events, or sends `{ "type": "gap", "session": s, "fromSeq": a, "toSeq": b }` if they are gone. A different session ID (new `instanceId`) means the agent restarted, and `seq` starts again at 1.

Events are hints. The host never relies on an event alone for correctness; for example, it still calls `alert.get` before acting.

## 9. Timing and auto-wait

### 9.1 Platform waits and what the agent guarantees

Both platforms' automation frameworks wait implicitly unless told not to. That conflicts with host-owned auto-wait and with the latency budget, so the mechanism is **normative**:

| Platform | Agent MUST | Idle signal (only when `settle` or `idle.wait` is requested) |
| --- | --- | --- |
| Android | Use the platform `UiAutomation` directly (from `Instrumentation.getUiAutomation`, §4.3). An agent that also uses the UiAutomator library (`UiDevice`, `UiObject2`) MUST first set `Configurator.setWaitForIdleTimeout(0)`, `setActionAcknowledgmentTimeout(0)`, `setWaitForSelectorTimeout(0)` and `setScrollAcknowledgmentTimeout(0)`; the 1.0 agent does not use it. Read trees from `UiAutomation.getWindows()` / `AccessibilityNodeInfo` directly (not `UiDevice.dumpWindowHierarchy`, which waits for idle). Inject gestures with `UiAutomation.injectInputEvent` using its own `MotionEvent`s, not `UiObject2.click()` | `UiAutomation.waitForIdle(quietMs, maxWaitMs)`: no accessibility events for `quietMs` |
| iOS | Public XCTest waits for app quiescence (idle main run loop **and** finished animations) before snapshots and synthesised events. An endless animation (a spinner) can stall every command until XCTest's own timeout. The runner MUST turn this off using the private-API technique WebDriverAgent uses (overriding `XCUIApplicationProcess` quiescence waiting; synthesising events through the XCTest daemon session). If that private API is missing (a new Xcode), the runner falls back to public API, does **not** advertise `idle.noImplicit`, and reports forced waits in `timing.implicitWaitMs` and as `agent.warning` | The same private quiescence check, called on demand, with `animating` reported |

With that in place, the agent guarantees:

1. **Consistent snapshot:** `tree.get` captures in one traversal. If the UI changed during traversal (Android: window content change events arrived), the agent retries once and otherwise sets `idle.settled: false`.
2. **Idle on request only:** with `settle { maxWaitMs, quietMs }` (on `tree.get`, `element.find` and actions) or `idle.wait`, the agent waits until quiet, up to `maxWaitMs`, and returns `idle: { settled, waitedMs, animating? }`. Not settled is **not** an error.
3. **Actions complete before answering:** the response comes after gesture injection finishes (touch-up), not after the app reacts.
4. **No waits beyond what the platform forces:** `element.find` answers with what matches now. Any wait forced by the platform is measured in `timing.implicitWaitMs`.
5. **Deadline:** the agent answers before `timeoutMs` (subject to §4.2 on iOS); gestures add their `durationMs` to the budget automatically.

The iOS private-API dependency is risk R1 (§13), accepted by the maintainer (§14, Q1).

### 9.2 Actionability checks (agent, one-shot) — Decision D1

The host owns the retry loop; the agent owns the checks, because only the agent can run them without extra round trips and full traversals. Checks exist from phase 0 for `action.tap` (P0-05 needs `unobscured`), and from phase 1 for the other actions.

**Retargeting (one rule on both platforms).** Before checks run, a resolved node whose role is not actionable (`text`, `image`, `generic`, `heading`) is retargeted to its **nearest actionable ancestor**: one whose role is a control (`button`, `link`, `textbox`, `searchbox`, `checkbox`, `radio`, `switch`, `slider`, `spinbutton`, `combobox`, `tab`, `menuitem`, `option`, `listitem`, `cell`), or that is `raw.clickable` on Android. The same definition applies to the node itself: a node that is actionable is never retargeted, so on Android a `raw.clickable` node stays the target whatever its role, even `generic` or `text` (since revision 8, valid for 1.0). iOS and web backends have no `clickable` and retarget by role alone. If no such ancestor exists, the node itself is the target. All checks then run on the retargeted node. The tap point stays at the original node's centre, which lies inside the ancestor. The result returns both `match` (the original node, for HEAL-1) and `actedOn`. This is required because on iOS the element that receives a touch on a `StaticText` inside a `Button` is the button (XCTest's own `isHittable` fails on the text for that reason), and it keeps Android consistent.

**iOS hit test at a point P** (used by `unobscured`, `within` and `element.hitTest`). **Provisional until P0-10:** the assumption that z-order equals snapshot order is not verified yet, and P0-10 confirms or replaces this rule on a simulator. In the per-action app snapshot (§7.2), with a grafted springboard alert in front of the app (§2.7), walk the elements in reverse pre-order (z-order = snapshot order: later siblings and descendants are in front) and return the first whose **visible frame** contains P. The visible frame is the element's frame clipped to the frames of all its scrollable ancestors (§2.5 `scrollable`), so rows scrolled out of a table or scroll view do not catch the point. Skip transparent containers: elements whose role is `application`, `window`, `generic` or `group` and that have neither a `label` nor an `identifier`. The agent MUST NOT use `isHittable` for these checks. `isHittable` tests the element's own hit point (the centre of its visible frame), not P: after retargeting or with an `offset`, P can be elsewhere in a large element, so `isHittable` can pass while P is covered, or fail while P is free. It also costs a second app snapshot (R2), and point targets have no element to ask. Known gaps:

- Unlabelled overlays (for example a dimming view without a label) are skipped, so they are not reported as `obscured`.
- Views outside the accessibility tree are invisible, as on Android (R4).
- Apps that reorder `accessibilityElements` change the snapshot order without changing the drawing order, so the frontmost element can be wrong.
- Translucent navigation and tab bars: content under a bar is correctly reported `obscured` when the bar comes after it in snapshot order. If the bar comes **before** the content in snapshot order (it is drawn on top but listed earlier), the content is wrongly reported **unobscured** and the touch goes to the bar. P0-10 MUST verify the snapshot order of these bars.

| Check | Android | iOS |
| --- | --- | --- |
| `visible`, `onScreen` | §2.6.1 on the re-resolved node | §2.6.1 on the re-resolved element |
| `enabled` | The node **and every ancestor** are enabled (`getParent()` chain) | `isEnabled` on the element and its ancestors, walked in the per-action app snapshot (§7.2). An element snapshot has no public parent link, so this costs the full app snapshot (R2); the private parent accessor is not used |
| `stableMs` | Bounds read at t0 and at t0 + `stableMs` are equal; otherwise `unstable`. Counts as satisfied when the action's `settle` reached `settled: true` | Same, with two element snapshots |
| `unobscured` (node target) | At the action point P: (a) the topmost window containing P (by layer) is the target's window, otherwise `obscured` (or `system-alert` for permission/system windows), naming the window; (b) within the window, the last-drawn (`getDrawingOrder`, API 24+) clickable or focusable node containing P is the target, its descendant or its ancestor. Views without accessibility nodes are invisible to this check (known false negative) | At the action point P: (a) no springboard alert is present, otherwise `system-alert`; (b) the iOS hit test at P (above) returns the retargeted element, its descendant or its ancestor, otherwise `obscured`, naming the element found. Uses the same app snapshot as re-resolution, so no extra traversal |
| `unobscured` + `within` (point target) | After the `within` revalidation of §7.1 (which also checks that P lies inside the node): the topmost window at P is that node's window; no IME window contains P; and no clickable or focusable node outside the `within` subtree (other than its ancestors) that is drawn after it contains P. **Drawn after** is decided at the lowest common ancestor L of the two nodes: compare `getDrawingOrder` (API 24+; child index before that, and to break ties) of L's two children on the paths to each node; the node on the higher branch is drawn later. The clickable/focusable filter is the same as in (b) above, so layout containers drawn over the WebView do not count as covering it. Known gap: a non-clickable, non-focusable overlay (for example a translucent banner) is ignored, so it is not reported as `obscured` (false negative, R4) | After the `within` revalidation of §7.1: no springboard alert; P is outside the keyboard frame; the iOS hit test at P (above) returns the `within` element or its descendant |
| `keyboard-covering` | P falls inside the `keyboard` window's bounds | P falls inside `XCUIElementTypeKeyboard`'s frame |

**Reason precedence.** Re-resolution failures (§7.2), including the `checks.within` revalidation of §7.1, are answered before any check below runs. Then the agent reports the first failing reason in this order:

1. `off-screen`: the node exists but is clipped. Either a scrollable ancestor's bounds do not contain the node's bounds (Android reports such nodes as `visible: false` with clipped or empty bounds, so this test comes first), or the node is outside the screen.
2. `not-visible`
3. `zero-size`
4. `disabled`
5. `keyboard-covering`
6. `system-alert`
7. `obscured`
8. `unstable`

`outside-within` comes from the `checks.within` revalidation (§7.1, step 3), which runs before this list, so it takes precedence over every reason in it. `not-editable` (`action.type` only, §7.4) is checked after re-resolution and retargeting and before this list: editability is a property of the node that waiting cannot change, so the host does not spend its auto-wait budget scrolling or waiting for a node it can never type into. A read-only text field is reported as `disabled` at its place in the list, with `details.readOnly: true`. `keyboard-unavailable` comes only from typing (§7.4), after every other check. In web backends, the input-readiness failure of §7.1 (`unstable` with `details.frame: "not-taking-input"`) comes after every check in this list has passed, just before the press.

The web driver applies the same rules inside the browser (retargeting, hit test with `elementFromPoint` through shadow roots).

### 9.3 Host auto-wait (CORE-5) and scroll-into-view (CORE-4)

Auto-wait is implemented once in `core` (P0-05). For each action, until the action timeout:

1. **One-round-trip path (phase 1+, `find.agent`, agent-resolvable locator):** `action.<verb> { target: { locator }, settle: { maxWaitMs: 200, quietMs: 50 }, checks: { visible, enabled, onScreen, unobscured, stableMs: 50 } }`. When settle succeeds, `stableMs` costs nothing extra (§7.1). The agent's `match` feeds HEAL-1.
2. **Two-round-trip path** (phase 0, or the locator is host-only): resolve with `element.find { settle }` (or `tree.get { settle }` + local match), then `action.<verb> { target: { node }, checks }` with `stableMs: 0` if the resolving response had `idle.settled: true`, else `50`.
3. **Retry** on `element-not-found` (including `action.type` while nothing has focus, `details.focused: null`, §7.4), `stale-*`, `context-not-found` or `not-interactable` (except `keyboard-unavailable`, `not-editable` and `outside-within`): back off 0, 50, 100, 250, 500 ms, then every 500 ms, and go to step 1. Special cases:
   - `checks.within` outcomes (this case takes precedence over the others): `stale-node`, `stale-snapshot`, or `not-interactable` with reason `unstable`, each with `details.param: "checks.within"`, refresh per §7.1 (`context.list`, then the in-page steps of §4.5). `not-interactable` with reason `outside-within` fails at once (§7.1).
   - `off-screen`: first `element.scrollIntoView` on the node (or the locator).
   - `keyboard-covering`: `keyboard.hide`.
   - `busy`: poll `/v1/health` until `running` is null instead of backing off (§6.3).
4. **Scroll-search** (the element is not in the tree at all; Decision D5): the host does **not** scroll automatically, because unrequested scrolling changes app state. It does so when the test asks: `app.scrollTo(locator, { in? })` maps to `action.scroll { until }` in the given container, or in the first `scrollable` `list`/`grid` on screen. The final `element-not-found` message suggests `scrollTo` when a scrollable container exists.
5. **Hybrid web contexts:** resolution and in-page checks go through the web backend, after the page has settled, then the action is injected natively (§4.5, D7).

Every skipped or shortened wait is reported (principle 5). On timeout the error lists the last failed check, the locator and the `nearest` candidates.

### 9.4 Latency budget (find + tap, phase 1, Android emulator, median, UI already quiet)

| Step | Budget |
| --- | --- |
| H: host locator compile, bookkeeping, JSON encode/decode | 10 ms |
| T: transport round trip over `adb forward` | 5 ms each |
| S: settle on a quiet UI (`quietMs`) | 50 ms (once per path) |
| F: resolve via fast path (§3.2), agent side | 60 ms (full-traversal fallback 150 ms for ≤ 1,000 nodes) |
| A: re-resolve, fingerprint, checks, inject, touch-up (tap gesture ~50 ms) | 120 ms |

| Path | Arithmetic | Total |
| --- | --- | --- |
| One round trip (locator target, settle on the action) | H + T + S + F + A = 10 + 5 + 50 + 60 + 120 | **245 ms** |
| Two round trips (`find` with settle, then tap with `stableMs: 0`) | H + 2T + S + F + A = 10 + 10 + 50 + 60 + 120 | **250 ms** |
| Two round trips, find not settled (tap samples `stableMs: 50`) | 10 + 10 + 0 + 60 + 120 + 50 | **250 ms** |
| One round trip, fast path misses (full traversal) | 10 + 5 + 50 + 150 + 120 | 335 ms (over budget; testIds avoid it) |

Both normal paths leave about 50 ms of headroom under the 300 ms PRD target. A busy UI that does not settle adds up to `maxWaitMs` (200 ms), which counts as auto-wait time, not driver overhead. Phase 0 has no budget (host-side matching on full trees); spikes P0-09/P0-10 MUST report measured numbers against this table. On iOS, app snapshots (fast-path queries, re-resolution, hit test, ancestor walk) dominate (risk R2); P0-10 measures them, and the iOS budget is set from that data.

### 9.5 Timeouts

| Timeout | Default | Set by |
| --- | --- | --- |
| Agent start (until the ready line / `hello` answers) | Android 30 s, iOS simulator 120 s (includes runner launch) | Host config |
| `hello`, `session.*`, `device.info` | 10 s | `timeoutMs` |
| `tree.get`, `element.*`, `alert.*`, `context.list`, `keyboard.*` | 10 s | `timeoutMs` |
| `action.*` | 10 s + gesture `durationMs` | `timeoutMs` |
| `app.launch` | 60 s | `timeoutMs` |
| Host transport | `timeoutMs` + 2 s grace, then check `/v1/health` → `agent-crashed` or `busy` handling | Fixed |
| Host auto-wait per action / assertion | Defined by P0-05 (configurable globally, per test, per call) | Test config |

## 10. Healing and visual hooks

### 10.1 Fingerprint data (HEAL-1)

The host records a fingerprint on every successful find. Every match therefore carries `role`, `name`, `text`, `testId`, `nativeType`, `bounds`, `context`, stable `raw` keys (`resourceId`, `identifier`, `domId`, `classList`, `name`), and its position:

| Field | Meaning |
| --- | --- |
| `node` | The matched node without `children` (with `childCount`) |
| `path` | Child-index path from the root, e.g. `[0, 0, 3, 1]`. The root's own path is `[]` |
| `siblingCount` | Number of children of the parent, **including** the node itself |
| `ancestors` | Root-to-parent list of `{ role, nativeType, testId, name, index }` (when `ancestors: true`; always included in action `match` results) |

Healing (candidate ranking, HEAL-2) runs host-side on a `tree.get` snapshot. Nothing in the protocol sends data off the machine.

### 10.2 Screenshots (VIS-*)

| Field | Meaning |
| --- | --- |
| `format` | `png` (default; lossless, required for visual baselines) or `jpeg` (traces; `quality` 1–100) |
| `width`, `height` | Device pixels |
| `scale` | Device pixels per DIP; masks given in DIP are multiplied by it |
| `rotation` | As in `screen` |
| `region` | DIP rect actually captured (full screen when not set) |
| `data` / `artifactId` | Base64 image (`delivery: inline`) or an artifact to fetch (`delivery: artifact`) |
| `capturedAt` | ISO 8601 |

Full-screen captures include system bars; `screen.insets` lets `visual` mask them. The host disables animations and the caret (VIS-3) before capture: on Android with `settings put global *_animation_scale 0` over ADB plus status-bar demo mode; on iOS best effort (§14). The web driver captures through CDP/BiDi/WIP with the same result shape.

## 11. Security

1. **Loopback is not a trust boundary.** Any app on the device can reach the device's loopback, and any local process can reach the host's. **The token is the access control.** Binding to `127.0.0.1` only (never `0.0.0.0`) just keeps agents off the network.
2. The host generates a **per-agent-launch token** (32 random bytes, base64url). Every HTTP request and WebSocket upgrade MUST send `Authorization: Bearer <token>`. Agents compare in constant time and answer `401` with no details on mismatch.
3. Agents reject (`403`) any request that has an `Origin` header, and any request whose `Host` **hostname** is not `127.0.0.1`, `localhost` or `[::1]`. Any port is accepted, because `adb forward` and usbmux deliver requests addressed to a different host-side port. This blocks browsers on the device or host, including DNS-rebinding pages.
4. **Token delivery and masking.** Android passes the token as an instrumentation argument (Decision D4). iOS uses `TEST_RUNNER_PRISM_TOKEN` or a 0600 `.xctestrun` file deleted after launch (§4.4). The token therefore appears in adb command lines, `xcodebuild` invocations, `.xctestrun` contents and instrumentation output, so the host MUST mask it everywhere it logs or stores those (debug logs, traces, reports, `prism doctor` output).
5. Agents never send values of `password` nodes, in node fields or in `raw` (§2.9). `action.type` text is masked (`***`) in agent and host logs when `secret: true` **or** when the target node is a `password` node, even without `secret`.
6. Agents shut down after 30 minutes without a request (configurable) and when the instrumentation/XCTest run ends.
7. No telemetry. Agents make no outbound connections.
8. Cloud farms that cannot use tunnelling would need explicit opt-in remote binding; that design is deferred to `cloud-farms.md` (P0-11).
9. **URL masking.** Before a URL goes into an error message, `details.url` or any other `details` field, a log, a trace or a report, the host and the web backends mask it: the userinfo (`user:password@`) becomes `***@`, and the value of every query parameter whose name contains, ignoring case, `token`, `key`, `secret`, `pass`, `pwd`, `auth`, `sig`, `sess`, `code`, `credential` or `jwt` becomes `***` (`pass` covers `password` and `passwd`, `sig` covers `signature`, `sess` covers `session` and `PHPSESSID`). `sid` is masked only as a whole word of the name (split at every character that is not a letter or digit), because as a substring it would hit `side`, `inside` and `consider`. Pairs are separated by `&` or `;`. `name=value` pairs in the fragment are masked the same way, because OAuth's implicit flow puts `access_token` there. Matching by substring masks some harmless parameters too (`author`, `passenger`); that is deliberate. **Secrets in the path are not masked** (`/reset/<token>`): a path segment carries no name that marks it as secret, so tests that put secrets in paths must keep those URLs out of messages themselves. Everything else stays byte for byte as given. `@prismtest/core` exports `maskUrl`, which implements this rule, and every TypeScript driver uses it.
10. **Cookie values.** Hosts and web backends never write a cookie value into a log, trace, report, error message or `details`, whatever its length; they mask cookie data with core's cookie masking (`driver-interface.md` §4, Cookies, P0-25e). This covers the params and results of `cookies.*` (§7.5) wherever they are recorded. Error messages name a cookie by `name` and `domain` only.

## 12. Worked examples

### 12.1 `hello` handshake

```http
POST /v1/command HTTP/1.1
Host: 127.0.0.1:52817
Authorization: Bearer ***masked***
Content-Type: application/json
Accept-Encoding: gzip
```

The device-side agent listens on port 7100; `Host` shows the forwarded host port, which is why §11 checks the hostname only.

```json
{
  "v": "1.0",
  "id": "r-1",
  "cmd": "hello",
  "params": {
    "client": { "name": "@prismtest/android", "version": "0.1.0" },
    "protocol": { "min": "1.0", "max": "1.0" },
    "want": ["find.agent", "scroll.until", "tree.diff"]
  }
}
```

```json
{
  "v": "1.0",
  "id": "r-1",
  "ok": true,
  "result": {
    "protocol": { "selected": "1.0", "min": "1.0", "max": "1.0" },
    "agent": { "name": "prism-android-agent", "version": "0.1.0", "platform": "android", "instanceId": "k7q2xm4p" },
    "capabilities": ["find.agent", "find.regex", "scroll.until", "action.pinch", "locator.native.uiautomator", "alerts.system", "idle.signal", "idle.noImplicit", "state.focused"],
    "device": { "platform": "android", "osVersion": "14", "apiLevel": 34, "model": "sdk_gphone64_x86_64", "emulator": true, "screen": { "width": 360, "height": 800, "scale": 3, "rotation": 0, "orientation": "portrait" } }
  },
  "timing": { "startedAt": "2026-11-27T10:15:02.114Z", "durationMs": 3 }
}
```

`tree.diff` was wanted but is not in `capabilities`, so the host uses full snapshots. The host adds `serial: "emulator-5554"` from adb.

### 12.2 `tree.get` response, Android (trimmed)

Device: 1080 × 2400 px, density 3 → 360 × 800 DIP.

```json
{
  "v": "1.0",
  "id": "r-7",
  "ok": true,
  "result": {
    "snapshotId": "k7q2xm4p.s-3",
    "capturedAt": "2026-11-27T10:15:04.502Z",
    "platform": "android",
    "screen": { "width": 360, "height": 800, "scale": 3, "rotation": 0, "orientation": "portrait", "insets": { "top": 24, "right": 0, "bottom": 48, "left": 0 } },
    "idle": { "settled": true, "waitedMs": 120 },
    "nodeCount": 6,
    "truncated": false,
    "root": {
      "id": "n0", "role": "screen", "name": null, "text": null, "value": null, "testId": null,
      "nativeType": "prism.Screen", "bounds": { "x": 0, "y": 0, "width": 360, "height": 800 },
      "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
      "scrollable": false, "password": false, "webContent": false, "context": "native",
      "children": [
        {
          "id": "n1", "role": "window", "name": "Shop", "text": null, "value": null, "testId": null,
          "nativeType": "prism.Window", "bounds": { "x": 0, "y": 0, "width": 360, "height": 800 },
          "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
          "scrollable": false, "password": false, "webContent": false, "context": "native",
          "raw": { "package": "com.example.shop", "windowId": 12, "windowType": "application", "displayId": 0 },
          "children": [
            {
              "id": "n2", "role": "generic", "name": null, "text": null, "value": null, "testId": null,
              "nativeType": "android.widget.FrameLayout", "bounds": { "x": 0, "y": 0, "width": 360, "height": 800 },
              "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
              "scrollable": false, "password": false, "webContent": false, "context": "native",
              "raw": { "className": "android.widget.FrameLayout", "package": "com.example.shop" },
              "children": [
                {
                  "id": "n3", "role": "textbox", "name": "Email", "text": null, "value": "ada@example.com", "testId": "com.example.shop:id/email",
                  "nativeType": "android.widget.EditText", "bounds": { "x": 16, "y": 300, "width": 328, "height": 56 },
                  "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
                  "scrollable": false, "password": false, "webContent": false, "context": "native", "hint": "Email",
                  "raw": { "resourceId": "com.example.shop:id/email", "className": "android.widget.EditText", "clickable": true, "editable": true, "boundsPx": [48, 900, 1032, 1068] },
                  "children": []
                },
                {
                  "id": "n4", "role": "textbox", "name": "Password", "text": null, "value": null, "testId": "com.example.shop:id/password",
                  "nativeType": "android.widget.EditText", "bounds": { "x": 16, "y": 372, "width": 328, "height": 56 },
                  "visible": true, "onScreen": true, "enabled": true, "focused": true, "selected": false, "checked": null,
                  "scrollable": false, "password": true, "webContent": false, "context": "native",
                  "raw": { "resourceId": "com.example.shop:id/password", "className": "android.widget.EditText", "editable": true },
                  "children": []
                },
                {
                  "id": "n5", "role": "button", "name": "Sign in", "text": "Sign in", "value": null, "testId": "com.example.shop:id/sign_in",
                  "nativeType": "android.widget.Button", "bounds": { "x": 16, "y": 500, "width": 328, "height": 48 },
                  "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
                  "scrollable": false, "password": false, "webContent": false, "context": "native",
                  "raw": { "resourceId": "com.example.shop:id/sign_in", "className": "android.widget.Button", "clickable": true, "boundsPx": [48, 1500, 1032, 1644] },
                  "children": []
                }
              ]
            }
          ]
        }
      ]
    }
  },
  "timing": { "startedAt": "2026-11-27T10:15:04.380Z", "durationMs": 122 }
}
```

### 12.3 `tree.get` result, iOS (trimmed, `result` only)

iPhone 15 simulator: 393 × 852 pt, scale 3. The `StaticText` inside the button shows why the innermost rule (§3.3) and retargeting (§9.2) exist: `by.text('Sign in')` matches `n4`, and a tap is checked against `n3`.

```json
{
  "snapshotId": "p3m7tz2a.s-9",
  "capturedAt": "2026-11-27T10:20:11.090Z",
  "platform": "ios",
  "screen": { "width": 393, "height": 852, "scale": 3, "rotation": 0, "orientation": "portrait", "insets": { "top": 59, "right": 0, "bottom": 34, "left": 0 } },
  "nodeCount": 5,
  "truncated": false,
  "root": {
    "id": "n0", "role": "screen", "name": null, "text": null, "value": null, "testId": null,
    "nativeType": "prism.Screen", "bounds": { "x": 0, "y": 0, "width": 393, "height": 852 },
    "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
    "scrollable": false, "password": false, "webContent": false, "context": "native",
    "children": [
      {
        "id": "n1", "role": "application", "name": "Shop", "text": null, "value": null, "testId": null,
        "nativeType": "XCUIElementTypeApplication", "bounds": { "x": 0, "y": 0, "width": 393, "height": 852 },
        "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
        "scrollable": false, "password": false, "webContent": false, "context": "native",
        "raw": { "elementType": 2, "label": "Shop", "source": "app" },
        "children": [
          {
            "id": "n2", "role": "switch", "name": "Remember me", "text": null, "value": null, "testId": "rememberMe",
            "nativeType": "XCUIElementTypeSwitch", "bounds": { "x": 24, "y": 440, "width": 345, "height": 31 },
            "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": true,
            "scrollable": false, "password": false, "webContent": false, "context": "native",
            "raw": { "elementType": 40, "identifier": "rememberMe", "label": "Remember me", "value": "1" },
            "children": []
          },
          {
            "id": "n3", "role": "button", "name": "Sign in", "text": "Sign in", "value": null, "testId": "signInButton",
            "nativeType": "XCUIElementTypeButton", "bounds": { "x": 24, "y": 500, "width": 345, "height": 50 },
            "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
            "scrollable": false, "password": false, "webContent": false, "context": "native",
            "raw": { "elementType": 9, "identifier": "signInButton", "label": "Sign in" },
            "children": [
              {
                "id": "n4", "role": "text", "name": "Sign in", "text": "Sign in", "value": null, "testId": null,
                "nativeType": "XCUIElementTypeStaticText", "bounds": { "x": 160, "y": 514, "width": 73, "height": 22 },
                "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
                "scrollable": false, "password": false, "webContent": false, "context": "native",
                "raw": { "elementType": 48, "label": "Sign in" },
                "children": []
              }
            ]
          }
        ]
      }
    ]
  }
}
```

### 12.4 Two-round-trip path: `element.find`, then `action.tap` with checks

```json
{ "v": "1.0", "id": "r-12", "session": "k7q2xm4p.sess-1", "cmd": "element.find", "timeoutMs": 10000,
  "params": { "locator": { "kind": "role", "role": "button", "name": { "text": "sign in" } }, "ancestors": true, "settle": { "maxWaitMs": 300, "quietMs": 50 } } }
```

```json
{
  "v": "1.0", "id": "r-12", "ok": true,
  "result": {
    "snapshotId": "k7q2xm4p.s-4", "total": 1, "truncated": false, "searched": 6,
    "idle": { "settled": true, "waitedMs": 50 },
    "matches": [
      {
        "node": {
          "id": "n5", "role": "button", "name": "Sign in", "text": "Sign in", "value": null, "testId": "com.example.shop:id/sign_in",
          "nativeType": "android.widget.Button", "bounds": { "x": 16, "y": 500, "width": 328, "height": 48 },
          "visible": true, "onScreen": true, "enabled": true, "focused": false, "selected": false, "checked": null,
          "scrollable": false, "password": false, "webContent": false, "context": "native", "childCount": 0
        },
        "path": [0, 0, 2],
        "siblingCount": 3,
        "ancestors": [
          { "role": "screen", "nativeType": "prism.Screen", "testId": null, "name": null, "index": 0 },
          { "role": "window", "nativeType": "prism.Window", "testId": null, "name": "Shop", "index": 0 },
          { "role": "generic", "nativeType": "android.widget.FrameLayout", "testId": null, "name": null, "index": 0 }
        ]
      }
    ]
  },
  "timing": { "startedAt": "2026-11-27T10:15:05.010Z", "durationMs": 93, "implicitWaitMs": 0 }
}
```

`idle.settled` is true, so the host sends `stableMs: 0` (§9.3).

```json
{ "v": "1.0", "id": "r-13", "session": "k7q2xm4p.sess-1", "cmd": "action.tap",
  "params": { "target": { "node": { "snapshotId": "k7q2xm4p.s-4", "nodeId": "n5" } },
              "checks": { "visible": true, "enabled": true, "onScreen": true, "unobscured": true, "stableMs": 0 } } }
```

```json
{ "v": "1.0", "id": "r-13", "ok": true, "result": { "at": { "x": 180, "y": 524 }, "durationMs": 58 },
  "timing": { "startedAt": "2026-11-27T10:15:05.110Z", "durationMs": 71 } }
```

### 12.5 Error responses

Locator matched nothing:

```json
{
  "v": "1.0", "id": "r-21", "ok": false,
  "error": {
    "code": "element-not-found",
    "message": "No node matched role=button name~\"Log in\" in the native context (6 nodes searched, tree not truncated). Closest: button \"Sign in\" (score 0.71). Check the label, or use by.testId('sign_in').",
    "retryable": true,
    "details": {
      "locator": { "kind": "role", "role": "button", "name": { "text": "Log in" } },
      "found": 0,
      "searched": 6,
      "truncated": false,
      "nearest": [ { "snapshotId": "k7q2xm4p.s-5", "nodeId": "n5", "role": "button", "name": "Sign in", "testId": "com.example.shop:id/sign_in", "score": 0.71 } ]
    }
  },
  "timing": { "startedAt": "2026-11-27T10:15:09.300Z", "durationMs": 38 }
}
```

A recycled row (§7.2):

```json
{
  "v": "1.0", "id": "r-30", "ok": false,
  "error": {
    "code": "stale-node",
    "message": "Node n17 from snapshot k7q2xm4p.s-6 now shows different content (text \"Order #1041\" became \"Order #1057\"), probably a recycled list row. Re-find the element.",
    "retryable": true,
    "details": {
      "expected": { "role": "listitem", "testId": "com.example.shop:id/order_row", "nativeType": "android.widget.LinearLayout", "text": null, "name": "Order #1041" },
      "actual": { "role": "listitem", "testId": "com.example.shop:id/order_row", "nativeType": "android.widget.LinearLayout", "text": null, "name": "Order #1057" }
    }
  },
  "timing": { "startedAt": "2026-11-27T10:15:12.020Z", "durationMs": 9 }
}
```

The host retries the first until the auto-wait timeout, then raises a test failure with this message, the screenshot and the tree. The second sends it straight back to step 1 of §9.3.

### 12.6 `context.list` on a hybrid screen (since 1.1)

The agent lists the one `webview` node of the checkout screen (Android, 411 × 914 DIP at scale 2.625). Its content was pruned, which `context.list` does not care about.

```json
{ "v": "1.1", "id": "r-40", "session": "k7q2xm4p.sess-1", "cmd": "context.list", "params": {} }
```

```json
{
  "v": "1.1", "id": "r-40", "ok": true,
  "result": {
    "snapshotId": "k7q2xm4p.s-31",
    "webviews": [
      { "nodeId": "n14", "snapshotId": "k7q2xm4p.s-31", "bounds": { "x": 0, "y": 80, "width": 411, "height": 786 }, "appId": "com.example.shop", "onScreen": true }
    ]
  },
  "timing": { "startedAt": "2026-12-30T10:00:01.200Z", "durationMs": 21 }
}
```

The host finds `@webview_devtools_remote_4211` in `/proc/net/unix`; `/proc/4211/cmdline` is `com.example.shop`, so the socket belongs to the app (§4.5.1 step 3). `/json/list` on the forwarded socket has one page, `9A3F`, whose `description` is `{"attached":true,"empty":false,"screenX":0,"screenY":210,"width":1079,"height":2063,"visible":true}`. Divided by 2.625 that is `{ x: 0, y: 80, width: 411, height: 785.9 }`, within 1 DIP of the descriptor, so the page becomes context `web:9A3F` with `n14` as its `webview` node (step 5).

### 12.7 Cookie commands (since 1.1, host)

`app.signInWith(api.session)` in the hybrid app of §12.6 stores the API login's cookie in the WebView's store (§4.5.2). The value is shown here; every log, trace and report masks it (§11 rule 10).

```json
{ "v": "1.1", "id": "h-7", "cmd": "cookies.set",
  "params": { "context": "web:9A3F", "cookies": [ { "name": "sid", "value": "s-81f0c2d9a7", "domain": "shop.example.com", "path": "/", "secure": true, "httpOnly": true, "sameSite": "Lax" } ] } }
```

```json
{ "v": "1.1", "id": "h-7", "ok": true, "result": {}, "timing": { "startedAt": "2026-12-30T10:00:01.410Z", "durationMs": 6 } }
```

Reading it back with a URL filter:

```json
{ "v": "1.1", "id": "h-8", "cmd": "cookies.get", "params": { "context": "web:9A3F", "urls": ["https://shop.example.com/account"] } }
```

```json
{
  "v": "1.1", "id": "h-8", "ok": true,
  "result": {
    "cookies": [
      { "name": "sid", "value": "s-81f0c2d9a7", "domain": "shop.example.com", "hostOnly": true, "path": "/", "secure": true, "httpOnly": true, "sameSite": "Lax" }
    ]
  },
  "timing": { "startedAt": "2026-12-30T10:00:01.430Z", "durationMs": 4 }
}
```

Signing out again removes every cookie of the domain and its subdomains:

```json
{ "v": "1.1", "id": "h-9", "cmd": "cookies.clear", "params": { "context": "web:9A3F", "domain": "example.com" } }
```

```json
{ "v": "1.1", "id": "h-9", "ok": true, "result": {}, "timing": { "startedAt": "2026-12-30T10:00:05.020Z", "durationMs": 5 } }
```

A cookie the store refuses fails the whole call and names the cookie and the field, never the value:

```json
{
  "v": "1.1", "id": "h-10", "ok": false,
  "error": {
    "code": "invalid-request",
    "message": "cookies.set stored nothing: cookie \"sid\" for domain \"localhost:3000\" has a port in its domain. Give the host name only (\"localhost\").",
    "retryable": false,
    "details": { "param": "cookies[0].domain", "cookie": { "name": "sid", "domain": "localhost:3000" } }
  },
  "timing": { "startedAt": "2026-12-30T10:00:06.000Z", "durationMs": 1 }
}
```

The same call before the app has shown any WebView fails with `context-not-found` (retryable), and `signInWith` waits for the WebView within its timeout.

### 12.8 A 1.1 host and a 1.0 agent (§5.5)

```json
{
  "v": "1.1", "id": "r-1", "cmd": "hello",
  "params": { "client": { "name": "@prismtest/android", "version": "0.2.0" }, "protocol": { "min": "1.0", "max": "1.1" }, "want": ["find.agent"] }
}
```

```json
{
  "v": "1.0", "id": "r-1", "ok": true,
  "result": {
    "protocol": { "selected": "1.0", "min": "1.0", "max": "1.0" },
    "agent": { "name": "prism-android-agent", "version": "0.1.0", "platform": "android", "instanceId": "k7q2xm4p" },
    "capabilities": ["idle.signal", "idle.noImplicit", "state.focused"],
    "device": { "platform": "android", "osVersion": "14", "apiLevel": 34, "model": "sdk_gphone64_x86_64", "emulator": true, "screen": { "width": 411, "height": 914, "scale": 2.625, "rotation": 0, "orientation": "portrait" } }
  },
  "timing": { "startedAt": "2026-12-30T10:00:00.114Z", "durationMs": 3 }
}
```

The agent answers with `v: "1.0"`, its own selected version. From here on the host sends `v: "1.0"`, ignores `captureAttempts` if the agent sends it, and cannot list WebViews, because a 1.0 agent answers `context.list` with `unsupported` (§5.5). Cookie commands still work, because the host executes them (§4.5.2).

## 13. Decisions and risks

**Decisions recorded in this note** (humans may overturn them in review):

| ID | Decision | Why |
| --- | --- | --- |
| D1 | Actionability checks run **agent-side, one-shot** (`checks` on actions); the host owns the retry loop | Host-side checks need ≥ 4 round trips and extra traversals per action, and Android has no hit-test API that works from outside the app; the 300 ms target is out of reach otherwise |
| D2 | Web `text` = text of direct text-node children; for ARIA **name-from-content** roles (`button`, `link`, `tab`, `menuitem`, `option`, `heading`, `cell`, `row`, `checkbox`, `radio`, `switch`) = full normalised `innerText` | Matches what native platforms report for the same controls (a button's text is its label). Avoids copying the whole page's text into every ancestor, which would bloat snapshots. Ambiguity between a button and its inner `<span>` is settled by the innermost rule (§3.3) |
| D3 | The host's tree is **not merged** by default. Locators search native, then web contexts without merging (HYB-2). A merged tree is built for failure dumps, traces and the inspector (CORE-9, RUN-4), or on request | Merging costs one web-backend round trip per WebView on every resolution, for no benefit to matching |
| D4 | Android token via instrumentation argument | `/proc` is mounted `hidepid` on Android 7+, so other apps cannot read the argument; only `shell`/root can, and those already control the device. The host masks it in logs (§11) |
| D5 | No automatic scroll-search for elements that are not in the tree; explicit `scrollTo`. Elements in the tree but clipped or off-screen (`off-screen` reason, §9.2) are scrolled into view automatically with `element.scrollIntoView` | Unrequested scrolling changes app state and hides real bugs; CORE-4 "scroll into view" is still met |
| D6 | One session per agent; `session.start` while active needs `replace: true` | XCTest and UiAutomation are single-user per process anyway |
| D7 | Actions in web contexts of hybrid apps are resolved and checked through the web backend, then **injected natively** by the agent at converted screen coordinates, with `checks.within` the `webview` node (§4.5) | WIP has no usable input domain, so this is the only approach that works on both platforms; it produces real touches and keeps native alert, keyboard and overlay checks in the path |
| D8 | Retargeting to the nearest actionable ancestor before checks, on all platforms (§9.2) | On iOS the touch on an inner `StaticText` goes to its button (`isHittable` fails on the text); one rule keeps Android, iOS and web consistent |
| D9 | WebView cookies are read and written by the host's web backend through the attached page (`cookies.*`, §4.5.2, §7.5), not by agent commands (proposed in P1-02, needs maintainer sign-off) | Roadmap backlog B-09 assumed agent commands, but an agent runs in its own process and cannot reach the app's `CookieManager` (Android) or `WKHTTPCookieStore` (iOS). CDP and WIP both have cookie methods on the page, so the web backend can |
| D10 | Android WebViews are paired with their DevTools pages by pid and geometry only (§4.5.1), and an ambiguous pair is reported, never guessed (proposed in P1-02, needs maintainer sign-off) | The agent cannot see pids or page URLs, and CDP cannot see accessibility node IDs; bounds are the one fact both sides have. A wrong pair would inject touches into the wrong WebView |

**Risks**

| ID | Risk | Mitigation |
| --- | --- | --- |
| R1 | The iOS runner depends on private XCTest API to switch off quiescence waits and read `hasKeyboardFocus`. Xcode releases can break it | Public-API fallback with `timing.implicitWaitMs` reporting; CI on each Xcode beta; document supported Xcode versions; isolate private calls in one Swift file |
| R2 | iOS needs full app snapshots: `XCUIElementQuery` resolution (so fast paths save serialisation, not traversal), re-resolution by index path, the ancestor `enabled` walk, and the hit test. The iOS find + tap may exceed the 300 ms budget | Measure in P0-10; take **one** app snapshot per command and reuse it for re-resolution, ancestors and the hit test (§9.2), which never uses `isHittable` |
| R3 | iOS hybrid needs a third web backend (WebKit Inspector Protocol + injected role/name script), on the simulator through `webinspectord` | Plan it as a separate phase-2 task for `web-driver-engineer`; reuse the injected accessibility script for the BiDi backend. Real devices (IOS-3) also need the lockdown `com.apple.webinspector` service over usbmux; that is a separate P1 task, not covered by R3 |
| R4 | Android unobscured check misses overlays that have no accessibility node, and (for `within`) overlays that are neither clickable nor focusable | Document; visual diffs and the `system-alert` window check cover the common cases |
| R5 | Locator semantics drift between the TypeScript, Kotlin and Swift implementations | Shared conformance fixtures ([`protocol-fixtures/`](./protocol-fixtures/README.md), §14 Q13) run in all three test suites; core runs them against `findInSnapshot` |

## 14. Resolved questions

Answered by the maintainer on 2026-11-27.

| # | Question | Answer |
| --- | --- | --- |
| Q1 | iOS private XCTest API (R1) | **Accepted**, with the public-API fallback of §9.1 and `timing.implicitWaitMs` reporting. Private calls stay isolated in one Swift file. |
| Q2 | WebKit Inspector Protocol backend (R3) and WebView debugging requirement | **Accepted.** Phase-2 backend (roadmap B-01). Apps under test must set `WKWebView.isInspectable = true` (iOS) and `WebView.setWebContentsDebuggingEnabled(true)` (Android) in test builds; documented as a prerequisite for full hybrid support. |
| Q3 | Device port and package ID | **Accepted:** `io.prismtest.agent` on device port 7100 (matches the `prismtest` npm scope). |
| Q4 | usbmux and loopback on iOS devices | **To verify in P0-10.** If loopback-only binding is not reachable, P0-10 proposes the narrowest alternative for approval. |
| Q5 | Agent-side waiting (`element.find { waitMs }`) | **Not in v1.** Revisit in a later minor version only if measured latency misses the budget (§9.5). |
| Q6 | Multiple displays | **Default display only in v1.** `displayId` selection is a later enhancement. |
| Q7 | iOS headings | **No `heading` role on iOS in v1**; traits stay unread (R1 does not grow). |
| Q8 | Compose roles | **Accept the gaps in v1.** No matching of localised `roleDescription`; toggleable rows may map to `switch`. Documented as a known limitation. |
| Q9 | Role vocabulary | **Accepted as listed** (36 roles). |
| Q10 | iOS animations and caret (VIS-3) | **Best effort**, plus an optional launch argument that apps under test may honour for fully stable screenshots. |
| Q11 | iOS metrics source (PERF-9) | **Host-side sampling (Instruments / `xctrace`)**, evaluated in phase 3. PERF-9 is P1, so this does not block v1. |
| Q12 | Cloud farms without a tunnel | **Use the Appium/WebDriver compatibility fallback**; no remote agent binding. Input to P0-11. |
| Q13 | Conformance fixtures | **Accepted:** shared test vectors in `docs/design/protocol-fixtures/`, run in the Kotlin, Swift and TypeScript suites (R5). |

## 15. Changelog

| Date | Revision | Version | Changes |
| --- | --- | --- | --- |
| 2026-11-27 | 3 | 1.0.0 | Accepted (PR #2) |
| 2026-11-30 | 4 (P0-02a), proposed | 1.0.0, not bumped (see below) | 1. iOS `unobscured` and `within` use a hit test at the action point in the per-action app snapshot, with frames clipped to scrollable ancestors, never `isHittable`; provisional until P0-10 (§9.2). 2. The Android `within` rule counts only clickable or focusable nodes drawn over the WebView, with "drawn after" decided at the lowest common ancestor (§9.2). 3. `checks.within` stays a NodeRef, valid only with point targets (`invalid-request` otherwise). It is revalidated during re-resolution, before any §9.2 check: `stale-*`, `unstable` when the WebView moved, and the new reason `outside-within` (non-retryable, names the point and the WebView bounds) when P is outside it. The host's `context.list` refresh rule covers the three retryable outcomes; `outside-within` fails at once (§7.1, §9.2, §9.3). Adding the reason `outside-within` is a minor addition (§5.1), made under the same draft exemption. 4. The web backend waits for the element's rect to settle before reading it in hybrid actions, with its own budget and a timer fallback when rAF does not fire (§4.5, §9.3). 5. `direction` is the finger's movement for `action.swipe` and the viewport's movement for `action.scroll` and `element.scrollIntoView` (§7.3). 6. Normative capability list, including `locator.native.nspredicate` and `locator.native.classchain` (§5.4, schema `KnownCapability`). 7. `offset` only on `action.tap` and `action.doubleTap`, as the §7.1 table already said; the schema no longer defines it on `longPress`, `clear` and `setValue`, and the table now lists `checks`/`settle` on `setValue`, as the schema already did (§7.1) |
| 2026-11-30 | 5 (P0-02b), proposed | 1.0.0, not bumped (maintainer sign-off, see below) | Requirements: CORE-2, CORE-3, CORE-4, CORE-5, WEB-1, HYB-1. Decisions the maintainer approved on 2026-11-30, from `locator-engine.md` P1–P3, plus review follow-ups. 1. **Innermost rule inside combinators (L3, P1):** applied once, by the owner of a subtree, over the owner's own matches; an `or` owner keeps every match of an operand that holds no text leaf (§3.3.1 rules 1–4). 1a. **Provenance passes through a one-operand `and`, a `within` and a nested `or`** (§3.3.1 rule 5, §3.2), so the `platform` options wrapper and `within` never drop an `or`'s non-text matches, and `or(A, or(B, C))` equals `or(A, B, C)`. *Pending maintainer confirmation:* chosen in review (PR #22) as the option most consistent with the approved rule. 2. **`text` → `name` fallback per pool (L1, L2, P2):** decided before `filter`, over the nodes the leaf may match: the scope's descendants under `within`, the intersection of the other operands' matches under `and` (§3.3.2); agent fast paths may not take the fallback without checking the whole pool (§3.2). 3. **No match on the host API (L4, P3):** `findInSnapshot` and `findElements` return an empty result; `element.find` still answers `element-not-found` (§3.3). 4. **`find` required for `css` and web `xpath`** in every `web:*` context a driver exposes, including hybrid web contexts of the Android and iOS drivers (§3.1, §3.2; `driver-interface.md` §4). 5. **New error code `navigation-failed`** (`navigate` in a `web:*` context, not retryable, `details.url`, `details.errorText`; HTTP errors, downloads and 204/205 responses are not failures) and **new `not-interactable` reason `not-editable`** (`action.type` on a resolved target or focused element that is not a text field, not retryable, checked before the §9.2 list) (§6.3, §7.4, §9.2, §9.3, schema `KnownErrorCode`, `KnownNotInteractableReason`). 5a. **`action.type` without a target while nothing has focus** answers `element-not-found` with `details.focused: null` (retryable), not `not-editable`; an iOS agent without `state.focused` maps XCTest's no-keyboard-focus failure to it instead of checking first; on web, focus is followed into same-origin frames and a content-editable `body` is a text field; heal and `nearest` consumers check `details.focused === null` (§6.3, §7.4, §9.3). *Pending maintainer confirmation:* chosen in review (PR #22). 5b. **Text fields per platform** (§7.4): Android `isEditable()` or an `EditText` class; a read-only field is reason `disabled` with `details.readOnly: true` on Android and web. 6. **URL masking** (§11 rule 9): userinfo and secret query and fragment values (pairs split on `&` and `;`, `sid` as a whole word) become `***` in messages, `details` and logs; path secrets are not masked; core exports `maskUrl`. 7. Clarifications: candidates of a search without a context (§3.3 step 1), `includeWebContent` inherited by every leaf below the locator that sets it, and `searched` (§3.3), Android `:id/` rule in the native context only (§3.1), options on a `platform` node (§3.2), root `path` `[]` (§10.1). 8. Shared conformance fixtures in [`protocol-fixtures/`](./protocol-fixtures/README.md) (§14 Q13), run by core against `findInSnapshot` |
| 2026-12-03 | 5, editorial note (P0-05), pending maintainer confirmation | 1.0.0, not bumped (no wire change) | §6.3: added the **host-only codes** note. Core raises `assertion-failed` (retrying `expect`, `PrismAssertionError`) on the host only; it is not in the §6.3 table, `KnownErrorCode` or the schema, and agents MUST NOT send it. `HOST_ERROR_CODES` in `@prismtest/core` lists such codes, and a sync test keeps them off the wire list. No agent or host-driver change. |
| 2026-12-03 | 6 (P0-20), proposed | 1.0.0, not bumped (see below) | Requirement: AND-1. Licence decision of 2026-11-29 (`android-agent.md` §3 F3, option b). 1. **Android start command (§4.3 step 1):** one APK, `io.prismtest.agent`, and no test APK. The host starts `am instrument -w -e prismPort <devicePort> -e prismToken <token> io.prismtest.agent/io.prismtest.agent.PrismInstrumentation` instead of `io.prismtest.agent.test/androidx.test.runner.AndroidJUnitRunner`. The instrumentation is a plain `android.app.Instrumentation` subclass that targets the agent's own package; the agent ships no JUnit or androidx.test code. Arguments (`prismPort`, `prismToken`, optional `prismIdleTimeoutMs`), the ready line, the port forward, the token rules (§11) and package ID (§14 Q3) are unchanged. 2. **Start failure line (§4.3 step 5):** an agent that cannot start prints `PRISM_AGENT_FAILED <reason>` (never containing the token, and only before the ready line) and ends with `RESULT_CANCELED`; the host fails at once. Stopping is `am force-stop io.prismtest.agent`, as before. 3. **UiAutomator `Configurator` (§9.1):** required only for an agent that uses the UiAutomator library; the agent uses the platform `UiAutomation` directly and no longer depends on UiAutomator |
| 2026-12-08 | 7 (P0-27a), proposed | 1.0.0, not bumped (see below) | Requirements: WEB-1, HYB-2. Clarification, owned by `core-engineer`, made by `web-driver-engineer` with the P0-27a fix. §7.1 **Settle for point targets and frames:** a web backend that injects input itself MUST NOT inject a press (button-down or touch-start) at a point until the browser routes input there to the frame drawn at it (input readiness), with or without `settle`, and MAY move the pointer to the point to test the route; an out-of-process frame that is not taking input yet would get the press in the document holding it. The wait shares `settle.maxWaitMs` with the idle wait, or uses the backend's own budget without `settle`; when it runs out, the action fails with `not-interactable`/`unstable` (retryable, `details.frame: "not-taking-input"`) and no press is injected. Applies to the action point of node and locator targets too. Hybrid contexts (native injection, D7) and agents are unaffected. |
| 2026-12-30 | 8 (P1-02), proposed | **1.1.0** (minor, see below) | Requirements: AND-2, HYB-1, HYB-2, API-8. 1. **`captureAttempts`** (optional Snapshot field, 1 or 2; diagnostics only) and the Android `raw` keys **`layer`** (window nodes) and **`webContentPruned`** (`webview` nodes) are written in (`android-agent.md` §3 F1; §2.1, §2.9). 2. **Only `text` is normalised on the wire**; `name`, `value` and `hint` are sent as the platform reports them, blank `name` and `hint` become `null`, an empty editable `value` stays `""`, and matching normalises both sides (`android-agent.md` §3 F2; §2.2); new conformance fixture `wire-normalisation.json`. 3. **WebView descriptor** defined, with the new optional field `onScreen`, and the **`context.list` result** `{ snapshotId, webviews }` (§2.8, §7.1). 4. **Android WebView attach** (§4.5.1): DevTools sockets from `/proc/net/unix`, pid join through the process name (`appId` or `appId:<suffix>`), pages from `/json/list`, pairing by bounds (and `onScreen` against `visible`) without guessing, `context-not-found` for an unpaired page. 5. **Cookie commands** `cookies.get`, `cookies.set`, `cookies.clear` in `web:*` contexts, executed by the host's web backend (§4.5.2, §7.5, decision D9), with the `Cookie` shape of core's `SessionCookie`; cookie values masked (§11 rule 10). 6. §5.5 lists what each minor version adds; worked examples §12.6–§12.8; the ready line carries the agent's own version (§4.3). 7. The schema gets `Snapshot.captureAttempts`, `WebViewDescriptor`, `ContextListResult`, `Cookie`, `CookieFilterParams` and the `cookies.*` and `context.list` request rules; its `$id` becomes `urn:prismtest:protocol:1.1.0`. Core validates every worked example and fixture against it. 8. Clarifications from the Android agent (P1-27, `android-agent.md` §10), valid for 1.0: a node whose window has left `getWindows()` is `stale-node` even when `refresh()` succeeds (§7.2), and an actionable node, including an Android `raw.clickable` one of any role, is never retargeted (§9.2). 9. The schema gets `KnownAppState` (§7.1 `app.state`, §8 `app.stateChanged`), synced with core's `KNOWN_APP_STATES`. |

**Why revision 4 keeps 1.0.0.** The header still marks 1.0.0 as a draft whose changes before human approval do not bump the version, and no released host or agent implements anything changed here: the P0-09 Android agent answers `checks.within` with `unsupported`, implements none of swipe, scroll, long press, clear or set value, and advertises only `idle.signal`, `idle.noImplicit` and `state.focused`; the iOS runner does not exist yet. Judged by §5.1 alone, items 1 and 2 change the meaning of a check and items 3 and 6 add check outcomes and capability names, so a frozen 1.0.0 would need a bump.

**Why revision 5 keeps 1.0.0.** The maintainer signed off on keeping 1.0.0 on 2026-11-30. Items 4, 5 and 5a are minor additions (§5.1: an error code, a reason and a `details` field are added; web drivers are not agents and do not negotiate a version). Items 1–3 and 1a change which nodes `element.find` returns for combinators holding `text`/`label`, which §5.1 would treat as a change of meaning, but no agent implements them yet: the P0-09 Android agent answers `element.find` and `action.type` with `unsupported` and does not advertise `find.agent`, and the iOS runner does not exist. The only implementation is core's `findInSnapshot`, which already behaves this way. The P0-06 Chromium driver uses interim codes for the two new cases until P0-06a. Items 5b and 6 tighten what drivers report and log without changing any wire shape, and item 7 is clarification only. They are made under the draft exemption of the header.

**Why revision 6 keeps 1.0.0.** The start command is part of the Android transport, not of the versioned `/v1/` API, and §5.1 negotiation happens only after it. No shipped agent or host depends on the old form: the only implementation is the P0-09 spike (agent and `@prismtest/android`, both unreleased), changed in the same pull request. Item 2 adds an output line, item 3 relaxes a rule for a library the agent does not use. They are made under the draft exemption of the header.

**Why revision 7 keeps 1.0.0.** Revision 7 widens what `unstable` means: besides "the target moved" (§9.2) it now also means "the frame under the point does not take input yet", told apart by `details.frame`. No message, field, error code or reason is added: `unstable` and `details` exist, and `details.frame` is an extra field that receivers ignore if unknown (§5.2 rule 1). The rule binds web backends only, which are not agents and do not negotiate a version (§4.5). It is made under the draft exemption of the header.

**Open item: `action.clear` on a node that is not a text field.** Revision 5 does not say what `action.clear` answers for a checkbox or a button. `not-editable` would fit, but it was approved for typing only, so this stays unspecified until the maintainer decides.

**Why revision 8 is 1.1.0.** It adds a command family, a result field, a descriptor field and a result shape (§5.1: minor), so it is versioned even though 1.x is still a draft: agents implementing 1.0 exist (P0-09, P0-10) and keep working (§5.5, §12.8). Nothing is removed or renamed, and no type, unit or default changes. The F2 rule (item 2) and the Android attach steps (item 4) describe what 1.0 agents already do or what only the host does, so they hold for 1.0 too. The `context.list` result shape (item 3) is new: 1.0 listed the descriptor fields but not how the result object holds them, and no agent implements `context.list` yet (the P0-09 agent answers `unsupported`).

**End of the draft period (decided).** The maintainer approved roadmap phase 1 decision D8 on 2026-12-30 (PR #112): protocol 1.x stays a draft during 0.x and is frozen at the Alpha gate. Until then a change that §5.1 would call breaking may still be made without a major bump if no released agent or host depends on it, with the reason recorded here as for revisions 4 to 7; additive changes such as revision 8 bump the minor version. From the Alpha gate on, §5.1 applies to every change. The 1.1.0 additions still need the maintainer's sign-off (roadmap H-7).
