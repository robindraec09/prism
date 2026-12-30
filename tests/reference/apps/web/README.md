# Reference web app (P1-48)

Static pages that the web reference specs (`tests/reference/web/`, P1-53), the Firefox parity
tests (P1-22), the docs samples (P1-62) and the Android WebView screen (P1-49) run against. It
covers every phase 1 web scenario: sign-in, orders from the API server, form controls, hover
menu, clicks and gestures, a long scrolling page, drag and drop, waiting, dialogs, tabs and
popups, open and closed shadow DOM, nested cross-origin frames, upload and download
(WEB-1, WEB-2, WEB-4, CORE-4).

Private workspace package `@prismtest/reference-web-app`; never published.

## Running it

```ts
import { startReferenceWebApp } from '@prismtest/reference-web-app';

const app = await startReferenceWebApp(); // free ports, both origins, < 1 s
await session.navigate(app.url('/frames.html')); // origin A
await session.navigate(app.url('/popup-child.html', 'b')); // origin B
await app.close();
```

By hand: `node tests/reference/apps/web/server.mjs [--port-a N] [--port-b N] [--api-origin URL]
[--orders-path PATH]` prints both origins and serves until Ctrl+C.

- **Node built-ins only**, no dependencies. Nothing is loaded from the internet: no CDN, web font,
  analytics or external link; `contract.test.ts` scans every file for absolute URLs, and the
  browser test loads every page with every host but the two origins unresolvable.
- **Two origins.** Origin A is `http://127.0.0.1:<port>`, origin B is `http://localhost:<port>`.
  Different hosts make them different _sites_, so Chromium runs B's frames out of process
  (OOPIFs). B also listens on `::1`, because browsers resolve `localhost` to it too. Every page is
  served on both origins; the `origin` test ID on each page says which one (`A` or `B`).
- **Options** (`startReferenceWebApp(options)`): `portA`, `portB` (default: free ports), `host`
  (listen address, default `127.0.0.1`), `hostnameA`, `hostnameB` (host names in the origins'
  URLs; an Android emulator reaches the host as `10.0.2.2`, so it sets both to that and the
  origins differ by port only), `apiOrigin` and `ordersPath` (see orders below).
- Pages learn the origins from `/config.js` (`window.PRISM_REF`), so the files stay static.
- Each page sets `<html data-ready="true">` when its script has run to the end; a page whose
  script threw never sets it.
- Responses are `Cache-Control: no-store`.

### Test account and endpoints

The sign-in page accepts user `prism`, password `prism-pass` (test data, exported as `TEST_USER`).

