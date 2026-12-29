// Normalised UI tree for iOS (docs/design/protocol.md §2). The XCTest side converts an
// `XCUIElementSnapshot` into `ElementInfo`; everything here is plain Foundation, so it is
// unit-tested with `swift test` on macOS.

import Foundation

/// A rectangle in points (DIP, §2.6).
public struct Rect: Equatable {
  public var x: Double
  public var y: Double
  public var width: Double
  public var height: Double

  public init(x: Double, y: Double, width: Double, height: Double) {
    // XCTest reports infinite or NaN frames for some off-screen elements; JSON cannot hold them.
    self.x = x.isFinite ? x : 0
    self.y = y.isFinite ? y : 0
    self.width = width.isFinite ? width : 0
    self.height = height.isFinite ? height : 0
  }

  public var isEmpty: Bool { width <= 0 || height <= 0 }

  public func intersects(_ o: Rect) -> Bool {
    !isEmpty && !o.isEmpty && x < o.x + o.width && o.x < x + width && y < o.y + o.height
      && o.y < y + height
  }

  public func contains(x px: Double, y py: Double) -> Bool {
    px >= x && px < x + width && py >= y && py < y + height
  }

  public var json: JSONObject { ["x": x, "y": y, "width": width, "height": height] }
}

/// One element of an XCTest snapshot, reduced to what the tree needs (§2.5, §2.9).
public struct ElementInfo {
  /// `XCUIElement.ElementType.rawValue`.
  public var elementType: Int
  public var identifier: String
  public var label: String
  /// `value`, stringified. `nil` when XCTest reports none.
  public var value: String?
  public var placeholderValue: String?
  public var frame: Rect
  public var enabled: Bool
  public var selected: Bool
  public var children: [ElementInfo]

  public init(
    elementType: Int, identifier: String = "", label: String = "", value: String? = nil,
    placeholderValue: String? = nil, frame: Rect, enabled: Bool = true, selected: Bool = false,
    children: [ElementInfo] = []
  ) {
    self.elementType = elementType
    self.identifier = identifier
    self.label = label
    self.value = value
    self.placeholderValue = placeholderValue
    self.frame = frame
    self.enabled = enabled
    self.selected = selected
    self.children = children
  }
}

/// `screen` of a snapshot (§2.1).
public struct ScreenInfo {
  public var width: Double
  public var height: Double
  public var scale: Double
  /// Degrees the UI is rotated clockwise from the natural orientation: 0, 90, 180 or 270.
  public var rotation: Int

  public init(width: Double, height: Double, scale: Double, rotation: Int) {
    self.width = width
    self.height = height
    self.scale = scale
    self.rotation = rotation
  }

  public var bounds: Rect { Rect(x: 0, y: 0, width: width, height: height) }

  public var json: JSONObject {
    [
      "width": width, "height": height, "scale": scale, "rotation": rotation,
      "orientation": width > height ? "landscape" : "portrait",
    ]
  }
}

/// Interface orientation (`UIInterfaceOrientation` raw value) to `rotation` (§2.1): degrees the
/// UI is drawn rotated clockwise from the device's natural orientation.
public func rotationFor(interfaceOrientation o: Int) -> Int {
  switch o {
  case 2: return 180  // portraitUpsideDown
  case 3: return 90  // landscapeRight
  case 4: return 270  // landscapeLeft
  default: return 0
  }
}

/// Converts a point in interface coordinates (what the tree and the host use, §2.6) to the
/// device's portrait coordinates, which XCTest's synthesised events take whatever interface
/// orientation the event record names (measured in P0-10, docs/design/ios-runner.md §6).
/// `width`/`height` are the interface's screen size.
public func interfaceToDevicePoint(
  x: Double, y: Double, interfaceOrientation o: Int, width: Double, height: Double
) -> (x: Double, y: Double) {
  let portraitWidth = Swift.min(width, height)
  let portraitHeight = Swift.max(width, height)
  switch o {
  case 2: return (portraitWidth - x, portraitHeight - y)
  case 3: return (portraitWidth - y, x)
  case 4: return (y, portraitHeight - x)
  default: return (x, y)
  }
}

