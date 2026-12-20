import Foundation
import Darwin


setsid()
signal(SIGPIPE, SIG_IGN)

var options: [String: [String]] = [:]
do {
    var index = 1
    let args = CommandLine.arguments
    while index + 1 < args.count, args[index].hasPrefix("--") {
        options[String(args[index].dropFirst(2)), default: []].append(args[index + 1]); index += 2
    }
    guard index == args.count, options["mode"] == ["install"] else {
        fputs("unsupported update operation\n", stderr)
        exit(2)
    }
}
func option(_ name: String) -> String? { options[name]?.last }
func required(_ name: String) -> String {
    guard let value = option(name), !value.isEmpty else { fputs("missing --\(name)\n", stderr); exit(2) }
    return value
}

let parentPID = Int32(required("parent-pid")) ?? 0
let target = URL(fileURLWithPath: required("target"))
let source = URL(fileURLWithPath: required("source"))
let updatesDirectory = URL(fileURLWithPath: required("updates-dir"))
let expectedVersion = required("expected-version")
let fromVersion = required("from-version")
let bundleID = required("bundle-id")
func versionParts(_ version: String) -> [UInt64]? {
    let parts = version.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3, parts.allSatisfy({ $0.utf8.allSatisfy { (48...57).contains($0) } }) else { return nil }
    let numbers = parts.compactMap { UInt64($0) }
    return numbers.count == 3 ? numbers : nil
}

guard let current = versionParts(fromVersion), let next = versionParts(expectedVersion),
      current.lexicographicallyPrecedes(next) else {
    fputs("expected a newer version\n", stderr)
    exit(2)
}
let package = updatesDirectory.appendingPathComponent(expectedVersion)
let payload = package.appendingPathComponent("extract/Daylight.app")
guard source.standardizedFileURL.path == payload.standardizedFileURL.path,
      source.resolvingSymlinksInPath().path == updatesDirectory.resolvingSymlinksInPath().appendingPathComponent(expectedVersion + "/extract/Daylight.app").path else {
    fputs("invalid update source\n", stderr)
    exit(2)
}
let relaunch = option("relaunch") != "0"
let waitSeconds = Double(option("wait-seconds") ?? "") ?? 30
let healthSeconds = Double(option("health-seconds") ?? "") ?? 60
let smokeSeconds = Double(option("smoke-seconds") ?? "") ?? 20
let fm = FileManager.default
let logURL = updatesDirectory.appendingPathComponent("helper.log")
let healthURL = updatesDirectory.appendingPathComponent("health.json")
let resultURL = updatesDirectory.appendingPathComponent("last-result.json")
let isoFormatter = ISO8601DateFormatter()

func log(_ message: String) {
    let line = "\(isoFormatter.string(from: Date())) [\(getpid())] \(message)\n"
    if let handle = try? FileHandle(forWritingTo: logURL) { handle.seekToEndOfFile(); handle.write(Data(line.utf8)); try? handle.close() }
    else { try? Data(line.utf8).write(to: logURL) }
}

func finish(_ status: String, _ message: String) -> Never {
    var result: [String: Any] = ["id": UUID().uuidString.lowercased(), "kind": "install", "status": status, "from": fromVersion, "to": expectedVersion, "message": message, "at": isoFormatter.string(from: Date()), "relaunch": relaunch]
    if status == "rolled-back" { result["restored"] = fromVersion }
    if let data = try? JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]) {
        let temporary = updatesDirectory.appendingPathComponent(".last-result.\(getpid()).tmp")
        try? data.write(to: temporary)
        _ = rename(temporary.path, resultURL.path)
    }
    log("result \(status): \(message)")
    exit(status == "success" ? 0 : 1)
}

func isAlive(_ pid: Int32) -> Bool { pid > 0 && (kill(pid, 0) == 0 || errno == EPERM) }

@discardableResult
func run(_ path: String, _ arguments: [String], environment: [String: String]? = nil, timeout: TimeInterval = 60) -> (status: Int32, output: String) {
    let task = Process(), pipe = Pipe()
    task.executableURL = URL(fileURLWithPath: path); task.arguments = arguments
    if let environment { task.environment = environment }
    task.standardOutput = pipe; task.standardError = pipe
    let done = DispatchSemaphore(value: 0)
    task.terminationHandler = { _ in done.signal() }
    var data = Data()
    let reading = DispatchGroup(); reading.enter()
    DispatchQueue.global().async { data = pipe.fileHandleForReading.readDataToEndOfFile(); reading.leave() }
    do { try task.run() } catch { return (127, "\(error)") }
    if done.wait(timeout: .now() + timeout) == .timedOut { task.terminate(); _ = done.wait(timeout: .now() + 3); reading.wait(); return (124, "timeout") }
    reading.wait()
    return (task.terminationStatus, String(data: data, encoding: .utf8) ?? "")
}