| Endpoint                     | What it does                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/sign-in`          | Form or JSON `username`, `password`. 200 `{ user }` and an `HttpOnly` cookie `prism_session`; 401 `{ error }`                      |
| `POST /api/sign-out`         | Ends the session and clears the cookie                                                                                             |
| `GET /api/session`           | 200 `{ user }` or 401                                                                                                              |
| `GET /api/orders`            | Needs the session cookie: 200 `{ orders: [{ id, item, quantity, status }] }`, else 401. `?delay=<ms>`, `?fail=1` (500), `?empty=1` |
| `POST /api/orders`           | JSON or form `item`, `quantity`: 201 with the new order (status `processing`)                                                      |
| `POST /api/upload`           | `multipart/form-data`: 200 `{ files: [{ field, name, size, type }] }`                                                              |
| `GET /download/report.csv`   | `attachment; filename="report.csv"`, the 66 bytes of `REPORT_CSV`                                                                  |
| `GET /download/large.bin`    | `?size=<bytes>` (default 1 MiB, at most 16 MiB) of bytes `0, 1, …, 255, 0, …`                                                      |
| `GET /download/slow.txt`     | Answers after `?ms=<ms>`                                                                                                           |
| `GET /download/unicode.txt`  | Saved as `résumé.txt` (`filename*=UTF-8''…`), with `resume.txt` as the ASCII fallback                                              |
| `GET /files/notes.txt`       | A static file (49 bytes) the download page links with a `download` attribute                                                       |

Delays are capped at 10 s, and `close()` ends any still pending (it also ends open connections).
Request bodies over 16 MiB (`MAX_BYTES`) get 413 `{ error }` and the connection is closed.

**Orders from the API server.** With `apiOrigin` set (the reference API server, P1-47), the
orders page reads `GET <apiOrigin><ordersPath>` (`ordersPath` defaults to `/orders`) with
`credentials: 'include'`, so cookies an API test signed in with reach it (API-8): the API creates
an order, the page shows it. It accepts a bare array, `{ orders: [...] }` or `{ items: [...] }`
of orders with `id` and `item` or `sku`, `quantity` or `qty`, `status` or `state`; treats 401 as
signed out; and passes the page's own `?delay=`, `?fail=1` and `?empty=1` on. The "New order"
form is hidden then: orders are added through the API. The API server must allow both reference
origins with CORS and credentials. Without `apiOrigin`, the page uses this server's
`/api/orders`, which needs the sign-in page.

## `data-testid` contract

The tables below are the contract: the reference specs may rely on every ID listed, and
`contract.test.ts` fails when a page has a test ID that is not listed or a listed ID is missing
from its page. `{n}` and `{id}` stand for a number. **On load** says when an element is there:

- `yes`: rendered when the page has loaded;
- `hidden`: in the document but hidden until something happens;
- `empty`: in the document but empty, so not rendered, until something fills it;
- `later`: added or shown by an action, a timer or a fetch.

The browser test checks the first three in Chromium on both origins.

The IDs `home` (link to `/`) and `origin` (`A` or `B`) are in the header of every top-level page;
the frame pages have `origin` only.

### `index.html`

Links to every page.

| Test ID         | Element                | On load |
| --------------- | ---------------------- | ------- |
| `home`          | Link to `/`            | yes     |
| `origin`        | `A` or `B`             | yes     |
| `nav-sign-in`   | Link to sign-in.html   | yes     |
| `nav-orders`    | Link to orders.html    | yes     |
| `nav-form`      | Link to form.html      | yes     |
| `nav-hover`     | Link to hover.html     | yes     |
| `nav-gestures`  | Link to gestures.html  | yes     |
| `nav-scroll`    | Link to scroll.html    | yes     |
| `nav-drag`      | Link to drag.html      | yes     |
| `nav-wait`      | Link to wait.html      | yes     |
| `nav-dialogs`   | Link to dialogs.html   | yes     |
| `nav-popup`     | Link to popup.html     | yes     |
| `nav-shadow`    | Link to shadow.html    | yes     |
| `nav-frames`    | Link to frames.html    | yes     |
| `nav-upload`    | Link to upload.html    | yes     |
| `nav-download`  | Link to download.html  | yes     |

### `sign-in.html`

Signs in with `/api/sign-in`, then opens `orders.html` (or `?next=`, a page of the same origin).
Empty fields give an error without a request.

| Test ID          | Element                                                     | On load |
| ---------------- | ----------------------------------------------------------- | ------- |
| `home`           | Link to `/`                                                 | yes     |
| `origin`         | `A` or `B`                                                  | yes     |
| `sign-in-form`   | The form (`role=form`, name "Sign in")                      | yes     |
| `username`       | Text field "User name"                                      | yes     |
| `password`       | Password field "Password"                                   | yes     |
| `remember`       | Checkbox "Remember me"                                      | yes     |
| `sign-in`        | Submit button "Sign in"; disabled while the request runs    | yes     |
| `sign-in-error`  | `role=alert`: "Wrong user name or password" or "Enter your user name and password" | hidden |
| `sign-in-status` | `role=status`: "Signing in…", then "Signed in as prism"     | empty  |

### `orders.html`

| Test ID              | Element                                                                    | On load |
| -------------------- | -------------------------------------------------------------------------- | ------- |
| `home`               | Link to `/`                                                                | yes     |
| `origin`             | `A` or `B`                                                                 | yes     |
| `signed-in-user`     | "Signed in as prism" (web app orders only)                                 | later   |
| `sign-out`           | Button "Sign out" (web app orders only), then opens sign-in.html           | later |
| `orders-source`      | "Source: API server" or "Source: web app"                                  | yes     |
| `orders-status`      | `role=status`: "Loading orders…", then "3 orders", "Not signed in", …      | yes     |
| `orders-signed-out`  | "You are not signed in" with a link to sign-in.html                        | later |
| `orders-error`       | `role=alert` with the error                                                | later |
| `orders-empty`       | "No orders yet"                                                            | later |
| `orders-table`       | The table                                                                  | later |
| `orders-list`        | Its body                                                                   | later |
| `order-{id}`         | Row of the order with ID `{id}` (web app orders: 1001, 1002, 1003)         | later   |
| `order-id`           | Cell in a row: the order number                                            | later   |
| `order-item`         | Cell in a row: the item ("Blue mug", "Notebook", "Desk lamp")              | later   |
| `order-quantity`     | Cell in a row: the quantity                                                | later   |
| `order-state`        | Cell in a row: the status ("shipped", "processing", "delivered")           | later   |
| `orders-reload`      | Button "Reload": loads the orders again                                    | yes     |
| `new-order-form`     | Form "New order" (hidden when the orders come from the API server)         | yes     |
| `new-order-item`     | Text field "Item"                                                          | yes     |
| `new-order-quantity` | Number field "Quantity" (1)                                                | yes     |
| `add-order`          | Button "Add order": posts, then reloads the list                           | yes     |

### `form.html`

Submitting shows the values as JSON in `form-result`.

| Test ID          | Element                                                                                                                | On load |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- | ------- |
| `home`           | Link to `/`                                                                                                            | yes     |
| `origin`         | `A` or `B`                                                                                                             | yes     |
| `profile-form`   | The form (`role=form`, name "Profile")                                                                                 | yes     |
| `name`           | Text field "Full name"                                                                                                 | yes     |
| `name-echo`      | Mirrors `name` as it is typed                                                                                          | empty |
| `email`          | Email field "Email"                                                                                                    | yes     |
| `age`            | Number field "Age" (0 to 150)                                                                                          | yes     |
| `bio`            | Text area "About you"                                                                                                  | yes     |
| `bio-count`      | Characters in `bio`                                                                                                    | yes     |
| `country`        | `<select>` "Country": values `de`, `fr`, `jp`, `us` labelled Germany, France, Japan, United States; `xx` "Unavailable" is disabled | yes |
| `toppings`       | Multiple `<select>` "Toppings": `cheese`, `ham`, `mushrooms`, `olives`                                                 | yes     |
| `plan-free`      | Radio "Free" (checked)                                                                                                 | yes     |
| `plan-pro`       | Radio "Pro"                                                                                                            | yes     |
| `newsletter`     | Checkbox "Send me the newsletter"                                                                                      | yes     |
| `volume`         | Range "Volume", 0 to 10, value 5                                                                                       | yes     |
| `date`           | Date field "Date"                                                                                                      | yes     |
| `readonly-field` | Read-only field "Member ID", value `M-0042`                                                                            | yes     |
| `disabled-field` | Disabled field "Locked"                                                                                                | yes     |
| `notes-editable` | `contenteditable` box, `role=textbox`, name "Notes"                                                                    | yes     |
| `keys-input`     | Text field "Shortcut keys"                                                                                             | yes     |
| `key-log`        | Last key pressed in `keys-input`, with modifiers: `Control+a`, `Enter`, …                                              | empty |
| `terms`          | Checkbox "I accept the terms"; enables `submit`                                                                        | yes     |
| `submit`         | Button "Save profile", disabled until `terms` is checked                                                               | yes     |
| `reset`          | Button "Reset"                                                                                                         | yes     |
| `form-result`    | The submitted values as JSON                                                                                           | empty |

### `hover.html`

| Test ID          | Element                                                                       | On load |
| ---------------- | ----------------------------------------------------------------------------- | ------- |
| `home`           | Link to `/`                                                                   | yes     |
| `origin`         | `A` or `B`                                                                    | yes     |
| `menu`           | The menu; hovering it shows `menu-panel` (CSS `:hover` only)                  | yes     |
| `menu-button`    | Button "Products"                                                             | yes     |
| `menu-panel`     | `role=menu` "Products"                                                        | hidden  |
| `menu-item-alpha`| Menu item "Alpha"                                                             | hidden  |
| `menu-item-beta` | Menu item "Beta"                                                              | hidden  |
| `menu-result`    | The chosen item's name                                                        | empty |
| `tooltip-target` | "Hover for help"; shows `tooltip` on `mouseenter`                             | yes     |
| `tooltip`        | `role=tooltip` "Help text shown on hover"                                     | hidden  |
| `hover-count`    | `mouseenter` events on `tooltip-target`                                       | yes     |

### `gestures.html`

| Test ID          | Element                                                                | On load |
| ---------------- | ---------------------------------------------------------------------- | ------- |
| `home`           | Link to `/`                                                            | yes     |
| `origin`         | `A` or `B`                                                             | yes     |
| `click-target`   | Button "Click me"                                                      | yes     |
| `click-count`    | Clicks on `click-target`                                               | yes     |
| `dbl-target`     | "Double-click me"                                                      | yes     |
| `dbl-count`      | `dblclick` events on `dbl-target`                                      | yes     |
| `context-target` | "Right-click or long-press me": `contextmenu` opens `context-menu`     | yes     |
| `context-menu`   | `role=menu` "Context menu"                                             | hidden  |
| `context-copy`   | Its item "Copy"                                                        | hidden  |
| `context-delete` | Its item "Delete"                                                      | hidden  |
| `context-result` | "Menu open", then "Chose Copy" or "Chose Delete"                       | empty |
| `hold-target`    | "Press and hold (600 ms)"                                              | yes     |
| `hold-result`    | "Held" after a press of 600 ms or more, else "Too short"               | empty |
| `wheel-area`     | A box that takes wheel events (the page does not scroll)               | yes     |
| `wheel-delta`    | Sum of the wheel deltas, `x,y`                                         | yes     |

### `scroll.html`

200 sections of 120 px, so the bottom is far below the fold, under a sticky header.

| Test ID          | Element                                                                    | On load |
| ---------------- | -------------------------------------------------------------------------- | ------- |
| `home`           | Link to `/`                                                                | yes     |
| `origin`         | `A` or `B`                                                                 | yes     |
| `sticky-header`  | Sticky bar at the top of the viewport; covers what scrolls under it        | yes     |
| `scroll-position`| `scrollY`, rounded                                                         | yes     |
| `inner-scroller` | A 200 px high scrolling box                                                | yes     |
| `inner-item-{n}` | Its items, 1 to 99                                                         | yes     |
| `inner-target`   | Its last item, button "Inner target"                                       | yes     |
| `inner-result`   | "yes" once `inner-target` was clicked                                      | yes     |
| `h-scroller`     | A horizontally scrolling box                                               | yes     |
| `h-item-{n}`     | Its items, 1 to 29                                                         | yes     |
| `h-target`       | Its last item, button "Far right"                                          | yes     |
| `h-result`       | "yes" once `h-target` was clicked                                          | yes     |
| `lazy-list`      | A scrolling list that adds 20 items each time its end scrolls into view    | yes     |
| `lazy-sentinel`  | Its last row, "Loading more…"                                              | yes     |
| `lazy-item-{n}`  | Its items, 1 to 100                                                        | later   |
| `lazy-end`       | Replaces `lazy-sentinel` once 100 items are loaded: "All loaded"           | later   |
| `lazy-count`     | Items loaded so far                                                        | yes     |
| `sections`       | The 200 sections                                                           | yes     |
| `section-{n}`    | Section `{n}`, 1 to 200                                                    | yes     |
| `bottom-button`  | Button "Bottom button", below the last section                             | yes     |
| `bottom-result`  | "yes" once `bottom-button` was clicked                                     | yes     |

### `drag.html`

| Test ID          | Element                                                                                  | On load |
| ---------------- | ---------------------------------------------------------------------------------------- | ------- |
| `home`           | Link to `/`                                                                              | yes     |
| `origin`         | `A` or `B`                                                                               | yes     |
| `source-zone`    | Where `drag-card` starts; also a drop target                                             | yes     |
| `drag-card`      | HTML5 `draggable` card "Card"                                                            | yes     |
| `drop-zone`      | Drop target "Drop here"                                                                  | yes     |
| `drop-result`    | "dropped" when the card is in `drop-zone`, else "not dropped"                            | yes     |
| `dnd-events`     | List of drag events on the card and `drop-zone`: `dragstart`, `dragenter`, `dragover`, `drop`, `dragend` | empty |
| `slider-track`   | Track of a pointer-driven slider, 300 px wide                                            | yes     |
| `slider-handle`  | Its handle, `role=slider` "Level", follows the pointer while pressed                     | yes     |
| `slider-value`   | The level, 0 to 100                                                                      | yes     |
| `move-area`      | A 320 × 200 px area                                                                      | yes     |
| `movable-box`    | A 50 px box that follows the pointer while pressed                                       | yes     |
| `box-position`   | The box's position in the area, `x,y` (starts at `10,10`)                                | yes     |

### `wait.html`

Each "start" button changes the page after a delay: 1000 ms, or `?delay=<ms>` (at most 10 s).
Clicking any target shows its text in `wait-result`.

| Test ID            | Element                                                                       | On load |
| ------------------ | ----------------------------------------------------------------------------- | ------- |
| `home`             | Link to `/`                                                                   | yes     |
| `origin`           | `A` or `B`                                                                    | yes     |
| `delay-ms`         | The delay in use                                                              | yes     |
| `wait-result`      | `role=status`: text of the last target clicked, "nothing" at first            | yes     |
| `show-later`       | Start: adds `appears-later`                                                   | yes     |
| `appear-slot`      | Where `appears-later` is added                                                | empty |
| `appears-later`    | Button "Late button"                                                          | later   |
| `start-enable`     | Start: enables `enable-later`                                                 | yes     |
| `enable-later`     | Button "Enabled later", disabled until then                                   | yes     |
| `start-move`       | Moves `moving-button` 260 px right over 800 ms (no delay)                     | yes     |
| `moving-button`    | Button "Moving"                                                               | yes     |
| `start-uncover`    | Start: removes `cover-overlay`                                                | yes     |
| `covered-button`   | Button "Covered", under `cover-overlay` until then                            | yes     |
| `cover-overlay`    | The overlay                                                                   | yes     |
| `blocked-button`   | Button "Always covered", under `blocker` for good                             | yes     |
| `blocker`          | An overlay that never goes away                                               | yes     |
| `start-text`       | Start: changes `changing-text` from "Waiting" to "Done"                       | yes     |
| `changing-text`    | "Waiting", then "Done"                                                        | yes     |
| `start-hide`       | Start: hides `hide-later`                                                     | yes     |
| `hide-later`       | "Goes away"                                                                   | yes     |
| `start-count`      | Adds five items to `count-list`, spread over the delay                        | yes     |
| `count-list`       | The list (empty at first)                                                     | empty |
| `start-replace`    | Start: replaces `replaced-button` with a new element ("Generation 2", …)      | yes     |
| `replace-slot`     | Holds `replaced-button`                                                       | yes     |
| `replaced-button`  | Button "Generation 1"                                                         | yes     |
| `invisible-button` | Button with `visibility: hidden`                                              | hidden  |
| `zero-size-button` | Button of zero width and height                                               | hidden  |

### `dialogs.html`

| Test ID                | Element                                                                                   | On load |
| ---------------------- | ----------------------------------------------------------------------------------------- | ------- |
| `home`                 | Link to `/`                                                                               | yes     |
| `origin`               | `A` or `B`                                                                                | yes     |
| `alert-button`         | `alert('Hello from Prism')`, then result "alert closed"                                   | yes     |
| `confirm-button`       | `confirm('Delete the order?')`, then "confirm: true" or "confirm: false"                  | yes     |
| `prompt-button`        | `prompt('Your name?', 'Prism')`, then "prompt: <answer>" or "prompt: null"                | yes     |
| `delayed-alert-button` | `alert('Delayed hello')` 500 ms after the click, then "delayed alert closed"              | yes     |
| `dialog-result`        | `role=status`: the last result, "none" at first                                           | yes     |
| `dialog-log`           | Every result, in order                                                                    | empty |
| `beforeunload-toggle`  | Checkbox "Ask before leaving": arms a `beforeunload` handler                              | yes     |
| `leave-link`           | Link to index.html                                                                        | yes     |
| `alert-on-load-link`   | Opens `dialogs.html?alertOnLoad=1`, which shows `alert('Alert while loading')` before its load event, then "load alert closed" | yes |

### `popup.html`

| Test ID                   | Element                                                                       | On load |
| ------------------------- | ----------------------------------------------------------------------------- | ------- |
| `home`                    | Link to `/`                                                                   | yes     |
| `origin`                  | `A` or `B`                                                                    | yes     |
| `open-popup`              | `window.open` of popup-child.html (`via=window.open`) in a popup window       | yes     |
| `open-tab-link`           | `target=_blank` link to popup-child.html (`via=link`)                         | yes     |
| `open-noopener-link`      | `target=_blank rel=noopener` link (`via=noopener`; the child has no opener)   | yes     |
| `open-cross-origin-popup` | `window.open` of popup-child.html on the other origin (`via=cross-origin`)    | yes     |
| `open-delayed-popup`      | `window.open` 500 ms after the click (`via=delayed`)                          | yes     |
| `close-popup`             | Closes the last popup it opened                                               | yes     |
| `popup-state`             | `role=status`: "none", "open", "blocked" or "closed"                          | yes     |
| `popup-messages`          | Messages popups sent with `postMessage`, as `<origin>: <message>`             | empty |

### `popup-child.html`

| Test ID          | Element                                                                    | On load |
| ---------------- | -------------------------------------------------------------------------- | ------- |
| `home`           | Link to `/`                                                                | yes     |
| `origin`         | `A` or `B`                                                                 | yes     |
| `child-via`      | The `via` query parameter, or "direct"                                     | yes     |
| `child-opener`   | "yes" or "no": whether `window.opener` is set                              | yes     |
| `child-message`  | Text field "Message", "hello from the popup"                               | yes     |
| `send-to-opener` | Posts `<origin>: <message>` to the opener                                  | yes     |
| `close-self`     | `window.close()`                                                           | yes     |
| `child-status`   | "Sent" or "No opener"                                                      | empty  |

### `shadow.html`

Custom elements with open and closed shadow roots, an open root inside a closed one, a slotted
light-DOM button and declarative (`<template shadowrootmode>`) roots. Each root has a heading,
a text, an input and a button whose `id` is `<kind>-input` and `<kind>-btn`, for css.

| Test ID               | Element                                                                       | On load |
| --------------------- | ----------------------------------------------------------------------------- | ------- |
| `home`                | Link to `/`                                                                   | yes     |
| `origin`              | `A` or `B`                                                                    | yes     |
| `shadow-result`       | `role=status`: the last action, "none" at first                               | yes     |
| `light-button`        | Light DOM button "Light DOM button" (`#light-btn`)                            | yes     |
| `open-host`           | `<prism-open-card>`, open root                                                | yes     |
| `open-shadow-text`    | In it: "Inside the open shadow root"                                          | yes     |
| `open-shadow-input`   | In it: text field "Open input" (`#open-input`)                                | yes     |
| `open-shadow-button`  | In it: button "Open shadow button" (`#open-btn`)                              | yes     |
| `slotted-button`      | Light DOM button "Slotted button", slotted into the open root                 | yes     |
| `closed-host`         | `<prism-closed-card>`, closed root                                            | yes     |
| `closed-shadow-text`  | In it: "Inside the closed shadow root"                                        | yes     |
| `closed-shadow-input` | In it: text field "Closed input" (`#closed-input`)                            | yes     |
| `closed-shadow-button`| In it: button "Closed shadow button" (`#closed-btn`)                          | yes     |
| `nested-host`         | In the closed root: a `<prism-open-card>` with an open root                   | yes     |
| `nested-shadow-text`  | In that: "Inside the nested shadow root"                                      | yes     |
| `nested-shadow-input` | In that: text field "Nested input" (`#nested-input`)                          | yes     |
| `nested-shadow-button`| In that: button "Nested shadow button" (`#nested-btn`)                        | yes     |
| `dsd-host`            | Host of a declarative open root                                               | yes     |
| `dsd-button`          | In it: button "Declarative shadow button" (`#dsd-btn`)                        | yes     |
| `dsd-closed-host`     | Host of a declarative closed root                                             | yes     |
| `dsd-closed-button`   | In it: button "Declarative closed button" (`#dsd-closed-btn`)                 | yes     |