/// `XCUIElement.ElementType` names by raw value (Xcode 14+; stable since iOS 9).
public enum ElementType {
  public static let names: [String] = [
    "Any", "Other", "Application", "Group", "Window", "Sheet", "Drawer", "Alert", "Dialog",
    "Button", "RadioButton", "RadioGroup", "CheckBox", "DisclosureTriangle", "PopUpButton",
    "ComboBox", "MenuButton", "ToolbarButton", "Popover", "Keyboard", "Key", "NavigationBar",
    "TabBar", "TabGroup", "Toolbar", "StatusBar", "Table", "TableRow", "TableColumn", "Outline",
    "OutlineRow", "Browser", "CollectionView", "Slider", "PageIndicator", "ProgressIndicator",
    "ActivityIndicator", "SegmentedControl", "Picker", "PickerWheel", "Switch", "Toggle", "Link",
    "Image", "Icon", "SearchField", "ScrollView", "ScrollBar", "StaticText", "TextField",
    "SecureTextField", "DatePicker", "TextView", "Menu", "MenuItem", "MenuBar", "MenuBarItem",
    "Map", "WebView", "IncrementArrow", "DecrementArrow", "Timeline", "RatingIndicator",
    "ValueIndicator", "SplitGroup", "Splitter", "RelevanceIndicator", "ColorWell", "HelpTag",
    "Matte", "DockItem", "Ruler", "RulerMarker", "Grid", "LevelIndicator", "Cell", "LayoutArea",
    "LayoutItem", "Handle", "Stepper", "Tab", "TouchBar", "StatusItem",
  ]

  public static let application = 2
  public static let window = 4
  public static let sheet = 5
  public static let alert = 7
  public static let dialog = 8
  public static let button = 9
  public static let radioButton = 10
  public static let checkBox = 12
  public static let popover = 18
  public static let keyboard = 19
  public static let key = 20
  public static let navigationBar = 21
  public static let tabBar = 22
  public static let toolbar = 24
  public static let table = 26
  public static let tableRow = 27
  public static let outline = 29
  public static let outlineRow = 30
  public static let collectionView = 32
  public static let slider = 33
  public static let progressIndicator = 35
  public static let activityIndicator = 36
  public static let segmentedControl = 37
  public static let picker = 38
  public static let pickerWheel = 39
  public static let `switch` = 40
  public static let toggle = 41
  public static let link = 42
  public static let image = 43
  public static let icon = 44
  public static let searchField = 45
  public static let scrollView = 46
  public static let staticText = 48
  public static let textField = 49
  public static let secureTextField = 50
  public static let datePicker = 51
  public static let textView = 52
  public static let menu = 53
  public static let menuItem = 54
  public static let webView = 58
  public static let cell = 75
  public static let stepper = 79

  /// `XCUIElementTypeButton` for 9; `XCUIElementTypeUnknown<n>` outside the table.
  public static func nativeType(_ raw: Int) -> String {
    raw >= 0 && raw < names.count ? "XCUIElementType\(names[raw])" : "XCUIElementTypeUnknown\(raw)"
  }
}

