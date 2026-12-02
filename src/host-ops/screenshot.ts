import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { LIMITS } from "../types.js";

const execFileAsync = promisify(execFile);
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface ScreenshotRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotOptions {
  outputDir: string;
  maxWidth?: number;
  quality?: number;
  fullRes?: boolean;
  region?: ScreenshotRegion;
}

export interface ScreenshotResult {
  available: boolean;
  backend?: string;
  reason?: string;
  filePath?: string;
  rawFilePath?: string;
  mimeType?: "image/jpeg" | "image/png";
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  bytes?: number;
  isLikelyBlackScreen?: boolean;
}

async function commandExists(cmd: string): Promise<boolean> {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  try {
    await execFileAsync(locator, [cmd], { timeout: 3000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function hasPythonPillow(): Promise<string | null> {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ["-c", "from PIL import ImageGrab"], {
        timeout: 4000,
        windowsHide: true,
      });
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

export async function checkScreenshotCapability(): Promise<{
  available: boolean;
  backend: string;
  reason?: string;
}> {
  if (process.platform === "win32") {
    if (await commandExists("ffmpeg")) {
      return { available: true, backend: "ffmpeg-gdigrab" };
    }
    const pyBin = await hasPythonPillow();
    if (pyBin) {
      return { available: true, backend: `python-pillow (${pyBin})` };
    }
    return {
      available: true,
      backend: "windows-powershell-fallback",
      reason: "Neither ffmpeg nor Python Pillow found; falling back to PowerShell (may be blocked by Defender AMSI).",
    };
  }

  if (process.platform === "linux") {
    const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
    if (!hasDisplay) {
      return {
        available: false,
        backend: "none",
        reason: "Headless Linux session (no DISPLAY or WAYLAND_DISPLAY).",
      };
    }
    for (const tool of ["grim", "scrot", "import"]) {
      if (await commandExists(tool)) {
        return { available: true, backend: tool };
      }
    }
    return {
      available: false,
      backend: "none",
      reason: "Desktop detected, but neither grim, scrot, nor ImageMagick import is installed.",
    };
  }

  if (process.platform === "darwin") {
    return { available: true, backend: "screencapture" };
  }

  return {
    available: false,
    backend: "none",
    reason: `Unsupported platform for screenshot: ${process.platform}`,
  };
}

/**
 * Captures the active desktop (or a region) and produces a lightweight compressed copy
 * (default <= 1280px wide JPEG) while preserving the full-resolution PNG on disk.
 */
export async function captureScreenshot(options: ScreenshotOptions): Promise<ScreenshotResult> {
  const cap = await checkScreenshotCapability();
  if (!cap.available) {
    return { available: false, reason: cap.reason ?? "Screenshot unavailable on this node." };
  }

  fs.mkdirSync(options.outputDir, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomBytes(3).toString("hex")}`;
  const rawPath = path.join(options.outputDir, `shot_${stamp}_raw.png`);
  const outPath = options.fullRes
    ? rawPath
    : path.join(options.outputDir, `shot_${stamp}.jpg`);

  if (process.platform === "win32") {
    return captureWindowsScreenshot({
      rawPath,
      outPath,
      maxWidth: options.maxWidth ?? LIMITS.SCREENSHOT_DEFAULT_MAX_WIDTH,
      quality: options.quality ?? LIMITS.SCREENSHOT_DEFAULT_QUALITY,
      fullRes: Boolean(options.fullRes),
      region: options.region,
    });
  }

  if (process.platform === "linux") {
    return captureLinuxScreenshot(cap.backend, rawPath);
  }

  if (process.platform === "darwin") {
    await execFileAsync("screencapture", ["-x", rawPath], { timeout: 15_000 });
    const stat = fs.statSync(rawPath);
    return {
      available: true,
      backend: "screencapture",
      filePath: rawPath,
      rawFilePath: rawPath,
      mimeType: "image/png",
      bytes: stat.size,
    };
  }

  return { available: false, reason: "Unsupported platform" };
}

function findWindowsCaptureScript(): string {
  const candidates = [
    path.resolve(MODULE_DIR, "..", "..", "..", "scripts", "capture-screen.ps1"),
    path.resolve(MODULE_DIR, "..", "..", "scripts", "capture-screen.ps1"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return c;
    }
  }
  throw new Error(`Windows capture script not found. Searched: ${candidates.join(", ")}`);
}

async function captureWindowsWithFfmpeg(params: {
  rawPath: string;
  outPath: string;
  maxWidth: number;
  quality: number;
  fullRes: boolean;
  region?: ScreenshotRegion;
}): Promise<ScreenshotResult> {
  const grabArgs = ["-y", "-loglevel", "error", "-f", "gdigrab"];
  if (params.region) {
    grabArgs.push(
      "-offset_x",
      String(Math.round(params.region.x)),
      "-offset_y",
      String(Math.round(params.region.y)),
      "-video_size",
      `${Math.round(params.region.width)}x${Math.round(params.region.height)}`,
    );
  }
  grabArgs.push("-i", "desktop", "-frames:v", "1");

  if (params.fullRes) {
    await execFileAsync("ffmpeg", [...grabArgs, params.rawPath], {
      timeout: 15_000,
      windowsHide: true,
    });
  } else {
    // Capture raw PNG + compressed scaled JPEG in two fast steps (avoids filter split issues)
    await execFileAsync("ffmpeg", [...grabArgs, params.rawPath], {
      timeout: 15_000,
      windowsHide: true,
    });
    const maxW = Math.max(160, Math.round(params.maxWidth));
    // Map JPEG quality 30..100 -> ffmpeg q:v 12..2
    const qv = Math.max(2, Math.min(12, Math.round(14 - (params.quality / 100) * 12)));
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        params.rawPath,
        "-vf",
        `scale='min(${maxW},iw)':-2`,
        "-q:v",
        String(qv),
        params.outPath,
      ],
      { timeout: 15_000, windowsHide: true },
    );
  }

  const stat = fs.statSync(params.outPath);
  return {
    available: true,
    backend: "ffmpeg-gdigrab",
    filePath: params.outPath,
    rawFilePath: params.rawPath,
    mimeType: params.fullRes ? "image/png" : "image/jpeg",
    bytes: stat.size,
  };
}

async function captureWindowsWithPython(
  pyBin: string,
  params: {
    rawPath: string;
    outPath: string;
    maxWidth: number;
    quality: number;
    fullRes: boolean;
    region?: ScreenshotRegion;
  },
): Promise<ScreenshotResult> {
  const pyCode = [
    "import json, sys",
    "from PIL import ImageGrab",
    "raw_path, out_path, max_w, qual, full_res, rx, ry, rw, rh = sys.argv[1:10]",
    "max_w, qual, rx, ry, rw, rh = int(max_w), int(qual), int(rx), int(ry), int(rw), int(rh)",
    "bbox = (rx, ry, rx + rw, ry + rh) if rw > 0 and rh > 0 else None",
    "img = ImageGrab.grab(bbox=bbox, all_screens=True)",
    "ow, oh = img.size",
    "img.save(raw_path, format='PNG')",
    "non_black = 0",
    "for ix in range(1, 6):",
    "  for iy in range(1, 6):",
    "    px = img.getpixel((int(ow * ix / 6), int(oh * iy / 6)))",
    "    if any(c > 2 for c in px[:3]): non_black += 1",
    "w, h = ow, oh",
    "if full_res != '1':",
    "  if ow > max_w:",
    "    w = max_w; h = round(oh * max_w / ow)",
    "    img = img.resize((w, h))",
    "  img.convert('RGB').save(out_path, format='JPEG', quality=qual)",
    "print(json.dumps({'originalWidth': ow, 'originalHeight': oh, 'width': w, 'height': h, 'nonBlackSamples': non_black}))",
  ].join("\n");

  const { stdout } = await execFileAsync(
    pyBin,
    [
      "-c",
      pyCode,
      params.rawPath,
      params.outPath,
      String(Math.max(160, Math.round(params.maxWidth))),
      String(Math.min(100, Math.max(30, Math.round(params.quality)))),
      params.fullRes ? "1" : "0",
      String(params.region ? Math.round(params.region.x) : -1),
      String(params.region ? Math.round(params.region.y) : -1),
      String(params.region ? Math.round(params.region.width) : 0),
      String(params.region ? Math.round(params.region.height) : 0),
    ],
    { timeout: 20_000, windowsHide: true },
  );

  const parsed = JSON.parse(stdout.trim()) as {
    originalWidth: number;
    originalHeight: number;
    width: number;
    height: number;
    nonBlackSamples: number;
  };
  const stat = fs.statSync(params.outPath);
  return {
    available: true,
    backend: `python-pillow (${pyBin})`,
    filePath: params.outPath,
    rawFilePath: params.rawPath,
    mimeType: params.fullRes ? "image/png" : "image/jpeg",
    width: parsed.width,
    height: parsed.height,
    originalWidth: parsed.originalWidth,
    originalHeight: parsed.originalHeight,
    bytes: stat.size,
    isLikelyBlackScreen: parsed.nonBlackSamples === 0,
  };
}

async function captureWindowsScreenshot(params: {
  rawPath: string;
  outPath: string;
  maxWidth: number;
  quality: number;
  fullRes: boolean;
  region?: ScreenshotRegion;
}): Promise<ScreenshotResult> {
  const errors: string[] = [];

  // 1. Prefer ffmpeg gdigrab (native binary, zero PowerShell AMSI false positives)
  if (await commandExists("ffmpeg")) {
    try {
      return await captureWindowsWithFfmpeg(params);
    } catch (err: unknown) {
      errors.push(`ffmpeg: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. Fallback to Python + Pillow (zero PowerShell AMSI false positives)
  const pyBin = await hasPythonPillow();
  if (pyBin) {
    try {
      return await captureWindowsWithPython(pyBin, params);
    } catch (err: unknown) {
      errors.push(`python-pillow: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Last resort: static PowerShell script (may be blocked by Windows Defender AMSI)
  try {
    const scriptPath = findWindowsCaptureScript();
    const psArgs = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      scriptPath,
      "-RawPath",
      params.rawPath,
      "-OutPath",
      params.outPath,
      "-MaxWidth",
      String(Math.max(160, Math.round(params.maxWidth))),
      "-Quality",
      String(Math.min(100, Math.max(30, Math.round(params.quality)))),
    ];
    if (params.fullRes) {
      psArgs.push("-FullRes");
    }
    if (params.region) {
      psArgs.push(
        "-RegionX",
        String(Math.round(params.region.x)),
        "-RegionY",
        String(Math.round(params.region.y)),
        "-RegionW",
        String(Math.round(params.region.width)),
        "-RegionH",
        String(Math.round(params.region.height)),
      );
    }

    const { stdout } = await execFileAsync("powershell.exe", psArgs, {
      timeout: 20_000,
      windowsHide: true,
    });

    const parsed = JSON.parse(stdout.trim()) as {
      originalWidth: number;
      originalHeight: number;
      width: number;
      height: number;
      nonBlackSamples: number;
    };
    const stat = fs.statSync(params.outPath);

    return {
      available: true,
      backend: "windows-powershell-fallback",
      filePath: params.outPath,
      rawFilePath: params.rawPath,
      mimeType: params.fullRes ? "image/png" : "image/jpeg",
      width: parsed.width,
      height: parsed.height,
      originalWidth: parsed.originalWidth,
      originalHeight: parsed.originalHeight,
      bytes: stat.size,
      isLikelyBlackScreen: parsed.nonBlackSamples === 0,
    };
  } catch (err: unknown) {
    errors.push(`powershell: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    available: false,
    reason: `All Windows screenshot backends failed. Install ffmpeg (winget install Gyan.FFmpeg) or Python Pillow (pip install pillow). Details: ${errors.join(" | ")}`,
  };
}

async function captureLinuxScreenshot(
  backend: string,
  rawPath: string,
): Promise<ScreenshotResult> {
  try {
    if (backend === "grim") {
      await execFileAsync("grim", [rawPath], { timeout: 15_000 });
    } else if (backend === "scrot") {
      await execFileAsync("scrot", [rawPath], { timeout: 15_000 });
    } else if (backend === "import") {
      await execFileAsync("import", ["-window", "root", rawPath], { timeout: 15_000 });
    } else {
      return { available: false, reason: `Unsupported Linux screenshot backend: ${backend}` };
    }
    const stat = fs.statSync(rawPath);
    return {
      available: true,
      backend,
      filePath: rawPath,
      rawFilePath: rawPath,
      mimeType: "image/png",
      bytes: stat.size,
    };
  } catch (err: unknown) {
    return {
      available: false,
      reason: `Linux screenshot (${backend}) failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