### `frames.html`

Three levels: this page (level 1), a frame on the other origin (level 2) and, inside that, a
frame on this page's origin again (level 3), so each frame is cross-origin to its parent. Every
level has a "Press" button with the test ID `press` at the top left of its document and counts
its own presses; every press is also reported to this page's `frame-log`, so a press meant for
an inner frame that lands in a parent shows up. Loaded on origin A, level 2 is an OOPIF in
Chromium.

The chain has two sites (A → B → A), not three: level 3 is an out-of-process frame inside an
out-of-process frame, but on its grandparent's site. A third site needs a third host name that
resolves to this machine everywhere the app runs, and there is none: `[::1]` is missing where IPv6
is off, `127.0.0.2` is not a loopback address on macOS, and an emulator only reaches `10.0.2.2`.
A third _port_ would add an origin but not a site, so it would not change how the browser splits
the frames.

| Test ID              | Element                                                                       | On load |
| -------------------- | ----------------------------------------------------------------------------- | ------- |
| `home`               | Link to `/`                                                                   | yes     |
| `origin`             | `A` or `B`                                                                    | yes     |
| `press`              | Button "Press" of level 1                                                     | yes     |
| `frame-level`        | "1"                                                                           | yes     |
| `press-count`        | Presses of level 1's button                                                   | yes     |
| `frame-log`          | One line per press at any level: `level <n> pressed (origin <A or B>)`        | empty |
| `detach-frame`       | Removes `cross-origin-frame`. `?detachAfter=<ms>` removes it on a timer       | yes     |
| `reload-frames`      | Loads both frames again                                                       | yes     |
| `same-origin-frame`  | `<iframe>` "Same-origin frame": frames/child.html on this origin              | yes     |
| `cross-origin-frame` | `<iframe>` "Cross-origin frame": frames/level-2.html on the other origin      | yes     |
| `srcdoc-frame`       | `<iframe srcdoc>` "srcdoc frame"                                              | yes     |
| `srcdoc-button`      | In it: button "srcdoc button", says "Pressed" once pressed                    | later   |

