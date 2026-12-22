// Screens of the fixture app. Every view a probe can hit carries an accessibilityIdentifier, so
// the touch recorder (AppDelegate.swift) and the runner's tree name the same things.
//
//   basic      button, counter, a 40-row table and a corner button (latency, taps)
//   landscape  `basic`, with the app locked to landscape right (rotation and tap coordinates)
//   landscapeLeft  `basic`, locked to landscape left
//   navbar     translucent navigation bar over a scrolled button
//   tabbar     translucent tab bar over a scrolled button
//   sheet      medium-detent page sheet over two buttons
//   overlap    two pairs of overlapping sibling buttons, front drawn last
//   reorder    an overlapping pair whose container reverses accessibilityElements
//   overlay    a button under an unlabelled view that takes the touch

import UIKit

enum Scenarios {
  static func make(_ name: String) -> UIViewController {
    switch name {
    case "navbar":
      let nav = UINavigationController(rootViewController: NavContentController())
      let a = UINavigationBarAppearance()
      a.configureWithDefaultBackground()
      nav.navigationBar.standardAppearance = a
      nav.navigationBar.scrollEdgeAppearance = a
      nav.navigationBar.compactAppearance = a
      nav.navigationBar.isTranslucent = true
      nav.navigationBar.accessibilityIdentifier = "fixture.navbar"
      return nav
    case "tabbar":
      let tabs = UITabBarController()
      let first = TabContentController()
      first.tabBarItem = UITabBarItem(title: "First", image: nil, tag: 0)
      let second = UIViewController()
      second.view.backgroundColor = .systemBackground
      second.tabBarItem = UITabBarItem(title: "Second", image: nil, tag: 1)
      tabs.viewControllers = [first, second]
      let a = UITabBarAppearance()
      a.configureWithDefaultBackground()
      tabs.tabBar.standardAppearance = a
      tabs.tabBar.scrollEdgeAppearance = a
      tabs.tabBar.isTranslucent = true
      tabs.tabBar.accessibilityIdentifier = "fixture.tabbar"
      return tabs
    case "sheet": return SheetHostController()
    case "overlap": return OverlapController(reorder: false)
    case "reorder": return OverlapController(reorder: true)
    case "overlay": return OverlayController()
    default: return BasicController()
    }
  }

  static func button(_ title: String, id: String, color: UIColor) -> UIButton {
    let b = UIButton(type: .system)
    b.setTitle(title, for: .normal)
    b.accessibilityIdentifier = id
    b.backgroundColor = color
    b.setTitleColor(.black, for: .normal)
    return b
  }
}

final class BasicController: UIViewController, UITableViewDataSource {
  private let tapMe = Scenarios.button("Tap me", id: "fixture.tapMe", color: .systemYellow)
  private let corner = Scenarios.button("Corner", id: "fixture.corner", color: .systemTeal)
  private let count = UILabel()
  private let table = UITableView(frame: .zero, style: .plain)
  private var taps = 0

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    count.text = "count:0"
    count.accessibilityIdentifier = "fixture.count"
    tapMe.addTarget(self, action: #selector(tapped), for: .touchUpInside)
    table.accessibilityIdentifier = "fixture.list"
    table.dataSource = self
    table.register(UITableViewCell.self, forCellReuseIdentifier: "row")
    [tapMe, count, table, corner].forEach { view.addSubview($0) }
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let s = view.safeAreaInsets
    let w = view.bounds.width
    let h = view.bounds.height
    tapMe.frame = CGRect(x: 16 + s.left, y: s.top + 24, width: 160, height: 50)
    count.frame = CGRect(x: 190 + s.left, y: s.top + 24, width: 160, height: 50)
    table.frame = CGRect(
      x: s.left, y: s.top + 90, width: w - s.left - s.right,
      height: max(0, h - s.top - s.bottom - 170))
    corner.frame = CGRect(x: w - s.right - 156, y: h - s.bottom - 66, width: 140, height: 50)
  }

  @objc private func tapped() {
    taps += 1
    count.text = "count:\(taps)"
  }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { 40 }

  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let c = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
    var content = c.defaultContentConfiguration()
    content.text = "Row \(indexPath.row)"
    c.contentConfiguration = content
    c.accessibilityIdentifier = "fixture.row.\(indexPath.row)"
    return c
  }
}

/// A scroll view under a translucent navigation bar, with a button that starts under the bar.
final class NavContentController: UIViewController {
  private let scroll = UIScrollView()
  private let under = Scenarios.button("Under nav", id: "fixture.underNav", color: .systemYellow)

  override func viewDidLoad() {
    super.viewDidLoad()
    title = "Nav"
    view.backgroundColor = .systemBackground
    let edit = UIBarButtonItem(title: "Edit", style: .plain, target: nil, action: nil)
    edit.accessibilityIdentifier = "fixture.navButton"
    navigationItem.rightBarButtonItem = edit
    scroll.contentInsetAdjustmentBehavior = .never
    scroll.accessibilityIdentifier = "fixture.navScroll"
    scroll.addSubview(under)
    view.addSubview(scroll)
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    scroll.frame = view.bounds
    scroll.contentSize = CGSize(width: view.bounds.width, height: view.bounds.height + 400)
    guard let bar = navigationController?.navigationBar else { return }
    let barFrame = bar.convert(bar.bounds, to: view)
    under.frame = CGRect(
      x: 16, y: barFrame.minY + 4, width: view.bounds.width - 32, height: barFrame.height + 60)
  }
}

