// 从 resources/macos/seiko-avatar.jpg 生成 macOS 应用图标 seiko.icns。
//
// 调用方：开发者在仓库根执行本脚本（可传入仓库根路径）。打包流水线读取已经生成好的
// resources/macos/seiko.icns，不在每次打包时重跑本文件。
//
// 流程：按 Apple iconset 所需的 16...1024 像素画出圆角底板和头像，写成 .local/seiko.iconset，
// 再调用 /usr/bin/iconutil 合成 icns，最后删掉临时 iconset。
// 小于等于 64px 的尺寸会裁脸部，避免小图标看不清五官。
//
// 给 Go/Node 读者的概念：
// - 这是 Swift 命令行脚本，不是 Electron 代码。
// - NSImage / CGContext 是 AppKit 绘图 API，坐标系原点在左下。
// - Process 相当于 Node 的 spawn，用来跑系统自带的 iconutil。
import AppKit
import Foundation

let root = URL(fileURLWithPath: CommandLine.arguments.count > 1
    ? CommandLine.arguments[1]
    : FileManager.default.currentDirectoryPath)
let avatarURL = root.appendingPathComponent("resources/macos/seiko-avatar.jpg")
let output = root.appendingPathComponent("resources/macos/seiko.icns")
let iconset = root.appendingPathComponent(".local/seiko.iconset")

guard let avatar = NSImage(contentsOf: avatarURL) else {
    fatalError("Missing avatar: \(avatarURL.path)")
}

try? FileManager.default.removeItem(at: iconset)
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)

func drawIcon(size: Int) -> NSBitmapImageRep {
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else {
        fatalError("Unable to create bitmap")
    }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    NSGraphicsContext.current?.imageInterpolation = .high
    guard let context = NSGraphicsContext.current?.cgContext else {
        fatalError("Unable to create graphics context")
    }

    let scale = CGFloat(size) / 1024
    context.clear(CGRect(x: 0, y: 0, width: size, height: size))
    context.setAllowsAntialiasing(true)
    context.setShouldAntialias(true)

    let inset = 72 * scale
    let body = 880 * scale
    let radius = 196 * scale
    let rect = CGRect(x: inset, y: inset, width: body, height: body)
    context.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
    context.setFillColor(CGColor(red: 247 / 255, green: 241 / 255, blue: 248 / 255, alpha: 1))
    context.fillPath()

    context.saveGState()
    context.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
    context.clip()

    let sourceSize = avatar.size
    let faceCrop = size <= 64
    let sourceRect: CGRect
    if faceCrop {
        sourceRect = CGRect(
            x: sourceSize.width * 0.14,
            y: sourceSize.height * 0.22,
            width: sourceSize.width * 0.72,
            height: sourceSize.height * 0.72
        )
    } else {
        sourceRect = CGRect(origin: .zero, size: sourceSize)
    }
    let zoom: CGFloat = faceCrop ? 1.04 : 1.16
    let drawRect = CGRect(
        x: rect.midX - rect.width * zoom / 2,
        y: rect.minY - rect.height * (faceCrop ? 0.02 : 0.08),
        width: rect.width * zoom,
        height: rect.height * zoom
    )
    avatar.draw(in: drawRect, from: sourceRect, operation: .sourceOver, fraction: 1)
    context.restoreGState()

    NSGraphicsContext.restoreGraphicsState()
    return rep
}

func writePNG(_ rep: NSBitmapImageRep, to url: URL) throws {
    guard let data = rep.representation(using: .png, properties: [:]) else {
        throw NSError(domain: "seiko.icon", code: 1, userInfo: [NSLocalizedDescriptionKey: "PNG encode failed"])
    }
    try data.write(to: url)
}

let variants: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (name, size) in variants {
    try writePNG(drawIcon(size: size), to: iconset.appendingPathComponent(name))
}

let process = Process()
process.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
process.arguments = ["-c", "icns", iconset.path, "-o", output.path]
try process.run()
process.waitUntilExit()
guard process.terminationStatus == 0 else {
    fatalError("iconutil failed")
}
try? FileManager.default.removeItem(at: iconset)
print(output.path)