### `frames/level-2.html`

| Test ID       | Element                                                         | On load |
| ------------- | --------------------------------------------------------------- | ------- |
| `origin`      | `A` or `B`                                                      | yes     |
| `press`       | Button "Press" of level 2                                       | yes     |
| `frame-level` | "2"                                                             | yes     |
| `press-count` | Presses of level 2's button                                     | yes     |
| `frame-input` | Text field "Level 2 input"                                      | yes     |
| `inner-frame` | `<iframe>` "Level 3 frame": frames/level-3.html on the other origin | yes |

### `frames/level-3.html`

| Test ID       | Element                         | On load |
| ------------- | ------------------------------- | ------- |
| `origin`      | `A` or `B`                      | yes     |
| `press`       | Button "Press" of level 3       | yes     |
| `frame-level` | "3"                             | yes     |
| `press-count` | Presses of level 3's button     | yes     |
| `frame-input` | Text field "Level 3 input"      | yes     |
| `frame-echo`  | Mirrors `frame-input`           | empty |

### `frames/child.html`

| Test ID        | Element                         | On load |
| -------------- | ------------------------------- | ------- |
| `origin`       | `A` or `B`                      | yes     |
| `child-button` | Button "Child button"           | yes     |
| `child-count`  | Presses of `child-button`       | yes     |