/// A scroll view under a translucent tab bar, with a button that reaches under the bar.
final class TabContentController: UIViewController {
  private let scroll = UIScrollView()
  private let under = Scenarios.button("Under tab", id: "fixture.underTab", color: .systemYellow)

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    scroll.contentInsetAdjustmentBehavior = .never
    scroll.accessibilityIdentifier = "fixture.tabScroll"
    scroll.addSubview(under)
    view.addSubview(scroll)
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    scroll.frame = view.bounds
    scroll.contentSize = CGSize(width: view.bounds.width, height: view.bounds.height + 400)
    guard let bar = tabBarController?.tabBar else { return }
    let barFrame = bar.convert(bar.bounds, to: view)
    under.frame = CGRect(
      x: 16, y: barFrame.minY - 60, width: view.bounds.width - 32, height: barFrame.height + 56)
  }
}

/// Two buttons, then a medium-detent page sheet presented over them.
final class SheetHostController: UIViewController {
  private let top = Scenarios.button("Behind top", id: "fixture.behindTop", color: .systemYellow)
  private let bottom = Scenarios.button(
    "Behind bottom", id: "fixture.behindBottom", color: .systemOrange)
  private var presented = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    view.addSubview(top)
    view.addSubview(bottom)
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let s = view.safeAreaInsets
    let w = view.bounds.width
    let h = view.bounds.height
    top.frame = CGRect(x: 16, y: s.top + 40, width: w - 32, height: 60)
    bottom.frame = CGRect(x: 16, y: h * 0.75, width: w - 32, height: 60)
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !presented else { return }
    presented = true
    let sheet = UIViewController()
    sheet.view.backgroundColor = .systemBackground
    sheet.view.accessibilityIdentifier = "fixture.sheet"
    let b = Scenarios.button("In sheet", id: "fixture.sheetButton", color: .systemGreen)
    b.frame = CGRect(x: 16, y: 40, width: view.bounds.width - 32, height: 60)
    sheet.view.addSubview(b)
    sheet.modalPresentationStyle = .pageSheet
    sheet.sheetPresentationController?.detents = [.medium()]
    present(sheet, animated: false)
  }
}

/// Overlapping sibling buttons; the front one is added last, so UIKit draws it on top.
/// Pair A: the front button starts below and right of the back one (reading order agrees with
/// drawing order). Pair B: the front button starts above and left of the back one (reading
/// order disagrees). With `reorder`, pair A's container lists accessibilityElements front first.
final class OverlapController: UIViewController {
  private let reorder: Bool
  private let containerA = UIView()
  private let containerB = UIView()
  private let backA = Scenarios.button("Back A", id: "fixture.overlapA.back", color: .systemYellow)
  private let frontA = Scenarios.button(
    "Front A", id: "fixture.overlapA.front", color: .systemOrange)
  private let backB = Scenarios.button("Back B", id: "fixture.overlapB.back", color: .systemTeal)
  private let frontB = Scenarios.button("Front B", id: "fixture.overlapB.front", color: .systemPink)

  init(reorder: Bool) {
    self.reorder = reorder
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { fatalError("not used") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    containerA.accessibilityIdentifier = reorder ? "fixture.reorder" : "fixture.overlapA"
    containerB.accessibilityIdentifier = "fixture.overlapB"
    containerA.addSubview(backA)
    containerA.addSubview(frontA)
    containerB.addSubview(backB)
    containerB.addSubview(frontB)
    if reorder { containerA.accessibilityElements = [frontA, backA] }
    view.addSubview(containerA)
    view.addSubview(containerB)
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let s = view.safeAreaInsets
    let w = view.bounds.width
    containerA.frame = CGRect(x: 0, y: s.top + 60, width: w, height: 200)
    containerB.frame = CGRect(x: 0, y: s.top + 300, width: w, height: 200)
    backA.frame = CGRect(x: 40, y: 20, width: 220, height: 80)
    frontA.frame = CGRect(x: 100, y: 60, width: 220, height: 80)
    backB.frame = CGRect(x: 100, y: 60, width: 220, height: 80)
    frontB.frame = CGRect(x: 40, y: 20, width: 220, height: 80)
  }
}

/// A button covered by an unlabelled, touch-taking view (for example a dimming layer).
final class OverlayController: UIViewController {
  private let container = UIView()
  private let button = Scenarios.button(
    "Covered", id: "fixture.overlay.button", color: .systemYellow)
  private let cover = UIView()

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    container.accessibilityIdentifier = "fixture.overlay.container"
    cover.backgroundColor = UIColor.black.withAlphaComponent(0.2)
    cover.isAccessibilityElement = false
    container.addSubview(button)
    container.addSubview(cover)
    view.addSubview(container)
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let s = view.safeAreaInsets
    container.frame = CGRect(x: 0, y: s.top + 60, width: view.bounds.width, height: 200)
    button.frame = CGRect(x: 40, y: 20, width: 260, height: 80)
    cover.frame = CGRect(x: 20, y: 0, width: 300, height: 140)
  }
}