/// Role mapping for iOS (§2.3, §2.4).
public enum RoleMapper {
  public static func role(type t: Int, parentType: Int?, parentRole: String?) -> String {
    let base: String
    switch t {
    case ElementType.application: base = "application"
    case ElementType.window: base = "window"
    case ElementType.button:
      base =
        (parentType == ElementType.tabBar || parentType == ElementType.segmentedControl)
        ? "tab" : "button"
    case ElementType.link: base = "link"
    case ElementType.staticText: base = "text"
    case ElementType.textField, ElementType.textView, ElementType.secureTextField: base = "textbox"
    case ElementType.searchField: base = "searchbox"
    case ElementType.switch, ElementType.toggle: base = "switch"
    case ElementType.checkBox: base = "checkbox"
    case ElementType.radioButton: base = "radio"
    case ElementType.slider: base = "slider"
    case ElementType.stepper, ElementType.pickerWheel: base = "spinbutton"
    case ElementType.picker, ElementType.datePicker: base = "group"
    case ElementType.progressIndicator, ElementType.activityIndicator: base = "progressbar"
    case ElementType.image, ElementType.icon: base = "image"
    case ElementType.table, ElementType.collectionView, ElementType.outline: base = "list"
    case ElementType.cell: base = "listitem"
    case ElementType.tabBar, ElementType.segmentedControl: base = "tablist"
    case ElementType.navigationBar, ElementType.toolbar: base = "toolbar"
    case ElementType.alert: base = "alert"
    case ElementType.sheet, ElementType.dialog, ElementType.popover: base = "dialog"
    case ElementType.menu: base = "menu"
    case ElementType.menuItem: base = "menuitem"
    case ElementType.keyboard: base = "keyboard"
    case ElementType.key: base = "button"
    case ElementType.webView: base = "webview"
    default: base = "generic"
    }
    // Context rule (§2.3): a direct child of a list whose role would be generic is a listitem.
    if base == "generic" && parentRole == "list" { return "listitem" }
    return base
  }

  /// Types whose `label` is also their rendered text (§2.5).
  public static func labelIsText(_ t: Int) -> Bool {
    t == ElementType.staticText || t == ElementType.button || t == ElementType.link
      || t == ElementType.menuItem
  }

  /// `scrollable` (§2.5).
  public static func isScrollable(_ t: Int) -> Bool {
    t == ElementType.scrollView || t == ElementType.table || t == ElementType.collectionView
      || t == ElementType.textView
  }

  public static func isEditable(_ t: Int) -> Bool {
    t == ElementType.textField || t == ElementType.secureTextField || t == ElementType.textView
      || t == ElementType.searchField
  }
}

/// Text normalisation (§3.4) for the `text` field: NFC, zero-width characters removed, white
/// space collapsed to single spaces and trimmed.
public func normaliseText(_ s: String) -> String {
  let nfc = s.precomposedStringWithCanonicalMapping
  var out = ""
  out.reserveCapacity(nfc.count)
  var pendingSpace = false
  for scalar in nfc.unicodeScalars {
    switch scalar.value {
    case 0x200B, 0x2060, 0xFEFF: continue
    default: break
    }
    if scalar.properties.isWhitespace {
      pendingSpace = true
      continue
    }
    if pendingSpace && !out.isEmpty { out.append(" ") }
    pendingSpace = false
    out.unicodeScalars.append(scalar)
  }
  return out
}

/// Options of `tree.get` (§7.1) that the spike implements.
public struct TreeOptions {
  public var maxDepth: Int?
  public var maxNodes: Int
  public var visibleOnly: Bool
  public var includeRaw: Bool
  public var pruneWebContent: Bool

  public init(
    maxDepth: Int? = nil, maxNodes: Int = 5000, visibleOnly: Bool = false,
    includeRaw: Bool = true, pruneWebContent: Bool = true
  ) {
    self.maxDepth = maxDepth
    self.maxNodes = maxNodes
    self.visibleOnly = visibleOnly
    self.includeRaw = includeRaw
    self.pruneWebContent = pruneWebContent
  }
}

/// Builds the normalised tree: a synthetic `screen` root whose child is the application (§2.7).
/// Children keep XCTest's snapshot order, which the provisional hit test (§9.2) relies on.
public struct TreeBuilder {
  public let screen: ScreenInfo
  public let options: TreeOptions
  /// `raw.source` of the application node.
  public let source: String
  private var nextId = 0
  public private(set) var nodeCount = 0
  public private(set) var truncated = false

  public init(screen: ScreenInfo, options: TreeOptions, source: String = "app") {
    self.screen = screen
    self.options = options
    self.source = source
  }