func info(_ app: URL) -> [String: Any]? {
    (try? PropertyListSerialization.propertyList(from: Data(contentsOf: app.appendingPathComponent("Contents/Info.plist")), format: nil)) as? [String: Any]
}

func designatedRequirement(_ app: URL) -> String? {
    let result = run("/usr/bin/codesign", ["-d", "-r-", app.path])
    guard result.status == 0, let line = result.output.split(separator: "\n").first(where: { $0.hasPrefix("designated => ") || $0.hasPrefix("# designated => ") }) else { return nil }
    return line.drop(while: { $0 == "#" || $0 == " " }).dropFirst("designated => ".count).split(whereSeparator: { $0 == " " || $0 == "\t" }).joined(separator: " ")
}

func problem(with app: URL, version: String) -> String? {
    let verify = run("/usr/bin/codesign", ["--verify", "--strict", "--deep", app.path])
    if verify.status != 0 { return "签名校验失败：\(verify.output.trimmingCharacters(in: .whitespacesAndNewlines))" }
    guard let plist = info(app) else { return "无法读取 Info.plist" }
    if plist["CFBundleIdentifier"] as? String != bundleID { return "App 标识不匹配" }
    if plist["CFBundleShortVersionString"] as? String != version { return "版本号与预期不一致" }
    if !fm.isExecutableFile(atPath: app.appendingPathComponent("Contents/MacOS/Daylight").path) { return "缺少可执行文件" }
    return nil
}