### `upload.html`

Each selected file is listed as `<input test ID>: <name> (<size> bytes)`; "Upload" posts the
form to `/api/upload` and lists what the server received as `<field>: <name> (<size> bytes)`.

| Test ID             | Element                                                                    | On load |
| ------------------- | -------------------------------------------------------------------------- | ------- |
| `home`              | Link to `/`                                                                | yes     |
| `origin`            | `A` or `B`                                                                 | yes     |
| `upload-form`       | The form (`role=form`, name "Upload")                                      | yes     |
| `single-file`       | File input "One file" (field `single`)                                     | yes     |
| `multi-file`        | File input "Several files", `multiple` (field `several`)                   | yes     |
| `image-file`        | File input "PNG images only", `accept="image/png"` (field `image`)         | yes     |
| `hidden-file-label` | Label "Choose a document" styled as a button, for `hidden-file`            | yes     |
| `hidden-file`       | File input with `hidden` (field `hidden`), reached through its label       | hidden  |
| `upload-submit`     | Button "Upload"                                                            | yes     |
| `upload-clear`      | Button "Clear" (form reset)                                                | yes     |
| `file-list`         | The selected files                                                         | empty |
| `file-entry`        | One selected file                                                          | later   |
| `upload-result`     | The files the server received                                              | empty |
| `uploaded-entry`    | One received file                                                          | later   |
| `upload-status`     | `role=status`: "Uploading…", "Uploaded 2 files", "Upload failed: …"        | empty  |

