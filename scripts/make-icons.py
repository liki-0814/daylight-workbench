import math
from pathlib import Path
import struct
import subprocess
import tempfile
import zlib

build = Path(__file__).resolve().parents[1] / 'build'
build.mkdir(exist_ok=True)


def segment(x, y, ax, ay, bx, by):
    dx, dy = bx - ax, by - ay
    t = max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
    return math.hypot(x - ax - t * dx, y - ay - t * dy)


def mark(x, y):
    dx = abs(x - 20)
    sun = max(math.hypot(dx, y - 24) - 9.3, y - 24)
    ray = segment(dx, y, 0, 7.4, 0, 10.9) if dx < 4 else segment(dx, y, 10.1, 14.0, 12.6, 11.5)
    horizon = segment(dx, y, 0, 28.6, 12, 28.6)
    return min(sun, ray - 1.38, horizon - 1.42)


def pixel(x, y, scale, tray):
    def coverage(distance):
        return max(0, min(1, 0.5 - distance * scale))

    if tray:
        return 0, 0, 0, round(255 * coverage(mark(x, y)))
    u = max(abs(x - 20) - 11, 0)
    v = max(abs(y - 20) - 11, 0)
    edge = (u ** 2.45 + v ** 2.45) ** (1 / 2.45) - 9
    shadow = max(0, math.hypot(u, max(abs(y - 20.7) - 11, 0)) - 8.9)
    alpha = 0.24 * math.exp(-shadow * shadow / 1.6)
    surface = coverage(edge)
    if not surface:
        return 72, 47, 34, round(alpha * 255)
    t = (0.23 * x + 0.77 * y) / 40
    bg = (216 - 20 * t, 128 - 21 * t, 93 - 18 * t)
    light = coverage(mark(x, y))
    rgb = [round(a + (b - a) * light) for a, b in zip(bg, (255, 250, 239))]
    return (*rgb, round(255 * (surface + (1 - surface) * alpha)))


def png(file, n, tray=False):
    scale = n / (34 if tray else 49)
    coords = [(i + 0.5 - n / 2) / scale + 20 for i in range(n)]
    rows = bytearray()
    for y in coords:
        rows.append(0)
        for x in coords:
            rows.extend(pixel(x, y, scale, tray))

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    header = struct.pack('>IIBBBBB', n, n, 8, 6, 0, 0, 0)
    file.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(rows)) + chunk(b'IEND', b''))


png(build / 'icon.png', 1024)
png(build / 'trayTemplate.png', 20, True)
png(build / 'trayTemplate@2x.png', 40, True)
with tempfile.TemporaryDirectory() as temp:
    iconset = Path(temp) / 'icon.iconset'
    iconset.mkdir()
    for n in [16, 32, 128, 256, 512]:
        for scale in [1, 2]:
            target = iconset / f'icon_{n}x{n}{"@2x" if scale == 2 else ""}.png'
            subprocess.run(['sips', '-z', str(n * scale), str(n * scale), str(build / 'icon.png'), '--out', str(target)], check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['iconutil', '-c', 'icns', str(iconset), '-o', str(build / 'icon.icns')], check=True)