  /// Returns the root `screen` node.
  public mutating func build(app: ElementInfo) -> JSONObject {
    nextId = 0
    nodeCount = 0
    truncated = false
    var root = baseNode(
      id: takeId(), role: "screen", nativeType: "prism.Screen", frame: screen.bounds)
    nodeCount += 1
    var children: [JSONObject] = []
    if let maxDepth = options.maxDepth, maxDepth < 1 {
      truncated = true
    } else if let appNode = node(
      app, depth: 1, parentType: nil, parentRole: nil, inWebView: false, isAppRoot: true)
    {
      children.append(appNode)
    }
    root["children"] = children
    return root
  }

  private mutating func takeId() -> String {
    defer { nextId += 1 }
    return "n\(nextId)"
  }

  private func baseNode(id: String, role: String, nativeType: String, frame: Rect) -> JSONObject {
    [
      "id": id, "role": role, "name": NSNull(), "text": NSNull(), "value": NSNull(),
      "testId": NSNull(), "nativeType": nativeType, "bounds": frame.json,
      "visible": !frame.isEmpty, "onScreen": frame.intersects(screen.bounds), "enabled": true,
      "focused": false, "selected": false, "checked": NSNull(), "scrollable": false,
      "password": false, "webContent": false, "context": "native",
    ]
  }

  private mutating func node(
    _ e: ElementInfo, depth: Int, parentType: Int?, parentRole: String?, inWebView: Bool,
    isAppRoot: Bool
  ) -> JSONObject? {
    let visible = !e.frame.isEmpty
    if options.visibleOnly && !visible { return nil }
    if nodeCount >= options.maxNodes {
      truncated = true
      return nil
    }
    let t = e.elementType
    let role = RoleMapper.role(type: t, parentType: parentType, parentRole: parentRole)
    let password = t == ElementType.secureTextField
    let isSwitch = t == ElementType.switch || t == ElementType.toggle

    var n = baseNode(id: takeId(), role: role, nativeType: ElementType.nativeType(t), frame: e.frame)
    nodeCount += 1
    let label = e.label.isEmpty ? nil : e.label
    n["name"] = orNull(label)
    if RoleMapper.labelIsText(t), let label = label {
      let text = normaliseText(label)
      n["text"] = text.isEmpty ? (NSNull() as Any) : (text as Any)
    }
    if !password && !isSwitch, let v = e.value {
      if !v.isEmpty || RoleMapper.isEditable(t) { n["value"] = v }
    }
    if let p = e.placeholderValue, !p.isEmpty { n["hint"] = p }
    if !e.identifier.isEmpty { n["testId"] = e.identifier }
    n["enabled"] = e.enabled
    n["selected"] = e.selected
    if isSwitch {
      switch e.value {
      case "1"?, "true"?: n["checked"] = true
      case "0"?, "false"?: n["checked"] = false
      default: break
      }
    }
    n["scrollable"] = RoleMapper.isScrollable(t)
    n["password"] = password
    n["webContent"] = inWebView
    if options.includeRaw {
      var raw: JSONObject = ["elementType": t, "frame": e.frame.json]
      if !e.identifier.isEmpty { raw["identifier"] = e.identifier }
      if let label = label { raw["label"] = label }
      if !password, let v = e.value { raw["value"] = v }
      if let p = e.placeholderValue, !p.isEmpty { raw["placeholderValue"] = p }
      if isAppRoot { raw["source"] = source }
      n["raw"] = raw
    }

    var children: [JSONObject] = []
    let isWebView = t == ElementType.webView
    if isWebView && options.pruneWebContent && !e.children.isEmpty {
      if options.includeRaw, var raw = n["raw"] as? JSONObject {
        raw["webContentPruned"] = true
        n["raw"] = raw
      }
    } else if let maxDepth = options.maxDepth, depth >= maxDepth, !e.children.isEmpty {
      truncated = true
    } else {
      for c in e.children {
        if let child = node(
          c, depth: depth + 1, parentType: t, parentRole: role, inWebView: inWebView || isWebView,
          isAppRoot: false)
        {
          children.append(child)
        }
      }
    }
    n["children"] = children
    return n
  }
}