func swap(_ a: URL, _ b: URL) throws {
    guard renamex_np(a.path, b.path, UInt32(RENAME_SWAP)) == 0 else {
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
}

func processes(under app: URL) -> [Int32] {
    var paths = [app.path]
    if let resolved = realpath(app.path, nil) { paths.append(String(cString: resolved)); free(resolved) }
    let prefixes = paths.map { $0 + "/Contents/MacOS/Daylight" }
    return run("/bin/ps", ["-axo", "pid=,command="]).output.split(separator: "\n").compactMap { line in
        let parts = line.drop { $0 == " " }.split(separator: " ", maxSplits: 1)
        guard parts.count == 2, prefixes.contains(where: { parts[1].hasPrefix($0) }), let pid = Int32(parts[0]) else { return nil }
        return pid
    }
}

func stop(_ app: URL) {
    let started = Date()
    var quietScans = 0
    while quietScans < 2, Date().timeIntervalSince(started) < 15 {
        let running = processes(under: app)
        if running.isEmpty { quietScans += 1; Thread.sleep(forTimeInterval: 0.4); continue }
        quietScans = 0
        log("stopping \(running)")
        let signal = Date().timeIntervalSince(started) > 5 ? SIGKILL : SIGTERM
        for pid in running { kill(pid, signal) }
        Thread.sleep(forTimeInterval: 0.3)
    }
}

func launchApp(_ app: URL) -> Bool {
    var environment: [String: String] = [:]
    for key in ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "__CF_USER_TEXT_ENCODING"] { if let value = ProcessInfo.processInfo.environment[key] { environment[key] = value } }
    environment["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin"
    var arguments = ["-n", app.path]
    for pair in options["relaunch-env"] ?? [] { arguments += ["--env", pair] }
    let extra = options["relaunch-arg"] ?? []
    if !extra.isEmpty { arguments += ["--args"] + extra }
    let result = run("/usr/bin/open", arguments, environment: environment, timeout: 20)
    if result.status != 0 { log("open failed: \(result.output)") }
    return result.status == 0
}

func waitForHealth() -> Bool {
    let deadline = Date().addingTimeInterval(healthSeconds)
    while Date() < deadline {
        if let data = try? Data(contentsOf: healthURL), let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
           object["version"] as? String == expectedVersion, let pid = object["pid"] as? Int, isAlive(Int32(pid)) { return true }
        Thread.sleep(forTimeInterval: 0.5)
    }
    return false
}

func smokeTest() -> Bool {
    let scratch = fm.temporaryDirectory.appendingPathComponent("daylight-smoke-\(UUID().uuidString.prefix(8))")
    try? fm.createDirectory(at: scratch, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    defer { try? fm.removeItem(at: scratch) }
    let task = Process(), output = Pipe()
    task.executableURL = target.appendingPathComponent("Contents/MacOS/Daylight"); task.arguments = ["--headless"]
    task.environment = ["HOME": NSHomeDirectory(), "PATH": "/usr/bin:/bin", "WORKBENCH_DATA_DIR": scratch.path, "PORT": String(Int.random(in: 41000...48999))]
    task.standardOutput = output; task.standardError = FileHandle.nullDevice
    let ready = DispatchSemaphore(value: 0)
    var seen = Data()
    output.fileHandleForReading.readabilityHandler = { handle in
        let data = handle.availableData
        if data.isEmpty { return }
        seen.append(data)
        if String(data: seen, encoding: .utf8)?.contains("READY") == true { ready.signal() }
    }
    do { try task.run() } catch { return false }
    let ok = ready.wait(timeout: .now() + smokeSeconds) == .success
    output.fileHandleForReading.readabilityHandler = nil
    if task.isRunning { task.terminate(); Thread.sleep(forTimeInterval: 1); if task.isRunning { kill(task.processIdentifier, SIGKILL) } }
    return ok
}

log("install \(fromVersion)→\(expectedVersion) target=\(target.path) relaunch=\(relaunch)")
let waitDeadline = Date().addingTimeInterval(waitSeconds)
while isAlive(parentPID), Date() < waitDeadline { Thread.sleep(forTimeInterval: 0.1) }
if isAlive(parentPID) { finish("failed", "等待 Daylight 退出超时，未做任何修改") }

guard info(target)?["CFBundleShortVersionString"] as? String == fromVersion,
      info(source)?["CFBundleShortVersionString"] as? String == expectedVersion else {
    finish("failed", "应用或更新包的实际版本与预期不一致，未做任何修改")
}
if let issue = problem(with: target, version: fromVersion) {
    finish("failed", "当前版本未通过校验，未做任何修改：\(issue)")
}
let workspace = target.deletingLastPathComponent().appendingPathComponent(".Daylight-update-\(UUID().uuidString)")
let staging = workspace.appendingPathComponent("Daylight.app")
do {
    try fm.createDirectory(at: workspace, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
} catch { finish("failed", "无法创建更新临时目录：\(error.localizedDescription)") }

func discardStaging() {
    do { try fm.removeItem(at: workspace) }
    catch { log("could not remove temporary update: \(error.localizedDescription)") }
}

do { try fm.moveItem(at: source, to: staging) }
catch { discardStaging(); finish("failed", "无法准备新版本：\(error.localizedDescription)") }
if let issue = problem(with: staging, version: expectedVersion) {
    discardStaging(); finish("failed", "新版本未通过校验，未做任何修改：\(issue)")
}
guard let expected = designatedRequirement(target), let actual = designatedRequirement(staging),
      expected == actual, !expected.contains("cdhash") else {
    discardStaging(); finish("failed", "无法确认新版本与当前版本的签名身份一致，未做任何修改")
}
func preserveChangedHelpers() throws {
    let directory = updatesDirectory.appendingPathComponent("credential-helpers")
    for name in ["DaylightCredentials", "DaylightAgyCredentials"] {
        let previous = target.appendingPathComponent("Contents/Resources").appendingPathComponent(name)
        let replacement = staging.appendingPathComponent("Contents/Resources").appendingPathComponent(name)
        guard fm.isExecutableFile(atPath: previous.path), !fm.contentsEqual(atPath: previous.path, andPath: replacement.path) else { continue }
        guard let identity = designatedRequirement(previous), identity == designatedRequirement(replacement),
              run("/usr/bin/codesign", ["--verify", "--strict", previous.path]).status == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(EPERM))
        }
        try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard directory.resolvingSymlinksInPath().path == updatesDirectory.resolvingSymlinksInPath().appendingPathComponent("credential-helpers").path else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(ELOOP))
        }
        let copy = directory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: copy) }
        try fm.copyItem(at: previous, to: copy)
        if rename(copy.path, directory.appendingPathComponent(name).path) != 0 { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
    }
}
do { try preserveChangedHelpers() }
catch { discardStaging(); finish("failed", "无法安全保留登录迁移组件，已取消更新") }
guard info(target)?["CFBundleShortVersionString"] as? String == fromVersion else {
    discardStaging(); finish("failed", "当前版本已变化，取消更新")
}
do { try swap(target, staging) }
catch { discardStaging(); finish("failed", "无法替换应用，原版本未变：\(error.localizedDescription)") }

func restorePrevious(_ reason: String) -> Never {
    if relaunch { stop(target) }
    do { try swap(target, staging) }
    catch { finish("failed", "\(reason)，恢复原版本失败：\(error.localizedDescription)。原版本保留在 \(staging.path)") }
    discardStaging()
    if relaunch {
        try? fm.removeItem(at: healthURL)
        if !launchApp(target) { finish("rolled-back", "\(reason)，已恢复到 \(fromVersion)，请手动打开 Daylight") }
    }
    finish("rolled-back", "\(reason)，已恢复到 \(fromVersion)")
}

if let issue = problem(with: target, version: expectedVersion) { restorePrevious("替换后校验失败：\(issue)") }
if relaunch {
    try? fm.removeItem(at: healthURL)
    guard launchApp(target) else { restorePrevious("新版本无法启动") }
    if !waitForHealth() { restorePrevious("新版本在 \(Int(healthSeconds)) 秒内没有报告运行正常") }
} else if !smokeTest() { restorePrevious("新版本启动自检失败") }

discardStaging()
try? fm.removeItem(at: package)
finish("success", "已更新到 \(expectedVersion)")
