# Prism reference Android app (`io.prismtest.reference`)

The app the Android reference specs (`tests/reference/android`, P1-54) drive: native View screens, Compose screens and a WebView screen, on Android 10 (API 29) and later. It is a test fixture, never published. Task P1-49; requirements AND-1, AND-2, AND-3, CORE-4, CORE-8, HYB-1.

This is a Gradle project, not a pnpm package: the JavaScript tooling (pnpm, ESLint, Vitest) ignores it, except Prettier, which checks the bundled web page.

## Build

Needs JDK 17+ and the Android SDK (`ANDROID_HOME`, or `local.properties` with `sdk.dir`).

```sh
./gradlew :app:lintDebug :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
scripts/install-check.sh app/build/outputs/apk/debug/app-debug.apk   # install, launch, uninstall
```

CI: the `reference-android-app` job in `.github/workflows/ci.yml` runs Lint (warnings are errors), builds the APK, checks its runtime dependencies against an Apache-2.0 allowlist and uploads the APK as the `reference-android-app` artifact. `.github/workflows/android-emulator.yml` installs and launches it on API 29 and API 34 emulators.

## Contract

Test IDs are stable: specs may rely on everything in this section. View IDs appear in UiAutomator as `io.prismtest.reference:id/<id>`. Compose screens set `testTagsAsResourceId`, so each `testTag` appears as the resource-id itself (`compose_form_name`).

### Entry points

| How | Opens |
| --- | --- |
| Launcher, or `am start -n io.prismtest.reference/.MainActivity` | Home |
| `prismref://compose/<route>`, or `.ComposeActivity` with string extra `screen=<route>` | A Compose screen; routes: `home`, `form`, `list`, `carousel`, `long-press`, `drag`, `zoom` |
| `prismref://order/<id>[?api=<base URL>]` | Order screen; with `api`, loads `GET <api>/orders/<id>` |
| `prismref://web[?url=<page>]`, or `.WebViewActivity` with string extra `url` | WebView screen; without a URL, the bundled page `file:///android_asset/web/index.html` |

From the emulator, the host is `10.0.2.2`; cleartext HTTP is allowed to `10.0.2.2`, `localhost` and `127.0.0.1` only (`res/xml/network_security_config.xml`).

### View screens

| Screen | IDs | Behaviour |
| --- | --- | --- |
| Home | `home_title`, `nav_form`, `nav_list`, `nav_long_press`, `nav_permission`, `nav_webview`, `nav_compose`, `crash_button` | Each `nav_*` button opens its screen. `crash_button` throws `IllegalStateException("Prism reference app: crash button pressed")` on the main thread, so the app dies |
| Form | `form_name`, `form_email` (EditText), `form_plan` with `form_plan_basic` (checked) and `form_plan_pro` (RadioButton), `form_newsletter` (Switch), `form_terms` (CheckBox), `form_submit`, `form_error`, `form_result` | Submit with an empty name shows `form_error` "Name is required"; without terms, "Accept the terms to continue". Otherwise `form_result` shows `Submitted: <name> <<email>>, plan <Basic\|Pro>, newsletter <yes\|no>` |
| List | `list` (ListView), `list_selected` | 200 rows `Item 1` to `Item 200` (rows are recycled; find them by text). Tapping one shows `Selected: Item <n>` |
| Long-press menu | `long_press_target`, `long_press_result` | Long press opens a context menu titled "Actions" with `Copy`, `Rename`, `Delete`; choosing one shows `Chose: <item>` |
| Permission | `permission_request`, `permission_status` | Asks for `READ_CONTACTS` (the system dialog). Status: `Contacts permission: not granted`, `granted` or `denied`; already-granted permissions (`pm grant`, `install -g`) show as granted |
| WebView | `webview`, `webview_status` | `webview_status` shows `Loading <url>`, then `Loaded <url>`. Remote debugging is on (`WebView.setWebContentsDebuggingEnabled(true)`), so the page shows up as a `webview_devtools_remote_<pid>` socket |
| Order | `order_title`, `order_status`, `order_body` | `order_title`: `Order <id>`. `order_status`: no `api` → a hint; then `Loading from <api>`, `Loaded` or `Error: <reason>`. `order_body`: one `key: value` line per top-level JSON field |

The bundled WebView page has `data-testid` elements `web-title` ("Bundled page"), `web-name` (input), `web-greet` (button) and `web-result` (`Hello, <name>`, or `Hello, stranger`).

### Compose screens

Every Compose screen shows its title in `compose_title`. Back returns to the Compose home.

| Screen (route) | Tags | Behaviour |
| --- | --- | --- |
| Home (`home`) | `compose_nav_<route>` for each screen below | Opens that screen |
| Form (`form`) | `compose_form_name`, `compose_form_email`, `compose_form_terms`, `compose_form_submit`, `compose_form_result` | Same rules as the View form; success shows `Submitted: <name> <<email>>` |
| List (`list`) | `compose_list` (LazyColumn), `compose_list_item_1` to `compose_list_item_200`, `compose_list_selected` | Rows are composed lazily, so off-screen rows are not in the tree until scrolled to. Tapping a row shows `Selected: Item <n>` |
| Swipe carousel (`carousel`) | `compose_carousel` (HorizontalPager), `compose_carousel_slide_1` to `_5`, `compose_carousel_page` | Swipe left or right; `compose_carousel_page` shows `Page <n> of 5` |
| Long-press menu (`long-press`) | `compose_long_press_target`, `compose_menu_copy`, `compose_menu_rename`, `compose_menu_delete`, `compose_long_press_result` | Long press opens a dropdown menu; choosing shows `Chose: <Copy\|Rename\|Delete>` |
| Drag and drop (`drag`) | `compose_drag_item`, `compose_drop_target`, `compose_drag_status` | Status `Not dropped`, `Dragging` while dragging, then `Dropped` when the item's centre ends inside the target |
| Pinch to zoom (`zoom`) | `compose_zoom_area` (gesture area), `compose_zoom_image` (content description "Zoomable image"), `compose_zoom_scale` | Pinch scales the image between 0.5x and 5x; `compose_zoom_scale` shows `Zoom <scale>x` with two decimals, starting at `Zoom 1.00x` |

Changing an ID or a text in this contract is a breaking change for the reference specs: update them in the same PR.

## Licences

The APK ships AndroidX (Compose, Activity) and what it pulls in: Kotlin standard library, kotlinx-coroutines, kotlinx-serialization-core (through lifecycle 2.11), `org.jetbrains:annotations`, `com.google.guava:listenablefuture`, `org.jspecify:jspecify`, all Apache 2.0. CI fails when any other group reaches the runtime classpath, or when test framework classes reach the APK. The Gradle wrapper is the same as the agent's (Apache 2.0): the official wrapper jar, checked by `validate-wrappers`, running Gradle 9.9.4, whose download the wrapper checks against the pinned official checksum. The app builds with the agent's AGP 9.5.3 (built-in Kotlin) and compileSdk and targetSdk 37.