### `download.html`

| Test ID              | Element                                                                       | On load |
| -------------------- | ----------------------------------------------------------------------------- | ------- |
| `home`               | Link to `/`                                                                   | yes     |
| `origin`             | `A` or `B`                                                                    | yes     |
| `download-report`    | Link to `/download/report.csv`: `report.csv`, 66 bytes                        | yes     |
| `download-notes`     | Link with `download="notes.txt"` to `/files/notes.txt`: `notes.txt`, 49 bytes | yes     |
| `download-large`     | Link to `/download/large.bin?size=1048576`: `large.bin`, 1048576 bytes        | yes     |
| `download-slow`      | Link to `/download/slow.txt?ms=1500`: `slow.txt`, 35 bytes, after 1.5 s       | yes     |
| `download-unicode`   | Link to `/download/unicode.txt`: `résumé.txt`, 15 bytes                       | yes     |
| `download-generated` | Button: a page-made `Blob` saved as `generated.json`, 31 bytes                | yes     |

## Tests

- `server.test.ts`: start and stop, every page on both origins, the endpoints, path checks.
- `contract.test.ts`: the tables above against the pages, both ways; no absolute URL in any file.
- `browser.integration.test.ts`: loads every page on both origins in Chromium with every other
  host unresolvable, and checks the **On load** column of every ID but the `later` ones. Skipped
  without a browser, except in CI.
